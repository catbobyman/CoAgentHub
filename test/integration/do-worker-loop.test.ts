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
import { daemonFetch } from '../helpers/api-auth.js';

/**
 * `coagent do` → Worker 干活 → `coagent inbox approve` 的完整闭环（SPEC §14）。
 *
 * 链路上除了最末端的 `claude` 可执行文件，其余全是真的：真 CLI 进程、真守护进程、
 * 真 REST/WS、真 PostgreSQL 线路协议、真 MCP 协议往返、真任务目录、真事件流。
 *
 * ## 为什么末端是假 CLI，以及这意味着什么没被验证
 *
 * 本机 `claude` 在无头调用下未登录（`claude auth status` 报 `loggedIn: false`），
 * 真实 Claude Code Worker 端到端目前**跑不通**。替代方案是让假 CLI 读内核注入给它的
 * `--mcp-config`，用官方 MCP 客户端连上真的内核工具面，按平台协议走一遍
 * ack_task → 写 result.md → send_message → submit_task。
 *
 * 因此被验证的是**平台这一侧的每一层**；**没被验证的是"真实模型会不会照着
 * 平台协议层提示词这么做"**——那需要一个登录过的 CLI，见 claude-code-real.test.ts
 * 里 COAGENTHUB_TEST_REAL_CLAUDE 门控的那一档。
 */

const ROOT = path.resolve(fileURLToPath(import.meta.url), '../../..');
const CLI = path.join(ROOT, 'src', 'cli', 'index.ts');
const FAKE_CLI = path.join(ROOT, 'test', 'helpers', 'fake-claude-cli.mjs');

let pgServer: FakePgServer;
let dataRoot: string;
let agentCwd: string;

interface CliResult {
  code: number;
  stdout: string;
  stderr: string;
}

