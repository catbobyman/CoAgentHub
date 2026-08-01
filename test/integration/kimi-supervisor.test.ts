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
import type { KimiNoSandboxPolicy } from '../../src/kernel/adapters/kimi/adapter.js';
import type { KernelEvent } from '../../src/kernel/events/types.js';
import { FakeVendorPoolGate } from '../helpers/quota-gate.js';

/**
 * **Kimi 跑在真的监督者上**：退化路径（按需 spawn + resume）对上层是不是真的透明。
 *
 * 02 号票的契约测试（oneshot-adapter-contract.test.ts）用的是一个为测试写的
 * 参考适配器；codex-supervisor.test.ts 证明过 Codex 这家真的落得进去；
 * 这里换**真的 Kimi 适配器**跑同一套性质，外加两条 Kimi 独有的：
 * 崩溃后 session id 经 session_index 偏移法找回、无沙箱闸门在全平台生效
 * （Codex 那道只在 Windows 上，Kimi 没有任何平台的沙箱）。
 *
 * 末端仍是假 CLI（本机 kimi 是 OAuth 登录着的，反复跑会烧用户的额度，
 * 而崩溃重试这类用例必须跑很多次）。真二进制的验证见 kimi-real.test.ts。
 */

const ROOT = path.resolve(fileURLToPath(import.meta.url), '../../..');
const FAKE_CLI = path.join(ROOT, 'test', 'helpers', 'fake-kimi-cli.mjs');

let testDb: TestDb;
let eventLog: EventLog;
let supervisor: AgentSupervisor;
let workDir: string;
let scratchDir: string;
let kimiHome: string;
let recordFile: string;
let stateFile: string;

/**
 * @param options.noSandbox 默认显式给 `accept-risk`。这一项的默认档是"拒绝创建
 *   Kimi Agent"，而本文件绝大多数用例验的是一次性形态对上层是否透明，与沙箱无关
 *   ——不显式放权它们会被那道闸门整片挡下。闸门自身的用例显式传 `'refuse-create'`。
 */
