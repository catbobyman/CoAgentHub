import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createClaudeCodeAdapter } from '../../src/kernel/adapters/claude-code/adapter.js';
import { removeTempDir } from '../helpers/tmpdir.js';
import type {
  AgentSession,
  AgentSpawnSpec,
  NormalizedEvent,
} from '../../src/kernel/adapters/types.js';

/**
 * Claude Code 适配器：进程形态、消息注入、优雅终止、resume 回原 cwd。
 *
 * 全部打在**假 CLI** 上（test/helpers/fake-claude-cli.mjs）——见那个文件顶部关于
 * 订阅额度的说明。假 CLI 的输出照真实 2.1.220 的形状写，且能精确制造崩溃、
 * 额度耗尽这些真 CLI 上没法按需复现的故障。
 *
 * 真 CLI 的验证另见 claude-code-real.test.ts（默认跳过，只在显式开关下跑）。
 */

const ROOT = path.resolve(fileURLToPath(import.meta.url), '../../..');
const FAKE_CLI = path.join(ROOT, 'test', 'helpers', 'fake-claude-cli.mjs');

let workDir: string;
let scratchDir: string;
let recordFile: string;
let stateFile: string;
/** 每个用例开出去的会话都登记在这，afterEach 精确清理——绝不批量杀进程。 */
let openSessions: AgentSession[] = [];

beforeEach(() => {
  workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent-adapter-cwd-'));
  scratchDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent-adapter-scratch-'));
  recordFile = path.join(scratchDir, 'invocations.jsonl');
  stateFile = path.join(scratchDir, 'state.json');
  openSessions = [];
});

afterEach(async () => {
  for (const session of openSessions) {
    await session.stop({ timeoutMs: 2000 }).catch(() => undefined);
  }
  openSessions = [];
  removeTempDir(workDir);
  removeTempDir(scratchDir);
});

interface Behavior {
  recordFile?: string;
  stateFile?: string;
  crashOnStart?: boolean;
  crashOnTurn?: number;
  alwaysCrash?: boolean;
  emitToolUse?: boolean;
  emitRateLimit?: 'retry' | 'exhausted';
  emitUnknownLine?: boolean;
  emitApiError?: boolean;
  ignoreSigterm?: boolean;
  ignoreStdinEnd?: boolean;
  mcpStatus?: string;
}

function adapterWith(behavior: Behavior = {}) {
  return createClaudeCodeAdapter({
    command: process.execPath,
    commandArgs: [FAKE_CLI],
    scratchDir,
    env: {
      ...process.env,
      COAGENT_FAKE_BEHAVIOR: JSON.stringify({ recordFile, stateFile, ...behavior }),
    },
  });
}

function spec(overrides: Partial<AgentSpawnSpec> = {}): AgentSpawnSpec {
  return {
    agentId: 'agt_test',
    cwd: workDir,
    session: { mode: 'new' },
    permission: { mode: 'accept-edits' },
    ...overrides,
  };
}

/** 收集归一化事件，并提供"等到出现某种事件"的原语。 */
function collector() {
  const events: NormalizedEvent[] = [];
  const waiters: Array<{ match: (e: NormalizedEvent) => boolean; resolve: (e: NormalizedEvent) => void }> = [];

  const sink = (event: NormalizedEvent): void => {
    events.push(event);
    for (let i = waiters.length - 1; i >= 0; i--) {
      if (waiters[i]!.match(event)) {
        waiters[i]!.resolve(event);
        waiters.splice(i, 1);
      }
    }
  };

  const waitFor = (
    match: (e: NormalizedEvent) => boolean,
    label: string,
    timeoutMs = 10_000,
  ): Promise<NormalizedEvent> => {
    const existing = events.find(match);
    if (existing) return Promise.resolve(existing);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error(`等待「${label}」超时；已收到：${events.map((e) => e.kind).join(',')}`)),
        timeoutMs,
      );
      waiters.push({
        match,
        resolve: (e) => {
          clearTimeout(timer);
          resolve(e);
        },
      });
    });
  };

  return { events, sink, waitFor };
}

function readRecords(): Array<Record<string, any>> {
  if (!fs.existsSync(recordFile)) return [];
  return fs
    .readFileSync(recordFile, 'utf8')
    .split('\n')
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line));
}

async function start(adapter: ReturnType<typeof adapterWith>, s: AgentSpawnSpec, sink: (e: NormalizedEvent) => void) {
  const session = await adapter.start(s, sink);
  openSessions.push(session);
  return session;
}

