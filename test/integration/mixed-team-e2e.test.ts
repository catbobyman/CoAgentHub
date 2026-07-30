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

/**
 * **混编团队：Claude Manager 派单给 Codex Worker，跑完一整条任务闭环并验收通过。**
 *
 * 这是 12 号票的最后一条验收标准，也是整个"厂商中立"主张唯一能被证伪的地方——
 * 前面的用例都是单家跑单家，只有这里才会暴露"两家的会话形态不同、事件形状不同、
 * 能力不对等"这些差异有没有真的被适配器层吸收干净。
 *
 * ## 链路上什么是真的
 *
 * 真的：CLI 进程、守护进程、REST/WS、PostgreSQL 线路协议、**两套不同的适配器**、
 * 真的 MCP 协议往返（Codex Worker 用的是内核经 `-c mcp_servers.…url` 注进去的端点）、
 * 任务目录、任务状态机、事件流、三层分权。
 *
 * 假的只有两端的可执行文件。理由分别是：
 *   - `claude`：本机无头调用下未登录，真 Claude Manager 端到端跑不通；
 *   - `codex`：本机**是登录着的**，但每跑一次都在烧用户的 ChatGPT 额度
 *     （SPEC §2 约束 2），而这条链要反复跑。真 Codex 的那一档在
 *     codex-real.test.ts 里，用 COAGENTHUB_TEST_REAL_CODEX=1 门控。
 *
 * 因此**没被验证的仍然是"真实模型会不会照着协议提示词这么做"**。
 */

const ROOT = path.resolve(fileURLToPath(import.meta.url), '../../..');
const CLI = path.join(ROOT, 'src', 'cli', 'index.ts');
const FAKE_CLAUDE = path.join(ROOT, 'test', 'helpers', 'fake-claude-cli.mjs');
const FAKE_CODEX = path.join(ROOT, 'test', 'helpers', 'fake-codex-cli.mjs');

/** Manager 直接派单（不澄清），Worker 干完就交。守护进程起来时就固定，每次调用都传同一份。 */
const CLAUDE_BEHAVIOR = { manager: { mode: 'delegate', assignee: 'cx1', review: 'accept' } };
const CODEX_BEHAVIOR = { worker: { mode: 'complete', summary: 'Codex Worker 交付完毕。' } };

let pgServer: FakePgServer;
let dataRoot: string;
let agentCwd: string;

interface CliResult {
  code: number;
  stdout: string;
  stderr: string;
}

/**
 * @param realCodex 用**真**的 codex 二进制（会烧 ChatGPT 额度），只给门控用例用。
 */
