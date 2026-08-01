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
import { createAdapterRegistry } from '../../src/kernel/adapters/registry.js';
import type { WindowsSandboxPolicy } from '../../src/kernel/adapters/codex/adapter.js';
import type { KernelEvent } from '../../src/kernel/events/types.js';
import { FakeVendorPoolGate } from '../helpers/quota-gate.js';

/**
 * **Codex 跑在真的监督者上**：退化路径（按需 spawn + resume）对上层是不是真的透明。
 *
 * 02 号票的契约测试（oneshot-adapter-contract.test.ts）用的是一个为测试写的
 * 参考适配器；这里换成**真的 Codex 适配器**跑同一套性质。两者证明的东西不同：
 * 那边证明"接口支持一次性形态"，这边证明"Codex 这家真的落得进去"。
 *
 * 末端仍是假 CLI（本机 codex 是登录着的，反复跑会烧用户的 ChatGPT 额度，
 * 而崩溃重试这类用例必须跑很多次）。真二进制的验证见 codex-real.test.ts。
 */

const ROOT = path.resolve(fileURLToPath(import.meta.url), '../../..');
const FAKE_CLI = path.join(ROOT, 'test', 'helpers', 'fake-codex-cli.mjs');

let testDb: TestDb;
let eventLog: EventLog;
let supervisor: AgentSupervisor;
let workDir: string;
let scratchDir: string;
let recordFile: string;
let stateFile: string;

/**
 * @param options.windowsSandbox 默认显式给 `bypass`。本文件绝大多数用例验的是
 *   一次性形态对上层是否透明，与沙箱无关——显式写死是为了默认值再漂移时
 *   这些用例不换含义（它们跑的就是 bypass 这条路径）。07 号票已把适配器的
 *   默认档改回 bypass（worktree 弱隔离落地），这里的显式保留是故意的。
 *   闸门自身的用例显式传 `'refuse-create'`。
 */
function buildSupervisor(
  behavior: Record<string, unknown> = {},
  options: { windowsSandbox?: WindowsSandboxPolicy } = {},
): AgentSupervisor {
  const registry = createAdapterRegistry({
    scratchDir,
    codex: {
      command: process.execPath,
      commandArgs: [FAKE_CLI],
      windowsSandbox: options.windowsSandbox ?? 'bypass',
      env: {
        ...process.env,
        COAGENT_FAKE_CODEX_BEHAVIOR: JSON.stringify({ recordFile, stateFile, ...behavior }),
      },
    },
  });
  return new AgentSupervisor({
    pools: new FakeVendorPoolGate(),
    db: testDb.db,
    eventLog,
    registry,
    settings: { maxResumeRetries: 2, resumeBackoffMs: 20 },
  });
}