describe('Claude Code 适配器：能力声明', () => {
  it('如实声明本家能力，且把"别家没有"的维度都表达出来', () => {
    const { capabilities } = adapterWith();
    // Claude Code 是三家里唯一有逐操作审批回调的（SPEC §2 约束 5）
    assert.equal(capabilities.perOperationApproval, true);
    // 会话按项目目录作用域（SPEC §2 约束 4）—— resume 必须回原 cwd
    assert.equal(capabilities.sessionScopedToCwd, true);
    assert.equal(capabilities.resume, 'session-id');
    assert.equal(capabilities.processModel, 'resident');
    // 只有它能从事件流里直接读到额度信号（SPEC §2 约束 2）
    assert.equal(capabilities.rateLimitSignal, 'events');
  });
});

describe('Claude Code 适配器：常驻进程与消息注入', () => {
  it('start 拉起进程并在原 cwd 上跑', async () => {
    const { sink, waitFor } = collector();
    const session = await start(adapterWith(), spec(), sink);
    await session.send({ text: '你好' });

    const sessionEvent = await waitFor((e) => e.kind === 'session', 'session');
    assert.equal(sessionEvent.kind, 'session');
    if (sessionEvent.kind !== 'session') return;
    assert.equal(
      fs.realpathSync(sessionEvent.cwd!),
      fs.realpathSync(workDir),
      'CLI 必须在指定的工作目录里跑',
    );
    assert.ok(session.pid !== null, '常驻形态下应有活着的子进程');
  });

  it('一个进程连续处理多条消息（常驻，不是每条起一个进程）', async () => {
    const { sink, waitFor } = collector();
    const session = await start(adapterWith(), spec(), sink);

    await session.send({ text: '第一条' });
    await waitFor((e) => e.kind === 'turn_end', '第一回合结束');
    const pidAfterFirst = session.pid;

    await session.send({ text: '第二条' });
    await waitFor(
      (e) => e.kind === 'text' && e.text.includes('第二条'),
      '第二条的回复',
    );

    assert.equal(session.pid, pidAfterFirst, '第二条不该起新进程');
    assert.equal(readRecords().length, 1, '常驻形态下 CLI 只被调起一次');
  });

  it('文本 / 工具调用 / 工具结果 / 回合结束都被归一化后送出', async () => {
    const { sink, waitFor } = collector();
    const session = await start(adapterWith({ emitToolUse: true }), spec(), sink);
    await session.send({ text: '干活' });

    await waitFor((e) => e.kind === 'text', 'text');
    await waitFor((e) => e.kind === 'tool_use', 'tool_use');
    await waitFor((e) => e.kind === 'tool_result', 'tool_result');
    await waitFor((e) => e.kind === 'turn_end', 'turn_end');
  });

  it('额度事件可辨识（SPEC §2 约束 2 的一等故障态）', async () => {
    const { sink, waitFor } = collector();
    const session = await start(adapterWith({ emitRateLimit: 'exhausted' }), spec(), sink);
    await session.send({ text: '干活' });

    const event = await waitFor((e) => e.kind === 'rate_limit', 'rate_limit');
    assert.partialDeepStrictEqual(event, { kind: 'rate_limit', exhausted: true });
  });

  it('未识别的输出行不被吞掉，原样上报', async () => {
    const { sink, waitFor } = collector();
    const session = await start(adapterWith({ emitUnknownLine: true }), spec(), sink);
    await session.send({ text: '干活' });

    const event = await waitFor((e) => e.kind === 'unrecognized', 'unrecognized');
    assert.match((event as { raw: string }).raw, /brand_new_event_from_the_future/);
  });

  it('--interrupt 先发控制帧再发消息（能力声明为 true 的那一家才走得到这里）', async () => {
    // 02 号票只负责把"打断"这条能力接通并证明它可用；
    // 排队语义与人机交互面归 15 号票。
    const { sink, waitFor } = collector();
    const session = await start(adapterWith(), spec(), sink);
    await session.send({ text: '停一下', interrupt: true });

    // 假 CLI 收到 control_request 会回 control_response，随后照常处理消息
    await waitFor((e) => e.kind === 'text' && e.text.includes('停一下'), '打断后的回复');
    assert.equal(adapterWith().capabilities.interrupt, true);
  });

  it('提示词经文件传入，不进 argv（Windows 批处理垫片的元字符雷区）', async () => {
    const { sink, waitFor } = collector();
    const session = await start(
      adapterWith(),
      spec({ appendSystemPrompt: '你是 Worker & 你要 100% 认真' }),
      sink,
    );
    await session.send({ text: 'hi' });
    await waitFor((e) => e.kind === 'session', 'session');

    const record = readRecords()[0]!;
    assert.equal(record.appendSystemPrompt, '你是 Worker & 你要 100% 认真', '提示词内容要原样送达');
    assert.ok(
      !record.argv.some((arg: string) => arg.includes('你是 Worker')),
      '提示词原文不该出现在 argv 里',
    );
    assert.ok(record.argv.includes('--append-system-prompt-file'));
  });
});