function runCli(args: string[], options: { realCodex?: boolean } = {}): Promise<CliResult> {
  const codexEnv = options.realCodex
    ? {}
    : {
        COAGENTHUB_CODEX_COMMAND: process.execPath,
        COAGENTHUB_CODEX_COMMAND_ARGS: JSON.stringify([FAKE_CODEX]),
        COAGENT_FAKE_CODEX_BEHAVIOR: JSON.stringify(CODEX_BEHAVIOR),
      };
  // 走的正是真实用户在 Windows 上要走的那一步：21 号票顺带修·甲把默认档改成
  // "拒绝创建 Codex Agent"，混编团队因此必须显式承认无沙箱的风险。
  // 两档（真 codex / 假 codex）都要，闸门在 probe 上，与二进制真假无关。
  const sandboxEnv = { COAGENTHUB_CODEX_WINDOWS_SANDBOX: 'bypass' };
  return new Promise((resolve) => {
    execFile(
      process.execPath,
      ['--import', 'tsx', CLI, ...args],
      {
        cwd: ROOT,
        timeout: 300_000,
        windowsHide: true,
        encoding: 'utf8' as const,
        maxBuffer: 16 * 1024 * 1024,
        env: cliEnv({
          dataRoot,
          pgUrl: pgServer.url,
          extraEnv: {
            COAGENTHUB_CLAUDE_COMMAND: process.execPath,
            COAGENTHUB_CLAUDE_COMMAND_ARGS: JSON.stringify([FAKE_CLAUDE]),
            COAGENT_FAKE_BEHAVIOR: JSON.stringify(CLAUDE_BEHAVIOR),
            ...sandboxEnv,
            ...codexEnv,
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
  assigneeAgentId: string;
  resultStatus: string | null;
}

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
  dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent-mixed-'));
  agentCwd = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent-mixedcwd-'));
});

afterEach(async () => {
  // 守护进程停机会连带停掉它起的全部 Agent 子进程，不留孤儿
  await runCli(['daemon', 'stop']);
  await pgServer?.stop();
  removeTempDir(agentCwd);
});

describe('混编团队闭环：Claude Manager → Codex Worker（12 号票验收标准 4）', () => {
  it('派单 → Codex Worker 经内核 MCP 工具面干完 → Manager 验收 → completed', async () => {
    const manager = await runCli(['manager', 'init', '--json']);
    assert.equal(manager.code, 0, `manager init 失败：${manager.stderr}`);
    assert.equal(json<{ vendor: string }>(manager).vendor, 'claude-code');

    const worker = await runCli(['agent', 'create', 'cx1', '--vendor', 'codex', '--cwd', agentCwd, '--json']);
    assert.equal(worker.code, 0, `建 Codex Worker 失败：${worker.stderr}`);
    const workerView = json<{ vendor: string; state: string; id: string }>(worker);
    assert.equal(workerView.vendor, 'codex');
    assert.equal(workerView.state, 'active');

    const started = json<{ conversation: { id: string }; routing: { mode: string } }>(
      await runCli(['do', '写一份 X 调研报告', '--json']),
    );
    assert.equal(started.routing.mode, 'manager', JSON.stringify(started.routing));

    // Manager（Claude）物化任务并派给 Codex Worker
    const task = await until('Manager 派单', 90_000, async () => {
      const { tasks } = await api<{ tasks: TaskView[] }>('/api/tasks');
      return tasks[0] ?? null;
    });
    assert.match(task.delegatedBy, /^agent:/, '任务应当是 Manager 派的');
    assert.equal(task.assigneeAgentId, workerView.id, '应当派给了 Codex Worker');

    // Codex Worker 真的经 MCP 工具面走完 ack → 写盘 → submit，Manager 验收放行
    const completed = await until('闭环跑完并验收通过', 150_000, async () => {
      const fresh = await api<TaskView>(`/api/tasks/${task.id}`);
      return fresh.status === 'completed' ? fresh : null;
    });
    assert.equal(completed.resultStatus, 'SUCCESS');
    assert.match(
      fs.readFileSync(path.join(completed.dir, 'result.md'), 'utf8'),
      /Codex Worker 交付完毕/,
      'result.md 应当是 Codex Worker 写的那一份',
    );
    assert.ok(fs.existsSync(path.join(completed.dir, 'deliverables', 'report.md')));

    // 两家的事件进的是同一条日志、同一套类型，只有 payload.vendor 分得出是谁
    const { events } = await api<{ events: KernelEvent[] }>(`/api/tasks/${task.id}/events?limit=200`);
    assert.ok(events.length > 0);

    const all = await api<{ events: KernelEvent[] }>('/api/events?limit=500');
    const sessions = all.events.filter((e) => e.type === 'agent.session.started');
    const vendors = [...new Set(sessions.map((e) => String(e.payload.vendor)))].sort();
    assert.deepEqual(vendors, ['claude-code', 'codex'], `实得 ${JSON.stringify(vendors)}`);

    // Codex Worker 那一侧的事件形状与 Claude 同构
    const workerTypes = all.events.filter((e) => e.agentId === workerView.id).map((e) => e.type);
    for (const expected of [
      'agent.process.started',
      'agent.message.user',
      'agent.session.started',
      'agent.message.text',
      'agent.turn.ended',
    ]) {
      assert.ok(workerTypes.includes(expected), `Codex Worker 缺事件 ${expected}；实得 ${workerTypes.join(',')}`);
    }

    // 收件箱空的：Manager 派的单默认自动验收，不该打扰人（SPEC §5）
    const inbox = await api<{ count: number }>('/api/inbox');
    assert.equal(inbox.count, 0, `收件箱不该有待办：${JSON.stringify(inbox)}`);
  });

  it('`agent list --vendor codex` 与 status 能把混编团队看清楚', async () => {
    await runCli(['agent', 'create', 'cx1', '--vendor', 'codex', '--cwd', agentCwd, '--json']);
    await runCli(['agent', 'create', 'cc1', '--cwd', agentCwd, '--json']);

    const listed = json<{ agents: Array<{ name: string; vendor: string }> }>(
      await runCli(['agent', 'list', '--vendor', 'codex', '--json']),
    );
    assert.deepEqual(
      listed.agents.map((a) => a.name),
      ['cx1'],
    );

    const status = await api<{ agents: { vendors: string[]; total: number } }>('/api/status');
    assert.ok(status.agents.vendors.includes('codex'), '注册表应当把 codex 报成可用厂商');
    assert.equal(status.agents.total, 2);
  });
});

/**
 * **真 Codex Worker 端到端**（默认跳过，需 `COAGENTHUB_TEST_REAL_CODEX=1`）。
 *
 * 这是整套测试里唯一一条能回答"**真实模型会不会照着平台协议层提示词干活**"的用例——
 * 前面所有闭环测试的末端都是假 CLI，它们验的是平台这一侧的每一层，唯独验不了这个。
 * 本机 `codex` 是登录着的，所以这条路在 Codex 上走得通（`claude` 无头未登录，走不通）。
 *
 * 它同时是**内核 MCP 工具面在 Codex 上真的接上了**的唯一证据：`submit_task` 只可能
 * 经 MCP 发生，而 Codex 的 `--json` 流里**没有** MCP server 连接状态字段
 * （Claude 的 `system/init.mcp_servers[].status` 在这家没有对应物），
 * 所以"连没连上"没法靠事件流断言，只能靠"它真的调成了工具"来证明。
 *
 * 一次运行 = 一个真实 Codex 回合。任务刻意做到最小。
 */
describe(
  '真 Codex Worker：内核 MCP 工具面真的接上了',
  {
    skip:
      process.env.COAGENTHUB_TEST_REAL_CODEX === '1'
        ? false
        : '需显式设 COAGENTHUB_TEST_REAL_CODEX=1 才跑（会消耗 ChatGPT 订阅额度）',
  },
  () => {
    it('直派给真 Codex Worker → 它经 MCP 接单、写盘、提交 → 待验收', async () => {
      const worker = await runCli(
        ['agent', 'create', 'cx1', '--vendor', 'codex', '--cwd', agentCwd, '--json'],
        { realCodex: true },
      );
      assert.equal(worker.code, 0, `建真 Codex Worker 失败：${worker.stderr}`);

      // 没有 Manager，`do` 走直派（SPEC §13）。任务刻意最小，把这次真实调用压到最低。
      const started = json<{ task: { id: string } | null }>(
        await runCli(
          ['do', '在 deliverables/ 下写一个 hello.md，内容就一行：hello from codex', '--json'],
          { realCodex: true },
        ),
      );
      assert.ok(started.task, '直派应当当场物化任务');

      const submitted = await until('真 Codex Worker 提交结果', 300_000, async () => {
        const fresh = await api<TaskView>(`/api/tasks/${started.task!.id}`);
        return ['submitted', 'accepted', 'completed'].includes(fresh.status) ? fresh : null;
      });

      // result.md 是内核在 submit_task 时校验过结构的那一份 —— 说明协议层被真实模型执行了
      assert.ok(
        submitted.resultStatus !== null,
        `内核应当从 result.md 里读出状态，实得 ${JSON.stringify(submitted)}`,
      );

      // MCP 工具调用在事件流里应当看得见（Codex 的 mcp_tool_call 条目）
      const all = await api<{ events: KernelEvent[] }>('/api/events?limit=500');
      const toolCalls = all.events.filter((e) => e.type === 'agent.tool.invoked');
      assert.ok(
        toolCalls.some((e) => String(e.payload.name) === 'mcp_tool_call'),
        `事件流里应当有 Codex 的 MCP 工具调用；实得 ${JSON.stringify(toolCalls.map((e) => e.payload.name))}`,
      );
    });
  },
);
