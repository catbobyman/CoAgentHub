import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startFakePgServer, type FakePgServer } from '../helpers/pg-server.js';
import { cliEnv } from '../helpers/cli-env.js';
import { removeTempDir } from '../helpers/tmpdir.js';
import type { KernelEvent } from '../../src/kernel/events/types.js';
import { daemonFetch } from '../helpers/api-auth.js';
import { ERROR_EXIT_CODE } from '../../src/shared/errors.js';

/**
 * SPEC §14 的完整流程，全程经 CLI：
 * `do` → 与 Manager 澄清一轮 → Manager 派单 → Worker 提交 → Manager 验收 → 人机频道收报告。
 *
 * ## 链路上什么是真的，什么是假的
 *
 * 真的：CLI 进程、守护进程、REST/WS、PostgreSQL 线路协议、MCP 协议往返、
 * 任务目录、事件流、状态机、三层分权（Manager 与 Worker 拿到的工具集不同）。
 *
 * 假的只有最末端的 `claude` 可执行文件。本机 `claude` 在无头调用下未登录
 * （`claude auth status` 报 `loggedIn: false`），真实 Claude Code 端到端**跑不通**。
 * 替代方案是让假 CLI 从内核注入的平台协议层提示词里认出自己是 Manager 还是 Worker，
 * 再用官方 MCP 客户端连上真的内核工具面走一遍。
 *
 * 因此**没被验证的是"真实模型会不会照着协议提示词这么做"**——需求清不清楚、
 * 产出达不达标这类语义判断一概没有被验证。那需要一个登录过的 CLI。
 */

const ROOT = path.resolve(fileURLToPath(import.meta.url), '../../..');
const CLI = path.join(ROOT, 'src', 'cli', 'index.ts');
const FAKE_CLI = path.join(ROOT, 'test', 'helpers', 'fake-claude-cli.mjs');

/** 假 Manager 与假 Worker 的行为；守护进程起来时就固定了，所以每次调用都传同一份。 */
const BEHAVIOR = {
  manager: { mode: 'clarify', assignee: 'w1', question: '这份报告给谁看？要不要带数据来源？' },
  worker: { mode: 'complete' },
};

let pgServer: FakePgServer;
let dataRoot: string;
let agentCwd: string;

interface CliResult {
  code: number;
  stdout: string;
  stderr: string;
}

function runCli(args: string[], behavior: Record<string, unknown> = BEHAVIOR): Promise<CliResult> {
  return new Promise((resolve) => {
    execFile(
      process.execPath,
      ['--import', 'tsx', CLI, ...args],
      {
        cwd: ROOT,
        timeout: 180_000,
        windowsHide: true,
        encoding: 'utf8' as const,
        maxBuffer: 16 * 1024 * 1024,
        env: cliEnv({
          dataRoot,
          pgUrl: pgServer.url,
          extraEnv: {
            COAGENTHUB_CLAUDE_COMMAND: process.execPath,
            COAGENTHUB_CLAUDE_COMMAND_ARGS: JSON.stringify([FAKE_CLI]),
            COAGENT_FAKE_BEHAVIOR: JSON.stringify(behavior),
          },
        }),
      },
      (error, stdout, stderr) => {
        const code =
          error && typeof (error as NodeJS.ErrnoException).code === 'number'
            ? (error as unknown as { code: number }).code
            : error
              ? 1
              : 0;
        resolve({ code, stdout: String(stdout), stderr: String(stderr) });
      },
    );
  });
}

function json<T>(result: CliResult): T {
  try {
    return JSON.parse(result.stdout) as T;
  } catch (error) {
    throw new Error(
      `stdout 不是合法 JSON（退出码 ${result.code}）：\n${result.stdout}\n--- stderr ---\n${result.stderr}`,
      { cause: error },
    );
  }
}

interface TaskView {
  id: string;
  title: string;
  status: string;
  dir: string;
  delegatedBy: string;
  resultStatus: string | null;
  requiresHumanAcceptance: boolean;
}

interface StartWorkResponse {
  conversation: { id: string; title: string };
  task: TaskView | null;
  routing: { mode: string; agentId: string; agentName: string; reason: string };
}