describe('Claude Code 适配器：版本陷阱防御（SPEC §2 约束 6）', () => {
  it('MCP / 设置来源等一律显式传参，不依赖默认值', async () => {
    const { sink, waitFor } = collector();
    const session = await start(
      adapterWith(),
      spec({ mcpConfig: { mcpServers: { coagenthub: { type: 'http', url: 'http://127.0.0.1:1/mcp' } } } }),
      sink,
    );
    await session.send({ text: 'hi' });
    await waitFor((e) => e.kind === 'session', 'session');

    const argv: string[] = readRecords()[0]!.argv;
    // --bare 将成为 -p 的默认行为，届时 MCP/hooks/设置都不再自动发现，
    // 所以这些必须现在就显式传，而不是靠默认值。
    assert.ok(argv.includes('--mcp-config'), '必须显式传 --mcp-config');
    assert.ok(argv.includes('--strict-mcp-config'), '必须显式钉死只用我们注入的 MCP');
    assert.ok(argv.includes('--setting-sources'), '必须显式声明设置来源');
    assert.ok(argv.includes('--print') && argv.includes('--verbose'));
  });

  /**
   * 以下两条钉住的是**真实闭环第一次跑通前挡在路上的两个硬阻断**（真 CLI 实测）。
   * 两者都属于"平台自己注入了能力、却忘了同时授权"的同一类失误。
   */
  it('内核工具面被自动加进 allowedTools —— 平台自己注入的工具不该再等人批准', async () => {
    const { sink, waitFor } = collector();
    const session = await start(
      adapterWith(),
      spec({ mcpConfig: { mcpServers: { coagenthub: { type: 'http', url: 'http://127.0.0.1:1/mcp' } } } }),
      sink,
    );
    openSessions.push(session);
    await session.send({ text: 'hi' });
    await waitFor((e) => e.kind === 'session', 'session');

    const argv: string[] = readRecords()[0]!.argv;
    const allowed = argv[argv.indexOf('--allowedTools') + 1] ?? '';
    // 实测：不加这一条，Worker 调 ack_task 会收到
    // "Claude requested permissions to use mcp__coagenthub__ack_task, but you haven't granted it yet."
    // 而无头模式下根本没有人能批准 —— 任务状态机从此一步也走不动。
    assert.ok(
      allowed.split(',').includes('mcp__coagenthub'),
      `内核 MCP 工具面必须在 allowedTools 里，实得 ${JSON.stringify(allowed)}`,
    );
  });

  it('额外可访问目录经 --add-dir 传入 —— 任务目录不在 cwd 这棵树下', async () => {
    const { sink, waitFor } = collector();
    const taskDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent-adapter-tasks-'));
    try {
      const session = await start(adapterWith(), spec({ additionalDirectories: [taskDir] }), sink);
      openSessions.push(session);
      await session.send({ text: 'hi' });
      await waitFor((e) => e.kind === 'session', 'session');

      const argv: string[] = readRecords()[0]!.argv;
      // 实测：任务目录在 ~/.coagenthub/tasks/ 下，与 Agent 的 cwd 不同源。
      // 不传 --add-dir 时 CLI 硬阻断：
      // "…was blocked. For security, Claude Code may only access files in the allowed working directories"
      // 症状是 Worker 读不到 spec.md、写不了 result.md，只能回一句"我被挡住了"然后收工。
      assert.ok(argv.includes('--add-dir'), '必须显式传 --add-dir');
      assert.equal(argv[argv.indexOf('--add-dir') + 1], taskDir);
    } finally {
      removeTempDir(taskDir);
    }
  });

  it('注入了 MCP 但 CLI 报告没连上 → 报错误事件，不静默跑一个残废 Agent', async () => {
    const { sink, waitFor } = collector();
    const session = await start(
      adapterWith({ mcpStatus: 'failed' }),
      spec({ mcpConfig: { mcpServers: { coagenthub: { type: 'http', url: 'http://127.0.0.1:1/mcp' } } } }),
      sink,
    );
    await session.send({ text: 'hi' });

    const event = await waitFor((e) => e.kind === 'error', 'MCP 未就绪的错误事件');
    assert.match((event as { message: string }).message, /MCP/);
  });
});

