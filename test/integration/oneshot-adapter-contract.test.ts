import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createTestDb, type TestDb } from '../helpers/db.js';
import { removeTempDir } from '../helpers/tmpdir.js';
import { EventLog } from '../../src/kernel/events/event-log.js';
import { AgentSupervisor } from '../../src/kernel/agents/supervisor.js';
import { AGENT_EVENT_TYPES, NOTIFICATION_EVENT_TYPES } from '../../src/kernel/agents/events.js';
import { createLineSplitter } from '../../src/kernel/adapters/jsonl.js';
import { spawnCli } from '../../src/kernel/adapters/spawn.js';
import { normalizeClaudeCodeLine } from '../../src/kernel/adapters/claude-code/normalize.js';
import type {
  AdapterCapabilities,
  AgentSession,
  AgentSpawnSpec,
  CliAdapter,
  NormalizedEventSink,
  SessionExit,
  VendorId,
} from '../../src/kernel/adapters/types.js';
import type { AdapterRegistry } from '../../src/kernel/adapters/registry.js';
import type { KernelEvent } from '../../src/kernel/events/types.js';
import { FakeVendorPoolGate } from '../helpers/quota-gate.js';

/**
 * **oneshot（按需 spawn+resume）退化路径的契约测试 —— 12/14 号票请读这个文件。**
 *
 * SPEC §6 允许"个别 CLI 交互模式不健壮时，该适配器可退化为按需 spawn+resume，
 * 对上层透明"。02 号票把这条退化路径做成了接口的一等公民，但 Claude Code 走的是
 * 常驻形态，所以光有类型声明没有可执行的证据——12/14 号票会拿到一份没人验证过的契约。
 *
 * 这个文件补上那份证据：下面的 OneshotSession 是一个**最小但完整的 oneshot 适配器
 * 参考实现**，用同一个假 CLI、跑在同一个监督者上。它证明的性质是：
 *
 *   1. 每个回合起一个新进程、跑完就退，上层（监督者）代码一行都不用改；
 *   2. 回合内进程的正常退出**不会**被误判成崩溃，因而不触发 resume 重试；
 *   3. 回合间隙 pid 为 null 是合法的，不影响消息注入；
 *   4. 除首个回合外一律 --resume 续接，且始终回原 cwd（SPEC §2 约束 4）。
 *
 * 第 2 条是最容易写错、后果最严重的一条：把每次正常的回合结束都兑现 `exited`，
 * 监督者会理解成"崩了"，于是每个回合都触发一次重试，几个回合就把重试上限烧穿、
 * 把 Agent 标成异常。详见 adapters/types.ts 中 SessionExit 上方的约定。
 */

const ROOT = path.resolve(fileURLToPath(import.meta.url), '../../..');
const FAKE_CLI = path.join(ROOT, 'test', 'helpers', 'fake-claude-cli.mjs');

let testDb: TestDb;
let eventLog: EventLog;
let supervisor: AgentSupervisor;
let workDir: string;
let scratchDir: string;
let recordFile: string;
let stateFile: string;

// ---------------------------------------------------------------------------
// 参考实现：oneshot 会话
// ---------------------------------------------------------------------------

const ONESHOT_CAPABILITIES: AdapterCapabilities = {
  // 关键：这一家自报按需 spawn，而不是常驻
  processModel: 'oneshot',
  resume: 'session-id',
  sessionScopedToCwd: true,
  // 这一家没有逐操作审批（SPEC §2 约束 5：只有 Claude Code 有）——
  // 接口要能这样如实说"我没有"，而不是假装有
  perOperationApproval: false,
  interrupt: false,
  sandbox: 'none',
  // 同理，"没法放行 cwd 之外的目录"也要能如实说出来——静默忽略的话，
  // 上层会以为任务目录已经放行，而 Worker 那边是一串读不懂的权限错误
  additionalDirectories: 'none',
  rateLimitSignal: 'exit-code',
  mcpInjection: 'none',
  subagentAttribution: false,
};

class OneshotSession implements AgentSession {
  readonly agentId: string;
  readonly vendor: VendorId;
  private child: ReturnType<typeof spawnCli> | null = null;
  private sessionIdValue: string;
  /** 已经跑完过至少一个回合？决定下次是 --resume 还是以此 id 开新会话。 */
  private established: boolean;
  private stopped = false;
  private resolveExit!: (exit: SessionExit) => void;
  readonly exited: Promise<SessionExit>;

  constructor(
    private readonly spec: AgentSpawnSpec,
    private readonly sink: NormalizedEventSink,
    private readonly env: NodeJS.ProcessEnv,
  ) {
    this.agentId = spec.agentId;
    this.vendor = 'codex';
    this.sessionIdValue = spec.session.sessionId ?? 'oneshot-session';
    this.established = spec.session.mode === 'resume';
    this.exited = new Promise((resolve) => {
      this.resolveExit = resolve;
    });
  }

