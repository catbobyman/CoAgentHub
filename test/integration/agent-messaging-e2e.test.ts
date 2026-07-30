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
 * Agent 间消息投递的真实端到端验证（21 号票收尾要求的"运行时观察"）。
 *
 * 与 test/integration/task-service.test.ts 的区别：那边换掉了"把消息投给
 * Agent"这一步（假投递），专门验规则本身对不对；这里**真守护进程、真
 * AgentSupervisor、真子进程**——被验证的是"两个真实进程之间，一个 Agent
 * 发的 request 真的会把另一个从休眠唤醒、注入到它的会话里，它真的能回话，
 * 对方真的能接着往下走"，这条链路假投递测不出来（24 号票的运行时观察就
 * 抓到过两个测试没抓到的 bug，21 号票沿用同样的纪律）。
 *
 * 假的只有最末端的 `claude` 可执行文件（本机未登录，见 manager-e2e.test.ts
 * 的同款说明）；守护进程、REST、MCP 协议往返、任务目录、事件流、状态机、
 * AgentSupervisor 的排队/唤醒/游标补投全部是真的。
 */

const ROOT = path.resolve(fileURLToPath(import.meta.url), '../../..');
const CLI = path.join(ROOT, 'src', 'cli', 'index.ts');
const FAKE_CLI = path.join(ROOT, 'test', 'helpers', 'fake-claude-cli.mjs');

let pgServer: FakePgServer;
let dataRoot: string;
let w1Cwd: string;
let w2Cwd: string;
let w3Cwd: string;

interface CliResult {
  code: number;
  stdout: string;
  stderr: string;
}

function runCli(
  args: string[],
  behavior: Record<string, unknown>,
  extraEnv: Record<string, string | undefined> = {},
): Promise<CliResult> {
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
            ...extraEnv,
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
  status: string;
  chainDepth: number;
  noProgressCount: number;
}

interface StartWorkResponse {
  task: TaskView | null;
  routing: { mode: string; agentId: string; agentName: string; reason: string };
}