beforeEach(async () => {
  testDb = await createTestDb();
  eventLog = new EventLog(testDb.db);
  workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent-codexsup-cwd-'));
  scratchDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent-codexsup-scratch-'));
  recordFile = path.join(scratchDir, 'invocations.jsonl');
  stateFile = path.join(scratchDir, 'state.json');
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
  timeoutMs = 20_000,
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

describe('Codex 落进内核：事件与 Claude 同构，退化路径对上层透明', () => {
  it('事件类型与 Claude 那家一模一样，且带 vendor=codex 供分池用（SPEC §6）', async () => {
    supervisor = buildSupervisor({ emitCommand: true, emitReasoning: true });
    const agent = await supervisor.create({ name: 'cx1', vendor: 'codex', cwd: workDir });

    await supervisor.send(agent.id, { text: '干活' });
    const events = await waitForEvents(
      (e) => e.some((x) => x.type === AGENT_EVENT_TYPES.turnEnded),
      'turn.ended',
    );

    const mine = events.filter((e) => e.agentId === agent.id);
    const types = mine.map((e) => e.type);
    for (const expected of [
      AGENT_EVENT_TYPES.created,
      AGENT_EVENT_TYPES.processStarted,
      AGENT_EVENT_TYPES.messageUser,
      AGENT_EVENT_TYPES.sessionStarted,
      AGENT_EVENT_TYPES.messageThinking,
      AGENT_EVENT_TYPES.toolInvoked,
      AGENT_EVENT_TYPES.toolResult,
      AGENT_EVENT_TYPES.messageText,
      AGENT_EVENT_TYPES.turnEnded,
    ]) {
      assert.ok(types.includes(expected), `缺少事件类型 ${expected}；实得 ${types.join(',')}`);
    }

    const sessionEvent = mine.find((e) => e.type === AGENT_EVENT_TYPES.sessionStarted)!;
    assert.equal(sessionEvent.payload.vendor, 'codex', '11 号票按厂商分池冻结全靠它');
  });

  /**
   * 21 号票顺带修·甲在监督者这一层的验收：拒绝必须发生在**建记录之前**。
   *
   * 监督者 `create()` 的注释写明"把'这家用不了'的判断全部挡在建记录之前"，理由是
   * 先建记录再失败会留下一条"看着是休眠、实际永远起不来"的 Agent。这里多验一条
   * 后果：那条残留记录会占着名字，用户改完配置重试时撞重名——"我照做了它还是不行"
   * 是最消耗信任的一类失败。所以断言不止于"报错了"，还要求库里干净。
   */
  it(
    '默认档下 Windows 上建 Codex Agent 被拒，且不留下任何 Agent 记录',
    { skip: process.platform !== 'win32' && '闸门只在 Windows 上生效（平台两分支的用例在 codex-adapter.test.ts）' },
    async () => {
      supervisor = buildSupervisor({}, { windowsSandbox: 'refuse-create' });

      await assert.rejects(
        () => supervisor.create({ name: 'cx-refused', vendor: 'codex', cwd: workDir }),
        (error: any) => {
          assert.equal(error.code, 'precondition_failed');
          assert.match(String(error.message), /windowsSandbox/, '要指名改哪个配置项');
          assert.match(String(error.message), /claude-code/, '要给出换一家这条出路');
          return true;
        },
      );

      const listed = await supervisor.list({});
      assert.deepEqual(
        listed.map((a) => a.name),
        [],
        '拒绝创建就该一条记录都不留，否则用户改完配置重试会撞重名',
      );
      const events = await eventLog.query({ limit: 100 });
      assert.deepEqual(
        events.filter((e) => e.type === AGENT_EVENT_TYPES.created),
        [],
        '没建成的 Agent 不该有 created 事件',
      );
      assert.deepEqual(readRecords(), [], '被拒绝时不该起过任何 Codex 进程');
    },
  );

  /**
   * `autoStart: false` 是**唯一绕过 probe 的路径**——`create()` 只在 autoStart 不为 false
   * 时探测。所以这条 Agent 记录建得起来，闸门要等第一条消息把它唤醒时才生效。
   *
   * 锁的是"那一刻它必须报错，而不是静默退化"。少了 buildPermissionArgs 里那道兜底，
   * 这条路会一路跑到"沙箱参数照传"上：Codex 起得来、每条命令以 UAC helper 报错失败，
   * 而没有任何地方说过一句话——本项目明令禁止的"设了没生效且不报错"。
   */
  it(
    'autoStart=false 绕过了 probe，但被消息唤醒时闸门照样拦住，不静默退化',
    { skip: process.platform !== 'win32' && '闸门只在 Windows 上生效' },
    async () => {
      supervisor = buildSupervisor({}, { windowsSandbox: 'refuse-create' });

      // probe 被跳过，所以这一步是成功的——记录确实建得起来
      const agent = await supervisor.create({
        name: 'cx-nostart',
        vendor: 'codex',
        cwd: workDir,
        autoStart: false,
      });
      assert.equal(agent.state, 'sleeping', '没自动起就该是休眠态（消息可唤醒）');

      await assert.rejects(
        () => supervisor.send(agent.id, { text: '干活' }),
        (error: any) => {
          assert.equal(error.code, 'precondition_failed');
          assert.match(String(error.message), /windowsSandbox/);
          return true;
        },
      );
      assert.deepEqual(readRecords(), [], '拦住了就不该起过任何 Codex 进程');
    },
  );

  it('Windows 上的沙箱降级真的进了事件日志（SPEC §2 约束 1：降级不许静默）', { skip: process.platform !== 'win32' }, async () => {
    supervisor = buildSupervisor();
    const agent = await supervisor.create({ name: 'cx-sandbox', vendor: 'codex', cwd: workDir });

    await supervisor.send(agent.id, { text: '干活' });
    const events = await waitForEvents(
      (e) => e.some((x) => x.type === AGENT_EVENT_TYPES.error && x.payload.detail === 'sandbox_unavailable_on_platform'),
      '沙箱降级的错误事件',
    );
    const degraded = events.find((e) => e.payload.detail === 'sandbox_unavailable_on_platform')!;
    assert.equal(degraded.agentId, agent.id);
    assert.equal(degraded.payload.vendor, 'codex');
    assert.match(String(degraded.payload.message), /worktree|隔离/);
  });

  it('会话 id 由 CLI 报出来后落库，休眠再唤醒时用它 resume（SPEC §2 约束 4、§6）', async () => {
    supervisor = buildSupervisor();
    const agent = await supervisor.create({ name: 'cx2', vendor: 'codex', cwd: workDir });

    await supervisor.send(agent.id, { text: '一' });
    await waitForEvents((e) => e.some((x) => x.type === AGENT_EVENT_TYPES.turnEnded), '第一回合');

    const afterFirst = await supervisor.get(agent.id);
    const threadId = readRecords()[0]!.threadId;
    assert.equal(afterFirst.sessionId, threadId, '内核记下的必须是 Codex 自己生成的 thread id');
    assert.equal(afterFirst.sessionEstablished, true);

    // 休眠 → 唤醒 → 再来一条：必须续原会话、回原 cwd
    await supervisor.sleep(agent.id);
    await supervisor.send(agent.id, { text: '二' });
    await waitForEvents(
      (e) => e.filter((x) => x.type === AGENT_EVENT_TYPES.turnEnded).length === 2,
      '唤醒后的回合',
    );

    const records = readRecords();
    assert.equal(records.length, 2);
    assert.equal(records[1]!.resumed, true, '唤醒之后必须 resume 而不是开新会话');
    assert.equal(records[1]!.threadId, threadId);
    assert.equal(fs.realpathSync(records[1]!.cwd), fs.realpathSync(workDir));
    // 唤醒会新建一个会话对象、回合计数从零开始，但 CLI 侧的会话是续上的——
    // 协议层已经在上下文里，按进程计数判会在每次唤醒时重发几千 token
    assert.match(records[0]!.prompt, /CoAgenthub 平台协议/, '首轮必须带协议层');
    assert.ok(!/CoAgenthub 平台协议/.test(records[1]!.prompt), '唤醒续接不该重发协议层');
  });

  it('正常的一次性回合收尾不被误判成崩溃：不重试、不标异常（最要命的那条）', async () => {
    supervisor = buildSupervisor();
    const agent = await supervisor.create({ name: 'cx3', vendor: 'codex', cwd: workDir });

    // 连发三条。第一条当场起进程；后两条落在回合中，按 SPEC §6 排队，
    // 回合结束后合成**一个**消息包注入 —— 所以这里等的是 2 个回合而不是 3 个。
    for (const text of ['一', '二', '三']) await supervisor.send(agent.id, { text });
    await waitForEvents(
      (e) => e.filter((x) => x.type === AGENT_EVENT_TYPES.turnEnded).length === 2,
      '两个回合结束（第二个回合带着排队的那两条）',
    );
    await new Promise((r) => setTimeout(r, 300));

    const records = readRecords();
    assert.equal(records.length, 2, '排队合并之后只该起两次进程，而不是一条消息一个进程');
    assert.match(records[1]!.prompt, /历史区/, '第二个回合必须是「历史区 + 当前消息」的消息包');
    assert.match(records[1]!.prompt, /二/);
    assert.match(records[1]!.prompt, /三/);

    const types = (await eventLog.query({ limit: 1000 })).map((e) => e.type);
    assert.ok(!types.includes(AGENT_EVENT_TYPES.processResumed), '正常回合收尾不该触发 resume 重试');
    assert.ok(!types.includes(AGENT_EVENT_TYPES.processFailed));
    assert.ok(!types.includes(NOTIFICATION_EVENT_TYPES.agentFailed));

    const after = await supervisor.get(agent.id);
    assert.equal(after.state, 'active');
    assert.equal(after.resumeAttempts, 0, '重试计数必须保持为 0');
  });

  it('回合中途进程真的没了才走 resume 重试，且重试用的是 Codex 的 thread id', async () => {
    supervisor = buildSupervisor({ crashOnTurn: 1 });
    const agent = await supervisor.create({ name: 'cx4', vendor: 'codex', cwd: workDir });

    await supervisor.send(agent.id, { text: '会崩的一条' });
    const events = await waitForEvents(
      (e) => e.some((x) => x.type === AGENT_EVENT_TYPES.processResumed),
      'resume 重试',
    );

    const exited = events.find((e) => e.type === AGENT_EVENT_TYPES.processExited)!;
    assert.equal(exited.payload.intentional, false);
    assert.equal(exited.payload.code, 9);

    const resumed = events.find((e) => e.type === AGENT_EVENT_TYPES.processResumed)!;
    assert.equal(resumed.payload.resumedSession, true, '崩之前已经拿到 thread id，应当能续上');
    assert.equal(resumed.payload.sessionId, readRecords()[0]!.threadId);
  });

  /**
   * 重试上限在一次性形态下的**计数节奏与常驻形态不同**，这一条值得单独钉住。
   *
   * 常驻形态里进程会自己崩、监督者自动拉起、再崩，几秒内就烧完上限。一次性形态
   * 只在处理消息时才有进程，所以"崩掉"这件事**只可能由一条消息触发**：崩一次 =
   * 计一次重试，然后会话安静地待着，直到下一条消息再崩一次。
   *
   * 这不是缺陷，是形态差异，但它有一个真实后果：**回合中途崩掉时，那条正在处理的
   * 消息就丢了**（Claude 常驻形态同样如此——消息已经写进 stdin 被消费掉了）。
   * 监督者只负责把会话续回来，不负责补投消息。SPEC §6 没写这一条，见交付简报。
   */
  it('反复崩溃到上限后标异常并通知人（SPEC §6；注意一次性形态按"崩掉的回合"计数）', async () => {
    supervisor = buildSupervisor({ alwaysCrash: true });
    const agent = await supervisor.create({ name: 'cx5', vendor: 'codex', cwd: workDir });

    for (let i = 0; i < 5; i++) {
      if ((await supervisor.get(agent.id)).state === 'error') break;
      // 进异常态之后 send 会被拒（这正是期望行为），所以吞掉它
      await supervisor.send(agent.id, { text: `第 ${i + 1} 条，每次都崩` }).catch(() => undefined);
      await waitForEvents(
        (e) => e.filter((x) => x.type === AGENT_EVENT_TYPES.processExited).length >= i + 1,
        `第 ${i + 1} 次崩溃`,
      );
      // 等这次崩溃的重试处置跑完（退避 + 重新拉会话）
      await new Promise((r) => setTimeout(r, 200));
    }

    await waitForEvents(
      (e) => e.some((x) => x.type === NOTIFICATION_EVENT_TYPES.agentFailed),
      '重试耗尽的通知',
    );
    const after = await supervisor.get(agent.id);
    assert.equal(after.state, 'error');
  });

  it('监督者只按 capabilities 分支：Codex 收到 --interrupt 会明确报错', async () => {
    supervisor = buildSupervisor();
    const agent = await supervisor.create({ name: 'cx6', vendor: 'codex', cwd: workDir });
    await assert.rejects(
      () => supervisor.send(agent.id, { text: '停', interrupt: true }),
      (error: any) => error.code === 'invalid_request' && /不支持.*打断/.test(error.message),
    );
  });

  it('回合间隙没有进程，但消息照常投递得进去', async () => {
    supervisor = buildSupervisor();
    const agent = await supervisor.create({ name: 'cx7', vendor: 'codex', cwd: workDir });

    await supervisor.send(agent.id, { text: '一' });
    await waitForEvents((e) => e.some((x) => x.type === AGENT_EVENT_TYPES.turnEnded), '回合结束');
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(supervisor.processIdOf(agent.id), null, '一次性形态在回合间隙没有进程');

    await supervisor.send(agent.id, { text: '二' });
    await waitForEvents(
      (e) => e.some((x) => x.type === AGENT_EVENT_TYPES.messageText && String(x.payload.text).includes('二')),
      '第二条的回复',
    );
  });

  it('CLI 起不来时建 Agent 当场失败，不会留下一条永远唤不醒的记录', async () => {
    const registry = createAdapterRegistry({
      scratchDir,
      codex: { command: 'codex-not-installed-xyz' },
    });
    supervisor = new AgentSupervisor({
    pools: new FakeVendorPoolGate(),
      db: testDb.db,
      eventLog,
      registry,
      settings: { maxResumeRetries: 1, resumeBackoffMs: 10 },
    });
    await assert.rejects(
      () => supervisor.create({ name: 'cx8', vendor: 'codex', cwd: workDir }),
      (error: any) => error.code === 'precondition_failed' && /Codex/.test(error.message),
    );
  });
});

describe('混编团队：同一个监督者同时带 Claude 与 Codex', () => {
  it('两家 Agent 的事件进同一条事件日志、同构、按 vendor 可分辨', async () => {
    const FAKE_CLAUDE = path.join(ROOT, 'test', 'helpers', 'fake-claude-cli.mjs');
    const registry = createAdapterRegistry({
      scratchDir,
      claudeCode: {
        command: process.execPath,
        commandArgs: [FAKE_CLAUDE],
        env: { ...process.env, COAGENT_FAKE_BEHAVIOR: '{}' },
      },
      codex: {
        command: process.execPath,
        commandArgs: [FAKE_CLI],
        // 显式放权，理由同 buildSupervisor：这条验的是混编，不是那道沙箱闸门
        windowsSandbox: 'bypass',
        env: {
          ...process.env,
          COAGENT_FAKE_CODEX_BEHAVIOR: JSON.stringify({ recordFile, stateFile }),
        },
      },
    });
    supervisor = new AgentSupervisor({
    pools: new FakeVendorPoolGate(),
      db: testDb.db,
      eventLog,
      registry,
      settings: { maxResumeRetries: 1, resumeBackoffMs: 10 },
    });

    const leader = await supervisor.create({ name: 'leader', vendor: 'claude-code', cwd: workDir, role: 'leader' });
    const worker = await supervisor.create({ name: 'worker', vendor: 'codex', cwd: workDir, role: 'worker' });

    await supervisor.send(leader.id, { text: '你拆一下任务' });
    await supervisor.send(worker.id, { text: '你去干第一块' });

    const events = await waitForEvents(
      (e) => e.filter((x) => x.type === AGENT_EVENT_TYPES.turnEnded).length === 2,
      '两家各跑完一个回合',
    );

    const byAgent = (id: string): string[] =>
      events.filter((e) => e.agentId === id).map((e) => e.type);
    for (const id of [leader.id, worker.id]) {
      for (const expected of [
        AGENT_EVENT_TYPES.sessionStarted,
        AGENT_EVENT_TYPES.messageText,
        AGENT_EVENT_TYPES.turnEnded,
      ]) {
        assert.ok(byAgent(id).includes(expected), `${id} 缺 ${expected}；实得 ${byAgent(id).join(',')}`);
      }
    }

    const vendors = events
      .filter((e) => e.type === AGENT_EVENT_TYPES.sessionStarted)
      .map((e) => e.payload.vendor)
      .sort();
    assert.deepEqual(vendors, ['claude-code', 'codex']);

    // 常驻 vs 一次性：Claude 那家回合之后进程还在，Codex 那家没了
    await new Promise((r) => setTimeout(r, 200));
    assert.ok(supervisor.processIdOf(leader.id) !== null, 'Claude 是常驻形态');
    assert.equal(supervisor.processIdOf(worker.id), null, 'Codex 是一次性形态');
  });
});

describe('Agent 监督者：急停', () => {
  it('按首次出现顺序去重并停止 Claude/Codex，会话落为 sleeping 且之后仍可被消息唤醒', async () => {
    const fakeClaude = path.join(ROOT, 'test', 'helpers', 'fake-claude-cli.mjs');
    const registry = createAdapterRegistry({
      scratchDir,
      claudeCode: {
        command: process.execPath,
        commandArgs: [fakeClaude],
        env: { ...process.env, COAGENT_FAKE_BEHAVIOR: '{}' },
      },
      codex: {
        command: process.execPath,
        commandArgs: [FAKE_CLI],
        windowsSandbox: 'bypass',
        env: {
          ...process.env,
          COAGENT_FAKE_CODEX_BEHAVIOR: JSON.stringify({ recordFile, stateFile }),
        },
      },
    });
    supervisor = new AgentSupervisor({
    pools: new FakeVendorPoolGate(),
      db: testDb.db,
      eventLog,
      registry,
      settings: { maxResumeRetries: 1, resumeBackoffMs: 10 },
    });

    const claude = await supervisor.create({ name: 'emergency-claude', vendor: 'claude-code', cwd: workDir });
    const codex = await supervisor.create({ name: 'emergency-codex', vendor: 'codex', cwd: workDir });
    await supervisor.send(codex.id, { text: '先建立 Codex 会话' });
    await waitForEvents(
      (events) => events.some((event) => event.type === AGENT_EVENT_TYPES.turnEnded && event.agentId === codex.id),
      'Codex 首轮结束',
    );
    const claudePid = supervisor.processIdOf(claude.id);
    assert.ok(claudePid !== null, 'Claude 常驻进程应在急停前运行');

    const stopped = await supervisor.emergencyStopMany(
      [claude.id, codex.id, claude.id],
      { actor: 'human:cli', reason: '用户按下急停' },
    );

    assert.deepEqual(stopped.map((agent) => agent.id), [claude.id, codex.id]);
    assert.deepEqual(stopped.map((agent) => agent.state), ['sleeping', 'sleeping']);
    assert.equal(supervisor.processIdOf(claude.id), null);
    assert.equal(supervisor.processIdOf(codex.id), null);
    assert.throws(() => process.kill(claudePid, 0), '急停返回前 Claude 子进程应已退出');

    const stoppedAgain = await supervisor.emergencyStopMany(
      [codex.id, claude.id, codex.id],
      { actor: 'human:cli', reason: '重复急停' },
    );
    assert.deepEqual(stoppedAgain.map((agent) => [agent.id, agent.state]), [
      [codex.id, 'sleeping'],
      [claude.id, 'sleeping'],
    ]);

    await supervisor.send(claude.id, { text: '恢复 Claude' });
    await supervisor.send(codex.id, { text: '恢复 Codex' });
    assert.equal((await supervisor.get(claude.id)).state, 'active');
    assert.equal((await supervisor.get(codex.id)).state, 'active');
  });

  it('Agent 调用者即使传空目标也先被拒绝，且不能停止任何运行中的会话', async () => {
    const fakeClaude = path.join(ROOT, 'test', 'helpers', 'fake-claude-cli.mjs');
    const registry = createAdapterRegistry({
      scratchDir,
      claudeCode: {
        command: process.execPath,
        commandArgs: [fakeClaude],
        env: { ...process.env, COAGENT_FAKE_BEHAVIOR: '{}' },
      },
    });
    supervisor = new AgentSupervisor({
    pools: new FakeVendorPoolGate(),
      db: testDb.db,
      eventLog,
      registry,
      settings: { maxResumeRetries: 1, resumeBackoffMs: 10 },
    });
    const agent = await supervisor.create({ name: 'protected-agent', vendor: 'claude-code', cwd: workDir });
    const pid = supervisor.processIdOf(agent.id);
    assert.ok(pid !== null);

    for (const targets of [[], [agent.id]]) {
      await assert.rejects(
        () => supervisor.emergencyStopMany(targets, { actor: 'agent:agt_attacker', reason: '越权急停' }),
        (error: any) => error.code === 'invalid_request' && /只有人和内核/.test(String(error.message)),
      );
    }

    assert.equal((await supervisor.get(agent.id)).state, 'active');
    assert.equal(supervisor.processIdOf(agent.id), pid);
    assert.doesNotThrow(() => process.kill(pid, 0), '拒绝急停后原进程必须继续存活');
  });
});