  /** 回合间隙没有进程 —— 这是 oneshot 的正常形态，上层不得假设 pid 一直有值。 */
  get pid(): number | null {
    return this.child?.pid ?? null;
  }

  get sessionId(): string {
    return this.sessionIdValue;
  }

  async send(message: { text: string }): Promise<void> {
    if (this.stopped) throw new Error('会话已停止');

    const args = [
      FAKE_CLI,
      '--print',
      '--input-format',
      'stream-json',
      '--output-format',
      'stream-json',
      // SPEC §2 约束 4：续接必须带上会话 id，并且下面 cwd 用的是 spec.cwd
      this.established ? '--resume' : '--session-id',
      this.sessionIdValue,
    ];

    const child = spawnCli({
      command: process.execPath,
      args,
      cwd: this.spec.cwd,
      env: this.env,
      installHint: '（测试参考实现）',
    });
    this.child = child;

    const split = createLineSplitter();
    child.stdout!.setEncoding('utf8');
    child.stdout!.on('data', (chunk: string) => {
      for (const line of split(chunk)) {
        for (const event of normalizeClaudeCodeLine(line)) {
          if (event.kind === 'session') this.sessionIdValue = event.sessionId;
          this.sink(event);
        }
      }
    });

    child.stdin!.write(
      JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'text', text: message.text }] } }) +
        '\n',
    );
    child.stdin!.end();

    const code = await new Promise<number | null>((resolve) => child.on('close', resolve));
    this.child = null;

    if (this.stopped) return;

    if (code === 0) {
      // **正常的回合结束**。绝不能兑现 exited —— 那会被监督者当成崩溃去重试。
      this.established = true;
      return;
    }
    // 只有异常退出才算会话挂了，交给监督者按崩溃处理
    this.resolveExit({ code, signal: null, intentional: false, stderrTail: '' });
  }

  async stop(): Promise<SessionExit> {
    this.stopped = true;
    this.child?.kill();
    this.resolveExit({ code: 0, signal: null, intentional: true, stderrTail: '' });
    return this.exited;
  }
}

function createOneshotAdapter(env: NodeJS.ProcessEnv): CliAdapter {
  return {
    vendor: 'codex',
    capabilities: ONESHOT_CAPABILITIES,
    probe: async () => ({ available: true, version: '0.0.0-oneshot', reason: null }),
    start: async (spec, sink) => new OneshotSession(spec, sink, env),
  };
}

// ---------------------------------------------------------------------------

beforeEach(async () => {
  testDb = await createTestDb();
  eventLog = new EventLog(testDb.db);
  workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent-oneshot-cwd-'));
  scratchDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent-oneshot-scratch-'));
  recordFile = path.join(scratchDir, 'invocations.jsonl');
  stateFile = path.join(scratchDir, 'state.json');

  const adapter = createOneshotAdapter({
    ...process.env,
    COAGENT_FAKE_BEHAVIOR: JSON.stringify({ recordFile, stateFile }),
  });
  // 一个只认这一家的注册表：证明监督者只经 registry 取适配器，别的什么都不知道
  const registry: AdapterRegistry = {
    get: () => adapter,
    vendors: () => ['codex'],
  };

  supervisor = new AgentSupervisor({
    pools: new FakeVendorPoolGate(),
    db: testDb.db,
    eventLog,
    registry,
    settings: { maxResumeRetries: 2, resumeBackoffMs: 20 },
  });
});

afterEach(async () => {
  await supervisor?.stopAll().catch(() => undefined);
  await testDb?.close();
  removeTempDir(workDir);
  removeTempDir(scratchDir);
});

function readRecords(): Array<Record<string, any>> {
  if (!fs.existsSync(recordFile)) return [];
  return fs
    .readFileSync(recordFile, 'utf8')
    .split('\n')
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line));
}

async function waitForEvents(
  predicate: (events: KernelEvent[]) => boolean,
  label: string,
  timeoutMs = 15_000,
): Promise<KernelEvent[]> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const events = await eventLog.query({ limit: 1000 });
    if (predicate(events)) return events;
    if (Date.now() > deadline) {
      assert.fail(`等待「${label}」超时；事件日志现有：\n${events.map((e) => e.type).join('\n')}`);
    }
    await new Promise((r) => setTimeout(r, 50));
  }
}