function buildSupervisor(
  behavior: Record<string, unknown> = {},
  options: { noSandbox?: KimiNoSandboxPolicy } = {},
): AgentSupervisor {
  const registry = createAdapterRegistry({
    scratchDir,
    kimi: {
      command: process.execPath,
      commandArgs: [FAKE_CLI],
      noSandbox: options.noSandbox ?? 'accept-risk',
      kimiHome,
      env: {
        ...process.env,
        COAGENT_FAKE_KIMI_BEHAVIOR: JSON.stringify({ recordFile, stateFile, kimiHome, ...behavior }),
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
  workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent-kimisup-cwd-'));
  scratchDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent-kimisup-scratch-'));
  kimiHome = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent-kimisup-home-'));
  recordFile = path.join(scratchDir, 'invocations.jsonl');
  stateFile = path.join(scratchDir, 'state.json');
});

afterEach(async () => {
  await supervisor?.stopAll().catch(() => undefined);
  await testDb?.close();
  removeTempDir(workDir);
  removeTempDir(scratchDir);
  removeTempDir(kimiHome);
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

describe('Kimi 落进内核：事件与 Claude 同构，退化路径对上层透明', () => {
  it('事件类型与 Claude 那家一模一样，且带 vendor=kimi 供分池用（SPEC §6）', async () => {
    supervisor = buildSupervisor({ emitTool: true });
    const agent = await supervisor.create({ name: 'km1', vendor: 'kimi', cwd: workDir });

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
      AGENT_EVENT_TYPES.toolInvoked,
      AGENT_EVENT_TYPES.toolResult,
      AGENT_EVENT_TYPES.messageText,
      AGENT_EVENT_TYPES.turnEnded,
    ]) {
      assert.ok(types.includes(expected), `缺少事件类型 ${expected}；实得 ${types.join(',')}`);
    }

    const sessionEvent = mine.find((e) => e.type === AGENT_EVENT_TYPES.sessionStarted)!;
    assert.equal(sessionEvent.payload.vendor, 'kimi', '11 号票按厂商分池冻结全靠它');
  });

  /**
   * 无沙箱闸门在监督者这一层的验收：拒绝必须发生在**建记录之前**。
   *
   * 与 Codex 那道的差别：Codex 的闸门只在 Windows 上生效（那里沙箱拿不到），
   * Kimi 这道在**全平台**生效（它压根没有沙箱机制）——所以这条用例不挑平台。
   */
  it('默认档下建 Kimi Agent 被拒，且不留下任何 Agent 记录', async () => {
    supervisor = buildSupervisor({}, { noSandbox: 'refuse-create' });

    await assert.rejects(
      () => supervisor.create({ name: 'km-refused', vendor: 'kimi', cwd: workDir }),
      (error: any) => {
        assert.equal(error.code, 'precondition_failed');
        assert.match(String(error.message), /noSandbox/, '要指名改哪个配置项');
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
    assert.deepEqual(readRecords(), [], '被拒绝时不该起过任何 Kimi 进程');
  });

  it('autoStart=false 绕过了 probe，但被消息唤醒时闸门照样拦住，不静默放行', async () => {
    supervisor = buildSupervisor({}, { noSandbox: 'refuse-create' });

    // probe 被跳过，所以这一步是成功的——记录确实建得起来
    const agent = await supervisor.create({
      name: 'km-nostart',
      vendor: 'kimi',
      cwd: workDir,
      autoStart: false,
    });
    assert.equal(agent.state, 'sleeping', '没自动起就该是休眠态（消息可唤醒）');

    await assert.rejects(
      () => supervisor.send(agent.id, { text: '干活' }),
      (error: any) => {
        assert.equal(error.code, 'precondition_failed');
        assert.match(String(error.message), /noSandbox/);
        return true;
      },
    );
    assert.deepEqual(readRecords(), [], '拦住了就不该起过任何 Kimi 进程');
  });

  it('会话 id 由 CLI 报出来后落库，休眠再唤醒时用它 resume（SPEC §2 约束 4、§6）', async () => {
    supervisor = buildSupervisor();
    const agent = await supervisor.create({ name: 'km2', vendor: 'kimi', cwd: workDir });

    await supervisor.send(agent.id, { text: '一' });
    await waitForEvents((e) => e.some((x) => x.type === AGENT_EVENT_TYPES.turnEnded), '第一回合');

    const afterFirst = await supervisor.get(agent.id);
    const sessionId = readRecords()[0]!.sessionId;
    assert.equal(afterFirst.sessionId, sessionId, '内核记下的必须是 Kimi 自己生成的 session id');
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
    assert.equal(records[1]!.sessionId, sessionId);
    assert.equal(fs.realpathSync(records[1]!.cwd), fs.realpathSync(workDir));
    // 唤醒会新建一个会话对象、回合计数从零开始，但 CLI 侧的会话是续上的——
    // 协议层已经在上下文里，按进程计数判会在每次唤醒时重发几千 token
    assert.match(records[0]!.prompt, /CoAgenthub 平台协议/, '首轮必须带协议层');
    assert.ok(!/CoAgenthub 平台协议/.test(records[1]!.prompt), '唤醒续接不该重发协议层');
  });

  it('正常的一次性回合收尾不被误判成崩溃：不重试、不标异常（最要命的那条）', async () => {
    supervisor = buildSupervisor();
    const agent = await supervisor.create({ name: 'km3', vendor: 'kimi', cwd: workDir });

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

    const types = (await eventLog.query({ limit: 1000 })).map((e) => e.type);
    assert.ok(!types.includes(AGENT_EVENT_TYPES.processResumed), '正常回合收尾不该触发 resume 重试');
    assert.ok(!types.includes(AGENT_EVENT_TYPES.processFailed));
    assert.ok(!types.includes(NOTIFICATION_EVENT_TYPES.agentFailed));

    const after = await supervisor.get(agent.id);
    assert.equal(after.state, 'active');
    assert.equal(after.resumeAttempts, 0, '重试计数必须保持为 0');
  });

  it('回合中途进程没了走 resume 重试，且重试用的是 session_index 偏移法找回的 id', async () => {
    // 这是 Kimi 独有的一条端到端：崩溃时 stdout 没有 resume_hint（SIGTERM 截断的
    // 形状），session id 只能靠 session_index 增量按 workDir 匹配找回（§6.3）。
    // 找不回的话监督者续不上会话，重试会变成开新会话、上下文全丢。
    supervisor = buildSupervisor({ crashOnTurn: 1 });
    const agent = await supervisor.create({ name: 'km4', vendor: 'kimi', cwd: workDir });

    await supervisor.send(agent.id, { text: '会崩的一条' });
    const events = await waitForEvents(
      (e) => e.some((x) => x.type === AGENT_EVENT_TYPES.processResumed),
      'resume 重试',
    );

    const exited = events.find((e) => e.type === AGENT_EVENT_TYPES.processExited)!;
    assert.equal(exited.payload.intentional, false);
    assert.equal(exited.payload.code, 9);

    const fakeSessionId = readRecords()[0]!.sessionId;
    const resumed = events.find((e) => e.type === AGENT_EVENT_TYPES.processResumed)!;
    assert.equal(resumed.payload.resumedSession, true, '偏移法找回了 id，应当能续上而不是开新会话');
    assert.equal(resumed.payload.sessionId, fakeSessionId);

    // 重试只把会话续回来，不起新进程；下一条消息才真的带着找回的 id 走 -r
    await supervisor.send(agent.id, { text: '再试一次' });
    await waitForEvents((e) => e.some((x) => x.type === AGENT_EVENT_TYPES.turnEnded), '重试后的回合');
    const retryRecord = readRecords().find((r) => r.resumed);
    assert.ok(retryRecord, '重试应当真的起了 resume 进程');
    assert.equal(retryRecord.sessionId, fakeSessionId);
  });

  it('监督者只按 capabilities 分支：Kimi 收到 interrupt 会明确报错', async () => {
    supervisor = buildSupervisor();
    const agent = await supervisor.create({ name: 'km6', vendor: 'kimi', cwd: workDir });
    await assert.rejects(
      () => supervisor.send(agent.id, { text: '停', interrupt: true }),
      (error: any) => error.code === 'invalid_request' && /不支持.*打断/.test(error.message),
    );
  });

  it('回合间隙没有进程，但消息照常投递得进去', async () => {
    supervisor = buildSupervisor();
    const agent = await supervisor.create({ name: 'km7', vendor: 'kimi', cwd: workDir });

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
      kimi: { command: 'kimi-not-installed-xyz', noSandbox: 'accept-risk', kimiHome },
    });
    supervisor = new AgentSupervisor({
    pools: new FakeVendorPoolGate(),
      db: testDb.db,
      eventLog,
      registry,
      settings: { maxResumeRetries: 1, resumeBackoffMs: 10 },
    });
    await assert.rejects(
      () => supervisor.create({ name: 'km8', vendor: 'kimi', cwd: workDir }),
      (error: any) => error.code === 'precondition_failed' && /Kimi/.test(error.message),
    );
  });
});