interface AgentView {
  id: string;
  name: string;
  state: string;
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

async function until<T>(label: string, timeoutMs: number, probe: () => Promise<T | null>): Promise<T> {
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

beforeEach(async () => {
  pgServer = await startFakePgServer();
  dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent-msg-e2e-'));
  w1Cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent-msg-e2e-w1-'));
  w2Cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent-msg-e2e-w2-'));
  w3Cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent-msg-e2e-w3-'));
});

afterEach(async () => {
  // 守护进程停机会连带停掉它起的全部 Agent 子进程，不留孤儿
  await runCli(['daemon', 'stop'], {});
  await pgServer?.stop();
  removeTempDir(w1Cwd);
  removeTempDir(w2Cwd);
  removeTempDir(w3Cwd);
});

/**
 * 建三个 Worker 并把它们放进同一个协作空间：
 * - w1：立刻拉起进程（承接任务、发起 request 的那个）
 * - w2：以休眠态建（`--no-start`），等着被 w1 的 request 唤醒
 * - w3：同样以休眠态建，**全程不该被唤醒**——它证明"共处一个空间"不等于
 *   "空间里的消息广播给所有人"，唤醒只发生在被显式指定的收件人身上
 *
 * behavior 必须与建 Agent 时的一致：守护进程被第一条 CLI 命令拉起来，
 * 起 Agent 子进程时用的是自己那份环境变量，后面几条 CLI 传什么都不再影响
 * （manager-e2e.test.ts 踩过这条坑）。
 */
async function bootstrap(
  behavior: Record<string, unknown>,
  extraEnv: Record<string, string | undefined> = {},
): Promise<void> {
  // extraEnv 必须从**第一条**命令开始就给：守护进程是被它拉起来的，
  // 之后再传同一个环境变量不会有任何效果（同样的坑，manager-e2e.test.ts 也踩过）。
  const w1 = await runCli(['agent', 'create', 'w1', '--cwd', w1Cwd], behavior, extraEnv);
  assert.equal(w1.code, 0, `建 w1 失败：${w1.stderr}`);
  const w2 = await runCli(['agent', 'create', 'w2', '--cwd', w2Cwd, '--no-start'], behavior, extraEnv);
  assert.equal(w2.code, 0, `建 w2 失败：${w2.stderr}`);
  const w3 = await runCli(['agent', 'create', 'w3', '--cwd', w3Cwd, '--no-start'], behavior, extraEnv);
  assert.equal(w3.code, 0, `建 w3 失败：${w3.stderr}`);

  const space = await runCli(
    ['space', 'create', 'w1-w2-小队', '--agent', 'w1', '--agent', 'w2'],
    behavior,
    extraEnv,
  );
  assert.equal(space.code, 0, `建协作空间失败：${space.stderr}`);

  assert.equal((await api<AgentView>('/api/agents/w2')).state, 'sleeping', 'w2 建完应处于休眠态');
  assert.equal((await api<AgentView>('/api/agents/w3')).state, 'sleeping', 'w3 建完应处于休眠态');
}

describe('真实进程端到端：Worker 提问 → 共处空间的 Worker 回答 → Worker 继续完成（21 号票）', () => {
  it('w2 被 w1 的 request 唤醒并回话，w1 收到回话后完成任务；w3 全程不被打扰', async () => {
    const behavior = {
      worker: {
        // w1 承接任务后先问 w2 一句，等回信才收尾
        peerAsk: { to: 'w2', requestType: 'question', question: '这段接口你之前写过吗？' },
        // w2（没有自己的任务）收到别人的 request 就照这个回
        replyTo: { requestType: 'action', answer: '写过，可以直接抄之前那份，继续吧。' },
      },
    };
    await bootstrap(behavior);

    const started = json<StartWorkResponse>(
      await runCli(['do', '写一份 X 调研报告', '--agent', 'w1', '--direct', '--json'], behavior),
    );
    assert.ok(started.task, 'task 未物化');
    const taskId = started.task!.id;

    // 1. w2 从休眠态被真的唤醒——这是"对面被唤醒"的直接证据（不是"看起来投递成功"，
    //    而是它的**进程状态**真的从 sleeping 变成了 active）
    await until('w2 被 request 唤醒', 60_000, async () => {
      const w2 = await api<AgentView>('/api/agents/w2');
      return w2.state === 'active' ? w2 : null;
    });

    // 2. w1 最终完成了任务——证明它真的收到了 w2 的回信并继续往下走，
    //    而不是永远卡在"等回信"
    const completed = await until('w1 完成任务', 120_000, async () => {
      const task = await api<{ status: string }>(`/api/tasks/${taskId}`);
      return task.status === 'submitted' || task.status === 'completed' ? task : null;
    });
    assert.ok(['submitted', 'completed'].includes(completed.status));

    // 3. 任务线程里留得下完整的一问一答，kind 与 requestType/reason 如实入库
    const w1Actor = 'agent:' + (await api<AgentView>('/api/agents/w1')).id;
    const w2Actor = 'agent:' + (await api<AgentView>('/api/agents/w2')).id;
    const { events } = await api<{ events: Array<Record<string, unknown>> }>(
      `/api/tasks/${taskId}/events`,
    );
    const messages = events.filter((e) => e.type === 'task.thread.message');
    const question = messages.find(
      (e) => (e.payload as Record<string, unknown>).kind === 'request' && e.actor === w1Actor,
    );
    assert.ok(question, `任务线程里没找到 w1 发出的 request：${JSON.stringify(messages)}`);
    assert.equal((question!.payload as Record<string, unknown>).requestType, 'question');
    const answer = messages.find(
      (e) => (e.payload as Record<string, unknown>).kind === 'request' && e.actor === w2Actor,
    );
    assert.ok(answer, `任务线程里没找到 w2 的回信：${JSON.stringify(messages)}`);

    // 4. w3 与这条任务毫无关系，且从未被任何人 request/escalate 指名——
    //    全程应保持休眠。它证明"共处一个空间"只给了可见性/通信能力，
    //    不是把消息广播给空间里的每一个人。
    const w3 = await api<AgentView>('/api/agents/w3');
    assert.equal(w3.state, 'sleeping', 'w3 不该被这条与它无关的消息唤醒');
  });
});

describe('真实进程端到端：撞上因果链 TTL 即熔断转人（21 号票）', () => {
  it('把上限压到 1：w1 的提问能送到，但 w2 的回信会撞线，转人而不是静默丢弃', async () => {
    const behavior = {
      worker: {
        peerAsk: { to: 'w2', requestType: 'question', question: '这段接口你之前写过吗？' },
        replyTo: { requestType: 'action', answer: '写过，继续吧。' },
      },
    };
    // maxChainDepth=1：w1 的第一条 request（链深变 1）在限内，正常投递；
    // w2 的回信是第二条（链深变 2 > 1），撞线熔断——不再投给 w1。
    const chainDepthEnv = { COAGENTHUB_MESSAGE_MAX_CHAIN_DEPTH: '1' };
    await bootstrap(behavior, chainDepthEnv);

    const started = json<StartWorkResponse>(
      await runCli(
        ['do', '写一份 X 调研报告', '--agent', 'w1', '--direct', '--json'],
        behavior,
        chainDepthEnv,
      ),
    );
    assert.ok(started.task, 'task 未物化');
    const taskId = started.task!.id;

    // w1 的第一条 request 仍然送到了 w2（在 maxChainDepth=1 之内），
    // 唤醒它是这条链路"没有被过度收紧"的证据
    await until('w2 被第一条 request 唤醒', 60_000, async () => {
      const w2 = await api<AgentView>('/api/agents/w2');
      return w2.state === 'active' ? w2 : null;
    });

    // w2 的回信撞上因果链 TTL：转人，而不是静默丢弃
    const escalated = await until('收件箱出现防循环熔断的待办', 60_000, async () => {
      const { items } = await api<{ items: Array<{ taskId: string | null; detail: string; type: string }> }>(
        '/api/inbox',
      );
      return items.find((i) => i.taskId === taskId && /chain_ttl|链深/.test(i.detail)) ?? null;
    });
    assert.match(escalated.detail, /链深|chain_ttl/);

    // w1 因此永远没收到回信——任务应当稳定停在 in_progress，不会被误判成完成
    await new Promise((resolve) => setTimeout(resolve, 2000));
    const stillRunning = await api<{ status: string }>(`/api/tasks/${taskId}`);
    assert.equal(stillRunning.status, 'in_progress', 'w1 没收到回信，任务不该被误判成完成');
  });
});