describe('oneshot 退化路径：对上层完全透明（SPEC §6）', () => {
  it('每回合起一个新进程，上层代码不变；除首轮外一律 --resume 且回原 cwd', async () => {
    const agent = await supervisor.create({ name: 'oneshot-1', vendor: 'codex', cwd: workDir });

    await supervisor.send(agent.id, { text: '第一条' });
    await waitForEvents(
      (e) => e.filter((x) => x.type === AGENT_EVENT_TYPES.turnEnded).length === 1,
      '第一回合结束',
    );

    await supervisor.send(agent.id, { text: '第二条' });
    await waitForEvents(
      (e) => e.filter((x) => x.type === AGENT_EVENT_TYPES.turnEnded).length === 2,
      '第二回合结束',
    );

    const records = readRecords();
    assert.equal(records.length, 2, 'oneshot 形态下每个回合各起一次 CLI');
    assert.equal(records[0]!.resumed, false, '首轮以指定 id 开新会话');
    assert.equal(records[1]!.resumed, true, '第二轮必须 --resume 续接');
    assert.equal(records[0]!.sessionId, records[1]!.sessionId, '两轮必须是同一个会话');
    for (const record of records) {
      assert.equal(
        fs.realpathSync(record.cwd),
        fs.realpathSync(workDir),
        'SPEC §2 约束 4：每一轮都必须在原 cwd 里跑',
      );
    }
  });

  it('回合内进程的正常退出不被误判为崩溃：不重试、不标异常', async () => {
    // 这是 oneshot 实现最容易踩的坑：把每次正常收尾都兑现 exited，
    // 监督者就会把每个回合都当成一次崩溃，几轮下来重试上限被烧穿。
    const agent = await supervisor.create({ name: 'oneshot-2', vendor: 'codex', cwd: workDir });

    for (const text of ['一', '二', '三']) {
      await supervisor.send(agent.id, { text });
    }
    await waitForEvents(
      (e) => e.filter((x) => x.type === AGENT_EVENT_TYPES.turnEnded).length === 3,
      '三个回合结束',
    );
    await new Promise((r) => setTimeout(r, 300));

    const events = await eventLog.query({ limit: 1000 });
    const types = events.map((e) => e.type);
    assert.ok(!types.includes(AGENT_EVENT_TYPES.processResumed), '正常回合收尾不该触发 resume 重试');
    assert.ok(!types.includes(AGENT_EVENT_TYPES.processFailed), '不该被判定为重试耗尽');
    assert.ok(!types.includes(NOTIFICATION_EVENT_TYPES.agentFailed), '不该产生需人工处理的通知');

    const after = await supervisor.get(agent.id);
    assert.equal(after.state, 'active');
    assert.equal(after.resumeAttempts, 0, '重试计数必须保持为 0');
  });

  it('事件与 Claude 那家同构：同样的类型、同样带 agentId 投影维度', async () => {
    const agent = await supervisor.create({ name: 'oneshot-3', vendor: 'codex', cwd: workDir });
    await supervisor.send(agent.id, { text: '干活' });
    const events = await waitForEvents(
      (e) => e.some((x) => x.type === AGENT_EVENT_TYPES.turnEnded),
      'turn.ended',
    );

    const mine = events.filter((e) => e.agentId === agent.id);
    const types = mine.map((e) => e.type);
    for (const expected of [
      AGENT_EVENT_TYPES.messageUser,
      AGENT_EVENT_TYPES.sessionStarted,
      AGENT_EVENT_TYPES.messageText,
      AGENT_EVENT_TYPES.turnEnded,
    ]) {
      assert.ok(types.includes(expected), `缺少事件类型 ${expected}；实得 ${types.join(',')}`);
    }
    const quota = mine.find((e) => e.type === AGENT_EVENT_TYPES.turnEnded)!;
    assert.equal(quota.agentId, agent.id);
  });

  it('回合间隙 pid 为 null，但消息照常投递得进去', async () => {
    const agent = await supervisor.create({ name: 'oneshot-4', vendor: 'codex', cwd: workDir });
    await supervisor.send(agent.id, { text: '一' });
    await waitForEvents((e) => e.some((x) => x.type === AGENT_EVENT_TYPES.turnEnded), '回合结束');

    assert.equal(supervisor.processIdOf(agent.id), null, 'oneshot 在回合间隙没有进程');

    await supervisor.send(agent.id, { text: '二' });
    await waitForEvents(
      (e) => e.some((x) => x.type === AGENT_EVENT_TYPES.messageText && String(x.payload.text).includes('二')),
      '第二条的回复',
    );
  });

  it('监督者只按 capabilities 分支：不支持打断的厂商收到 --interrupt 会明确报错', async () => {
    // 接口要能表达"这家没有某能力"，且上层照着它分支——
    // 静默降级成排队会让用户以为打断了、其实没有。
    const agent = await supervisor.create({ name: 'oneshot-5', vendor: 'codex', cwd: workDir });
    await assert.rejects(
      () => supervisor.send(agent.id, { text: '停', interrupt: true }),
      (error: any) => error.code === 'invalid_request' && /不支持.*打断/.test(error.message),
    );
  });
});