function runCli(args: string[], workerBehavior: Record<string, unknown> = {}): Promise<CliResult> {
  return new Promise((resolve) => {
    execFile(
      process.execPath,
      ['--import', 'tsx', CLI, ...args],
      {
        cwd: ROOT,
        timeout: 120_000,
        windowsHide: true,
        encoding: 'utf8' as const,
        maxBuffer: 16 * 1024 * 1024,
        env: cliEnv({
          dataRoot,
          pgUrl: pgServer.url,
          extraEnv: {
            COAGENTHUB_CLAUDE_COMMAND: process.execPath,
            COAGENTHUB_CLAUDE_COMMAND_ARGS: JSON.stringify([FAKE_CLI]),
            COAGENT_FAKE_BEHAVIOR: JSON.stringify({ worker: workerBehavior }),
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

beforeEach(async () => {
  pgServer = await startFakePgServer();
  dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent-do-'));
  agentCwd = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent-docwd-'));
});

afterEach(async () => {
  // 守护进程停机会连带停掉它起的全部 Agent 子进程，不留孤儿
  await runCli(['daemon', 'stop']);
  await pgServer?.stop();
  removeTempDir(agentCwd);
});

interface TaskView {
  id: string;
  title: string;
  status: string;
  dir: string;
  resultStatus: string | null;
  revisionCount: number;
  requiresHumanAcceptance: boolean;
}

interface DoResponse {
  conversation: { id: string; title: string };
  task: TaskView;
  routing: { agentId: string; agentName: string; reason: string };
}

interface InboxListResponse {
  items: Array<{ id: string; type: string; taskId: string | null; title: string }>;
  count: number;
}

/**
 * 直接读一次内核 REST。
 *
 * 轮询用途刻意不走 CLI 子进程：每次轮询都 fork 一个 tsx 进程会让这条用例慢上一个
 * 数量级，而被验证的东西（任务状态）与走哪条客户端无关——CLI 那条路径已由
 * `do --wait` 与 `inbox` 各命令覆盖。
 */
async function readTask(taskId: string): Promise<TaskView> {
  const state = JSON.parse(fs.readFileSync(path.join(dataRoot, 'daemon.json'), 'utf8')) as {
    host: string;
    port: number;
  };
  const response = await daemonFetch(dataRoot, `http://${state.host}:${state.port}/api/tasks/${taskId}`);
  if (!response.ok) throw new Error(`读任务失败：HTTP ${response.status}`);
  return (await response.json()) as TaskView;
}

/** 轮询到任务进入期望状态；超时即失败并带上实际状态，免得只报一句"超时"。 */
async function waitForStatus(taskId: string, want: string, timeoutMs: number): Promise<TaskView> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const task = await readTask(taskId);
    if (task.status === want) return task;
    if (Date.now() >= deadline) {
      throw new Error(`等待任务 ${taskId} 进入 ${want} 超时，实际状态 ${task.status}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 300));
  }
}

async function createWorker(name = 'w1', behavior: Record<string, unknown> = {}): Promise<void> {
  const created = await runCli(['agent', 'create', name, '--cwd', agentCwd], behavior);
  assert.equal(created.code, 0, `建 Worker 失败：${created.stderr}`);
}

describe('coagent do → Worker → inbox 全链路 (SPEC §14)', () => {
  it('派单 → Worker 经 MCP 干完 → 待验收 → approve → completed', async () => {
    await createWorker();

    const started = await runCli(['do', '写一份 X 调研报告', '--wait', '--timeout', '90', '--json']);
    assert.equal(started.code, 0, `do 失败：${started.stderr}`);
    const body = json<DoResponse>(started);

    // 先建 Conversation，再物化 Task（SPEC §4）
    assert.match(body.conversation.id, /^cnv_/);
    assert.match(body.task.id, /^tsk_/);
    assert.equal(body.task.title, '写一份 X 调研报告');
    // SPEC §5：无 Manager 期间默认需人工验收
    assert.equal(body.task.requiresHumanAcceptance, true);

    // Worker 真的干完并提交了（状态由内核在 submit_task 时按 result.md 判定）
    assert.equal(body.task.status, 'submitted', `实得 ${body.task.status}`);
    assert.equal(body.task.resultStatus, 'SUCCESS');

    // 任务目录骨架落地，且交付物真的被写进 deliverables/
    for (const entry of ['spec.md', 'plan.md', 'result.md', 'input', 'progress', 'deliverables', 'workspace']) {
      assert.ok(fs.existsSync(path.join(body.task.dir, entry)), `任务目录缺 ${entry}`);
    }
    assert.ok(fs.existsSync(path.join(body.task.dir, 'deliverables', 'report.md')));
    assert.match(fs.readFileSync(path.join(body.task.dir, 'spec.md'), 'utf8'), /写一份 X 调研报告/);

    // 收件箱里有一条待验收
    const inboxList = json<InboxListResponse>(await runCli(['inbox', 'list', '--json']));
    assert.equal(inboxList.count, 1, `收件箱条目数不对：${JSON.stringify(inboxList)}`);
    assert.equal(inboxList.items[0]!.taskId, body.task.id);

    // show 能看到 Worker 提交的结果
    const shown = await runCli(['inbox', 'show', `task:${body.task.id}`]);
    assert.equal(shown.code, 0, shown.stderr);
    assert.match(shown.stdout, /SUCCESS/);

    // 放行 → completed
    const approved = await runCli(['inbox', 'approve', `task:${body.task.id}`, '--json']);
    assert.equal(approved.code, 0, `approve 失败：${approved.stderr}`);
    assert.equal(json<{ task: TaskView }>(approved).task.status, 'completed');

    // 处理完就不该再留在收件箱里（SPEC §4：处理后条目 resolved）
    const after = json<InboxListResponse>(await runCli(['inbox', 'list', '--json']));
    assert.equal(after.count, 0);
  });

  it('watch task:<id> 能回放整条时间流：派单 / 接单 / 进度 / 提交 / 待验收', async () => {
    await createWorker();
    const body = json<DoResponse>(
      await runCli(['do', '写一份 X 调研报告', '--wait', '--timeout', '90', '--json']),
    );

    const watched = await runCli([
      'watch',
      `task:${body.task.id}`,
      '--since',
      '0',
      '--timeout',
      '8',
      '--jsonl',
    ]);
    // --timeout 是"最多监听这么久"的硬收口（19 号票定的接口，manager-e2e 锁了同语义）：
    // 历史回放完后任务已归档、不会再有新事件，到点按 timeout（退出码 6）结束，
    // 且 --jsonl 下收口错误是 stdout 上最后一行结构化错误，不能混进事件序列。
    assert.equal(watched.code, 6, watched.stderr);
    const parsedLines = watched.stdout
      .split(/\r?\n/)
      .filter((line) => line.trim() !== '')
      .map(
        (line) =>
          JSON.parse(line) as {
            type: string;
            seq: number;
            payload: Record<string, unknown>;
            error?: { code?: string };
          },
      );
    const closing = parsedLines.find((line) => line.error !== undefined);
    assert.equal(closing?.error?.code, 'timeout', '监听超时收口必须是一行结构化 timeout 错误');
    const events = parsedLines.filter((line) => line.error === undefined);

    const types = events.map((e) => e.type);
    for (const expected of [
      'task.lifecycle.created',
      'task.lifecycle.delegated',
      'agent.message.user', // 派单消息（挂了 taskId 才会出现在这条流里）
      'task.status.changed',
      'task.thread.message', // Worker 的进度播报
      'task.result.submitted',
      'notification.task.review_required',
    ]) {
      assert.ok(types.includes(expected), `任务时间流缺 ${expected}，实得：${types.join(', ')}`);
    }

    // seq 严格递增：GUI 时间流与断线补收都靠它排序
    const seqs = events.map((e) => e.seq);
    assert.deepEqual(seqs, [...seqs].sort((a, b) => a - b));

    // 人类可读渲染也要能出（不是只有 --jsonl 可用）
    const readable = await runCli([
      'watch',
      `task:${body.task.id}`,
      '--since',
      '0',
      '--timeout',
      '8',
    ]);
    assert.match(readable.stdout, /已派单给/);
    assert.match(readable.stdout, /已提交结果/);
  });

  it('打回即回炉：reject → 回到待接单、意见投给 Worker、Worker 再跑一轮', async () => {
    await createWorker();
    const body = json<DoResponse>(
      await runCli(['do', '写一份 X 调研报告', '--wait', '--timeout', '90', '--json']),
    );
    assert.equal(body.task.status, 'submitted');

    const rejected = await runCli([
      'inbox',
      'reject',
      `task:${body.task.id}`,
      '--reason',
      '结论只有两条，缺一条。',
      '--json',
    ]);
    assert.equal(rejected.code, 0, `reject 失败：${rejected.stderr}`);
    const afterReject = json<{ task: TaskView }>(rejected).task;
    assert.equal(afterReject.revisionCount, 1);
    // 回炉：submitted → revision → assigned 一气呵成，不停在没人推的 revision 上
    assert.ok(
      ['assigned', 'in_progress', 'submitted'].includes(afterReject.status),
      `回炉后状态应已重新可派，实得 ${afterReject.status}`,
    );

    // Worker 收到回炉意见后会再跑一轮，最终重新提交并再次进收件箱
    const settled = await waitForStatus(body.task.id, 'submitted', 60_000);
    assert.equal(settled.revisionCount, 1);

    const inboxList = json<InboxListResponse>(await runCli(['inbox', 'list', '--json']));
    assert.equal(inboxList.count, 1, `实得 ${JSON.stringify(inboxList)}`);

    // 打回的意见与两次迁移都留在任务线程里，可事后审读
    const watched = await runCli([
      'watch',
      `task:${body.task.id}`,
      '--since',
      '0',
      '--timeout',
      '8',
      '--jsonl',
    ]);
    const transitions = watched.stdout
      .split(/\r?\n/)
      .filter((line) => line.trim() !== '')
      .map((line) => JSON.parse(line) as { type: string; payload: Record<string, unknown> })
      .filter((e) => e.type === 'task.status.changed')
      .map((e) => `${e.payload.from}→${e.payload.to}`);
    assert.ok(transitions.includes('submitted→revision'), transitions.join(', '));
    assert.ok(transitions.includes('revision→assigned'), transitions.join(', '));
  });

  it('Worker 报 BLOCKED 时任务转阻塞并进收件箱', async () => {
    await createWorker('w1', { mode: 'blocked', summary: '缺少上游接口文档。' });
    const body = json<DoResponse>(
      await runCli(['do', '给订单服务加限流', '--wait', '--timeout', '90', '--json'], {
        mode: 'blocked',
        summary: '缺少上游接口文档。',
      }),
    );
    assert.equal(body.task.status, 'blocked');
    assert.equal(body.task.resultStatus, 'BLOCKED');

    const inboxList = json<InboxListResponse>(await runCli(['inbox', 'list', '--json']));
    assert.equal(inboxList.count, 1);
    assert.equal(inboxList.items[0]!.type, 'notification.task.blocked');
  });

  it('没有 Worker 时 do 报可操作的前置依赖错误，而不是建出一个没人做的任务', async () => {
    const result = await runCli(['do', '随便做点什么']);
    assert.equal(result.code, 7, `实得退出码 ${result.code}：${result.stderr}`);
    assert.match(result.stderr, /没有任何 Worker Agent/);
    assert.match(result.stderr, /coagent agent create/);
  });

  it('多个 Worker 时不替你猜派给谁，并列出候选（SPEC §13：不静默猜测）', async () => {
    await createWorker('w1', { mode: 'ignore' });
    await createWorker('w2', { mode: 'ignore' });

    const ambiguous = await runCli(['do', '做点什么']);
    assert.equal(ambiguous.code, 2, `实得退出码 ${ambiguous.code}：${ambiguous.stderr}`);
    assert.match(ambiguous.stderr, /w1/);
    assert.match(ambiguous.stderr, /w2/);
    assert.match(ambiguous.stderr, /--agent/);

    // 显式指定就能派出去，且路由理由要打给用户看
    const explicit = await runCli(['do', '做点什么', '--agent', 'w2'], { mode: 'ignore' });
    assert.equal(explicit.code, 0, explicit.stderr);
    assert.match(explicit.stderr, /路由：派给 w2/);
  });
});