/** 直接读内核 REST；轮询不走 CLI 子进程，否则每次轮询都要 fork 一个 tsx。 */
async function api<T>(pathname: string): Promise<T> {
  const state = JSON.parse(fs.readFileSync(path.join(dataRoot, 'daemon.json'), 'utf8')) as {
    host: string;
    port: number;
  };
  const response = await daemonFetch(dataRoot, `http://${state.host}:${state.port}${pathname}`);
  if (!response.ok) throw new Error(`GET ${pathname} 失败：HTTP ${response.status}`);
  return (await response.json()) as T;
}

async function until<T>(
  label: string,
  timeoutMs: number,
  probe: () => Promise<T | null>,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let last: unknown = null;
  for (;;) {
    try {
      const value = await probe();
      if (value !== null) return value;
    } catch (error) {
      last = error;
    }
    if (Date.now() >= deadline) {
      throw new Error(`等待「${label}」超时${last ? `（最后一次错误：${String(last)}）` : ''}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 400));
  }
}

const conversationEvents = (id: string): Promise<{ events: KernelEvent[] }> =>
  api(`/api/conversations/${id}/events?limit=200`);

beforeEach(async () => {
  pgServer = await startFakePgServer();
  dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent-mgr-'));
  agentCwd = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent-mgrcwd-'));
});

afterEach(async () => {
  // 守护进程停机会连带停掉它起的全部 Agent 子进程，不留孤儿
  await runCli(['daemon', 'stop']);
  await pgServer?.stop();
  removeTempDir(agentCwd);
});

/**
 * 建 Manager 与 Worker。
 *
 * **behavior 必须与后续调用一致**：守护进程是被第一条 CLI 命令拉起来的，
 * 它起 Agent 子进程时用的是**自己那份**环境变量，后面几条 CLI 传什么都不再影响。
 * 这一条踩过一次：第二个用例给 `do` 传了 delegate 行为，而 Manager 早就带着
 * 上一份 clarify 行为起来了，表现为"任务永远不物化"。
 */
async function bootstrap(behavior: Record<string, unknown> = BEHAVIOR): Promise<void> {
  const manager = await runCli(['manager', 'init', '--json'], behavior);
  assert.equal(manager.code, 0, `manager init 失败：${manager.stderr}`);
  const created = json<{ role: string; created: boolean; name: string }>(manager);
  assert.equal(created.role, 'manager');
  assert.equal(created.created, true);

  const worker = await runCli(['agent', 'create', 'w1', '--cwd', agentCwd], behavior);
  assert.equal(worker.code, 0, `建 Worker 失败：${worker.stderr}`);
}

describe('Manager 全链路 (SPEC §14)', () => {
  it('do → 澄清一轮 → 派单 → 提交 → 验收 → 人机频道收到最终报告', async () => {
    await bootstrap();

    // 1. do：只建会话，**不物化任务**（SPEC §4：随便聊两句不自动生成 Task）
    const started = json<StartWorkResponse>(
      await runCli(['do', '写一份 X 调研报告', '--json']),
    );
    assert.equal(started.routing.mode, 'manager', JSON.stringify(started.routing));
    assert.equal(started.task, null, '澄清阶段不该有任务');
    assert.match(started.conversation.id, /^cnv_/);

    const tasksNow = await api<{ tasks: unknown[]; nextCursor: string | null }>('/api/tasks');
    assert.deepEqual(tasksNow.tasks, [], '此刻库里不该有任何任务');
    assert.equal(tasksNow.nextCursor, null, '空任务页不应声称还有下一页');

    // 2. Manager 在人机频道里问了一句
    const question = await until('Manager 的澄清提问', 60_000, async () => {
      const { events } = await conversationEvents(started.conversation.id);
      return (
        events.find(
          (e) => e.type === 'conversation.thread.message' && e.actor.startsWith('agent:'),
        ) ?? null
      );
    });
    assert.match(String(question.payload.text), /给谁看/);

    // 3. 人回话（CLI 的人机频道入口）
    const replied = await runCli([
      'say',
      `conversation:${started.conversation.id}`,
      '给团队内部看，要带数据来源。',
      '--json',
    ]);
    assert.equal(replied.code, 0, `say 失败：${replied.stderr}`);
    assert.equal(json<{ deliveredTo: string[] }>(replied).deliveredTo.length, 1);

    // 4. Manager 这才物化任务并派单（SPEC §4：开始执行时才物化）
    const task = await until('Manager 物化任务', 90_000, async () => {
      const { tasks } = await api<{ tasks: TaskView[] }>('/api/tasks');
      return tasks[0] ?? null;
    });
    assert.match(task.delegatedBy, /^agent:/, '任务应当是 Manager 派的');
    // Manager 派的单默认自动验收：派单方自己就是验收方（SPEC §5）
    assert.equal(task.requiresHumanAcceptance, false);

    // 5. Worker 干完 → Manager 验收 → completed，全自动，人不用插手
    const completed = await until('验收链跑完', 120_000, async () => {
      const fresh = await api<TaskView>(`/api/tasks/${task.id}`);
      return fresh.status === 'completed' ? fresh : null;
    });
    assert.equal(completed.resultStatus, 'SUCCESS');

    // 6. 人机频道收到最终报告（SPEC §14 的最后一步）
    const report = await until('Manager 的最终报告', 60_000, async () => {
      const { events } = await conversationEvents(started.conversation.id);
      return (
        events.find(
          (e) =>
            e.type === 'conversation.thread.message' &&
            e.actor.startsWith('agent:') &&
            /最终报告/.test(String(e.payload.text ?? '')),
        ) ?? null
      );
    });
    assert.match(String(report.payload.text), new RegExp(task.id));

    // 7. 全程 CLI 可见：人机频道的时间流读得出这条链
    const watched = await runCli([
      'watch',
      `conversation:${started.conversation.id}`,
      '--since',
      '0',
      '--timeout',
      '8',
    ]);
    assert.equal(watched.code, ERROR_EXIT_CODE.timeout, watched.stderr);
    assert.match(watched.stderr, /等待事件流超时/);
    for (const expected of [/你 → 写一份 X 调研报告/, /Manager → /, /已物化为任务/, /已关单/]) {
      assert.match(watched.stdout, expected, `人机频道时间流缺内容：${watched.stdout}`);
    }

    // 8. 收件箱始终是空的：自动验收的链条不该打扰人
    const inbox = await api<{ count: number }>('/api/inbox');
    assert.equal(inbox.count, 0, '自动验收链不该往收件箱里塞东西');
  });

  it('标了「需人工验收」时 Manager 通过后仍要人放行才关单（SPEC §5）', async () => {
    const behavior = {
      manager: { ...BEHAVIOR.manager, mode: 'delegate', requiresHumanAcceptance: true },
      worker: BEHAVIOR.worker,
    };
    await bootstrap(behavior);

    const started = json<StartWorkResponse>(
      await runCli(['do', '写一份 X 调研报告', '--json'], behavior),
    );
    assert.equal(started.task, null);

    // Manager 直接派单（mode: delegate），Worker 提交，Manager 验收——但不会关单
    const task = await until('任务物化', 90_000, async () => {
      const { tasks } = await api<{ tasks: TaskView[] }>('/api/tasks');
      return tasks[0] ?? null;
    });
    assert.equal(task.requiresHumanAcceptance, true);

    const pending = await until('收件箱里出现待放行条目', 120_000, async () => {
      const inbox = await api<{ items: Array<{ taskId: string | null; title: string }> }>(
        '/api/inbox',
      );
      return inbox.items.find((i) => i.taskId === task.id) ?? null;
    });
    assert.match(pending.title, /待你放行/, JSON.stringify(pending));

    // Manager 通过了，但任务仍然停在待验收，等人
    const beforeRelease = await api<TaskView>(`/api/tasks/${task.id}`);
    assert.equal(beforeRelease.status, 'submitted');

    const approved = await runCli(['inbox', 'approve', `task:${task.id}`, '--json'], behavior);
    assert.equal(approved.code, 0, `放行失败：${approved.stderr}`);
    assert.equal(json<{ task: TaskView }>(approved).task.status, 'completed');
  });

  it('do --wait 会一路等到 Manager 物化任务，并把它的发言播报出来', async () => {
    const behavior = {
      manager: { ...BEHAVIOR.manager, mode: 'delegate' },
      worker: BEHAVIOR.worker,
    };
    await bootstrap(behavior);

    const waited = await runCli(['do', '写一份 X 调研报告', '--wait', '--timeout', '120'], behavior);
    assert.equal(waited.code, 0, `do --wait 失败：${waited.stderr}`);

    // 物化那一刻要播报出来：任务 id 是人接下来一切操作的入口
    assert.match(waited.stderr, /Manager 已物化任务 tsk_/, waited.stderr);
    const taskId = /(tsk_[A-Za-z0-9]+)/.exec(waited.stdout)?.[1];
    assert.ok(taskId, `结果里应当有任务 id：${waited.stdout}`);

    // `--wait` 的语义是"等到任务离开 Worker 手里"（isSettledStatus），
    // 此后由 Manager 自动验收，所以这里停在待验收或已完成都是对的
    const fresh = await api<TaskView>(`/api/tasks/${taskId}`);
    assert.ok(
      ['submitted', 'completed'].includes(fresh.status),
      `实得 ${fresh.status}`,
    );
    // 派单方是 Agent 时不该让人以为该他去验收
    assert.ok(!/等你验收/.test(waited.stdout), waited.stdout);
  });

  it('--direct 绕过 Manager 直接派单，并说清楚原因（SPEC §12、§13）', async () => {
    await bootstrap();
    const started = await runCli(['do', '写一份 X 调研报告', '--direct', '--json']);
    assert.equal(started.code, 0, started.stderr);
    const body = json<StartWorkResponse>(started);

    assert.equal(body.routing.mode, 'direct');
    assert.ok(body.task !== null, '直派应当立刻物化任务');
    assert.equal(body.task!.delegatedBy, 'human');
    // SPEC §13：走了哪条路、为什么，必须说出来（--json 下进结构化输出，人类可读时进 stderr）
    assert.match(body.routing.reason, /--direct/);

    // 人也要能撤单（SPEC §7 介入原语）：撤单是终态，第二次必须明确失败
    const cancelled = await runCli([
      'task',
      'cancel',
      `task:${body.task!.id}`,
      '--reason',
      '方向改了，不做了。',
      '--json',
    ]);
    assert.equal(cancelled.code, 0, `撤单失败：${cancelled.stderr}`);
    assert.equal(json<TaskView>(cancelled).status, 'cancelled');

    const again = await runCli([
      'task',
      'cancel',
      `task:${body.task!.id}`,
      '--reason',
      '再撤一次',
    ]);
    assert.equal(again.code, 4, `重复撤单应当报冲突类退出码，实得 ${again.code}`);
  });

  it('manager init 幂等：第二次原样返回同一个 Manager，不会建出第二个', async () => {
    await bootstrap();
    const again = await runCli(['manager', 'init', '--json']);
    assert.equal(again.code, 0, again.stderr);
    const body = json<{ created: boolean; id: string; role: string }>(again);
    assert.equal(body.created, false);

    const agents = await api<{ agents: Array<{ role: string }> }>('/api/agents');
    assert.equal(agents.agents.filter((a) => a.role === 'manager').length, 1);
  });

  it('没有 Manager 时 do 走直派，并在路由说明里告诉人怎么创建（SPEC §13）', async () => {
    const worker = await runCli(['agent', 'create', 'w1', '--cwd', agentCwd]);
    assert.equal(worker.code, 0, worker.stderr);

    const started = await runCli(['do', '写一份 X 调研报告', '--json']);
    assert.equal(started.code, 0, started.stderr);
    const routing = json<StartWorkResponse>(started).routing;
    assert.equal(routing.mode, 'direct');
    assert.match(routing.reason, /没有 Manager/);
    assert.match(routing.reason, /coagent manager init/);

    // 人类可读模式下这句话必须打到 stderr（--json 下 stderr 保持干净，见 output.ts）
    const readable = await runCli(['do', '再来一件事']);
    assert.equal(readable.code, 0, readable.stderr);
    assert.match(readable.stderr, /没有 Manager/);
  });
});