describe('Claude Code 适配器：终止与恢复', () => {
  it('stop 优雅终止，exited 兑现且标记为主动停止', async () => {
    const { sink, waitFor } = collector();
    const session = await start(adapterWith(), spec(), sink);
    await session.send({ text: 'hi' });
    await waitFor((e) => e.kind === 'turn_end', 'turn_end');

    const exit = await session.stop({ timeoutMs: 5000 });
    assert.equal(exit.intentional, true);
    assert.equal(session.pid, null, '停掉之后不该还挂着 pid');
  });

  it('CLI 装死不理会关闭 stdin 与 SIGTERM 时，升级到强杀且不挂住', async () => {
    const { sink, waitFor } = collector();
    const session = await start(
      adapterWith({ ignoreStdinEnd: true, ignoreSigterm: true }),
      spec(),
      sink,
    );
    await session.send({ text: 'hi' });
    await waitFor((e) => e.kind === 'turn_end', 'turn_end');

    const started = Date.now();
    const exit = await session.stop({ timeoutMs: 800 });
    assert.equal(exit.intentional, true);
    assert.ok(Date.now() - started < 8000, '优雅终止必须有上限，不能永远等下去');
  });

  it('进程意外退出时 exited 兑现且标记为非主动（监督者据此重试）', async () => {
    const { sink } = collector();
    const session = await start(adapterWith({ crashOnTurn: 1 }), spec(), sink);
    await session.send({ text: 'hi' });

    const exit = await session.exited;
    assert.equal(exit.intentional, false, '崩溃退出必须与主动停止可区分');
    assert.equal(exit.code, 9);
  });

  it('resume 模式用 --resume 续原会话，且回到原 cwd（SPEC §2 约束 4）', async () => {
    const { sink, waitFor } = collector();
    const session = await start(
      adapterWith(),
      spec({ session: { mode: 'resume', sessionId: '11111111-2222-4333-8444-555555555555' } }),
      sink,
    );
    await session.send({ text: 'hi' });
    await waitFor((e) => e.kind === 'session', 'session');

    const record = readRecords()[0]!;
    assert.equal(record.resumed, true, 'resume 模式必须走 --resume');
    assert.equal(record.argv[record.argv.indexOf('--resume') + 1], '11111111-2222-4333-8444-555555555555');
    assert.equal(fs.realpathSync(record.cwd), fs.realpathSync(workDir), 'resume 必须回原 cwd');
  });

  it('新会话也预先定死会话 id，进程没起来也知道该 resume 谁', async () => {
    // 实测：真 CLI 的 system/init 要等第一条消息之后才发。若只靠它来得知会话 id，
    // 进程在首条消息前崩掉就永远拿不到 id，续接直接断线。所以由我们先定 id。
    const { sink, waitFor } = collector();
    const session = await start(adapterWith(), spec(), sink);
    assert.ok(session.sessionId, '会话 id 应在 start 之后立刻可用');

    await session.send({ text: 'hi' });
    const event = await waitFor((e) => e.kind === 'session', 'session');
    assert.equal(
      (event as { sessionId: string }).sessionId,
      session.sessionId,
      'CLI 报回的会话 id 应与我们指定的一致',
    );
  });
});

describe('Claude Code 适配器：探测', () => {
  it('probe 报告可用性与版本，且不触发任何模型调用', async () => {
    const probe = await adapterWith().probe();
    assert.equal(probe.available, true);
    assert.equal(probe.version, '2.1.220');
    assert.deepEqual(readRecords(), [], '探测不该被记成一次会话调起（更不该发消息）');
  });

  it('CLI 不存在时 probe 报不可用并给中文原因，而不是抛异常', async () => {
    const probe = await createClaudeCodeAdapter({
      command: 'definitely-not-installed-cli-xyz',
      scratchDir,
    }).probe();
    assert.equal(probe.available, false);
    assert.match(probe.reason ?? '', /找不到|未安装/);
  });
});
