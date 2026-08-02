import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createTestDb, type TestDb } from '../helpers/db.js';
import { removeTempDir } from '../helpers/tmpdir.js';
import { EventLog } from '../../src/kernel/events/event-log.js';
import type { KernelEvent } from '../../src/kernel/events/types.js';
import { ACTOR_KERNEL } from '../../src/kernel/events/types.js';
import { AgentSupervisor } from '../../src/kernel/agents/supervisor.js';
import { AGENT_EVENT_TYPES, NOTIFICATION_EVENT_TYPES } from '../../src/kernel/agents/events.js';
import { createAdapterRegistry, type AdapterRegistry } from '../../src/kernel/adapters/registry.js';
import type { VendorId } from '../../src/kernel/adapters/types.js';
import { VendorPools } from '../../src/kernel/quota/pool.js';

/**
 * 厂商池回合并发门控（11 号票阶段二；SPEC §2 约束 2、§6）。
 *
 * 钉的是 supervisor 一侧的完整回路：
 *
 *   池满 → 第二家同 vendor 的 idle Agent 消息**排队不起回合**（不是失败）
 *   回合结束 → releaseTurn → 等位者被冲起
 *   冻结 → 位空着也不冲
 *   releaseExpired / forceUnfreeze 解冻 → quota.unfrozen 事件 → 等位者被冲起
 *   双 vendor 互不影响（结构性红利）
 *
 * 池用真 VendorPools（冻结/解冻/快照都是真件），CLI 用假件——
 * 与 quota-freeze.test.ts 同一条额度纪律。
 */

const ROOT = path.resolve(fileURLToPath(import.meta.url), '../../..');
const FAKE_CLAUDE = path.join(ROOT, 'test', 'helpers', 'fake-claude-cli.mjs');
const FAKE_CODEX = path.join(ROOT, 'test', 'helpers', 'fake-codex-cli.mjs');

let testDb: TestDb;
let eventLog: EventLog;
let supervisor: AgentSupervisor;
let pools: VendorPools;
let detach: (() => void) | null = null;
let workDir: string;
let scratchDir: string;
let clock: number;

interface SetupOptions {
  claudeBehavior?: Record<string, unknown>;
  codexBehavior?: Record<string, unknown>;
  maxConcurrent?: Partial<Record<VendorId, number>>;
}

function setup(options: SetupOptions = {}): void {
  const registry: AdapterRegistry = createAdapterRegistry({
    scratchDir,
    claudeCode: {
      command: process.execPath,
      commandArgs: [FAKE_CLAUDE],
      env: {
        ...process.env,
        COAGENT_FAKE_BEHAVIOR: JSON.stringify(options.claudeBehavior ?? {}),
      },
    },
    codex: {
      command: process.execPath,
      commandArgs: [FAKE_CODEX],
      windowsSandbox: 'bypass',
      env: {
        ...process.env,
        COAGENT_FAKE_CODEX_BEHAVIOR: JSON.stringify(options.codexBehavior ?? {}),
      },
    },
  });
  pools = new VendorPools({
    eventLog,
    maxConcurrent: {
      'claude-code': options.maxConcurrent?.['claude-code'] ?? 1,
      codex: options.maxConcurrent?.codex ?? 1,
      kimi: options.maxConcurrent?.kimi ?? 1,
    },
    capabilitiesOf: (vendor) => registry.get(vendor).capabilities,
    now: () => clock,
  });
  detach = pools.attach();
  supervisor = new AgentSupervisor({
    db: testDb.db,
    eventLog,
    registry,
    pools,
    // turnWatchdogMs 只被显式调用的 releaseStuckTurns 消费（本文件不跑监控器），
    // 给个非零值让看门狗路径可测，既有用例行为不受影响。
    settings: { maxResumeRetries: 0, resumeBackoffMs: 20, turnWatchdogMs: 1_000 },
  });
}

beforeEach(async () => {
  testDb = await createTestDb();
  eventLog = new EventLog(testDb.db);
  workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent-gate-cwd-'));
  scratchDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent-gate-scratch-'));
  clock = Date.now();
});

afterEach(async () => {
  detach?.();
  detach = null;
  await supervisor?.stopAll().catch(() => undefined);
  await testDb?.close();
  removeTempDir(workDir);
  removeTempDir(scratchDir);
});

/** 轮询事件日志直到条件满足；失败时把现有事件类型打出来，别只报一句超时。 */
async function waitForEvents(
  predicate: (events: KernelEvent[]) => boolean,
  label: string,
  timeoutMs = 15_000,
): Promise<KernelEvent[]> {
  const deadline = Date.now() + timeoutMs;
  let events: KernelEvent[] = [];
  for (;;) {
    events = await eventLog.query({ limit: 1000 });
    if (predicate(events)) return events;
    if (Date.now() > deadline) {
      assert.fail(`等待「${label}」超时；事件日志现有：\n${events.map((e) => e.type).join('\n')}`);
    }
    await new Promise((r) => setTimeout(r, 50));
  }
}

const delay = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** 发一条 agent.quota.limited 耗尽事件冻结指定厂商池（形状照 agents/events.ts）。 */
async function freezeVendor(vendor: VendorId, resetAtEpochSec: number | null): Promise<void> {
  await eventLog.append({
    type: AGENT_EVENT_TYPES.quotaLimited,
    actor: ACTOR_KERNEL,
    payload: { vendor, exhausted: true, resetAtEpochSec, reason: 'five_hour' },
  });
  await waitForEvents(
    (list) =>
      list.some(
        (e) => e.type === NOTIFICATION_EVENT_TYPES.quotaFrozen && e.payload.vendor === vendor,
      ),
    `notification.quota.frozen(${vendor})`,
  );
}

const snapshotOf = (vendor: VendorId) => pools.poolSnapshot().find((s) => s.vendor === vendor)!;

describe('回合并发门控：超并发排队而非失败', () => {
  it('池满 → 第二家同 vendor idle Agent 排队不起回合；回合结束 → 等位者被冲起', async () => {
    // claude 池上限 1；A 的回合拖 800ms，B 的消息必然在这个窗口内到达
    setup({ claudeBehavior: { turnDelayMs: 800 }, maxConcurrent: { 'claude-code': 1 } });

    const agentA = await supervisor.create({ name: 'a1', vendor: 'claude-code', cwd: workDir });
    await supervisor.send(agentA.id, { text: '干活' });
    assert.equal(snapshotOf('claude-code').inFlight, 1, 'A 的回合占了唯一的位');

    const agentB = await supervisor.create({ name: 'b1', vendor: 'claude-code', cwd: workDir });
    await supervisor.send(agentB.id, { text: '你的活' });

    // 排队而非失败：send 正常返回，但 B 的回合没有起——
    // 落的是 messageQueued(vendor_pool_full)，不是 messageDelivered
    const afterSendB = await eventLog.query({ limit: 1000 });
    const queuedForB = afterSendB.find(
      (e) => e.type === AGENT_EVENT_TYPES.messageQueued && e.agentId === agentB.id,
    );
    assert.ok(queuedForB, 'B 的消息该有一条排队事件');
    assert.equal(queuedForB.payload.reason, 'vendor_pool_full');
    assert.ok(
      !afterSendB.some(
        (e) => e.type === AGENT_EVENT_TYPES.messageDelivered && e.agentId === agentB.id,
      ),
      '位没空出来之前，B 的消息不该被投出去（A 的回合拖 800ms，此时尚未结束）',
    );
    assert.deepEqual(
      { inFlight: snapshotOf('claude-code').inFlight, pending: snapshotOf('claude-code').pending },
      { inFlight: 1, pending: 1 },
      '快照要如实汇报：一位在跑、一单压着',
    );

    // A 的回合结束 → 位空出来 → B 被冲起
    const events = await waitForEvents(
      (list) =>
        list.some((e) => e.type === AGENT_EVENT_TYPES.messageDelivered && e.agentId === agentB.id),
      'B 的消息在 A 回合结束后被投出',
    );
    const turnEndA = events.find(
      (e) => e.type === AGENT_EVENT_TYPES.turnEnded && e.agentId === agentA.id,
    )!;
    const deliveredB = events.find(
      (e) => e.type === AGENT_EVENT_TYPES.messageDelivered && e.agentId === agentB.id,
    )!;
    assert.ok(
      deliveredB.seq > turnEndA.seq,
      'B 的投递必须排在 A 的回合结束之后——先起的回合先占位的纪律不能倒',
    );

    // B 的回合跑完之后：位也空了、排队计数回落——计数必须正负相抵
    await waitForEvents(
      (list) => list.some((e) => e.type === AGENT_EVENT_TYPES.turnEnded && e.agentId === agentB.id),
      'B 的回合结束',
    );
    assert.deepEqual(
      { inFlight: snapshotOf('claude-code').inFlight, pending: snapshotOf('claude-code').pending },
      { inFlight: 0, pending: 0 },
    );
  });

  it('双 vendor 互不影响：claude 池冻着，codex 的回合照常起', async () => {
    setup({ maxConcurrent: { 'claude-code': 1, codex: 1 } });
    await freezeVendor('claude-code', null);

    const claudeWorker = await supervisor.create({ name: 'c1', vendor: 'claude-code', cwd: workDir });
    const codexWorker = await supervisor.create({ name: 'x1', vendor: 'codex', cwd: workDir });

    await supervisor.send(claudeWorker.id, { text: 'claude 的活' });
    const blocked = await eventLog.query({ limit: 1000 });
    assert.ok(
      blocked.some(
        (e) =>
          e.type === AGENT_EVENT_TYPES.messageQueued &&
          e.agentId === claudeWorker.id &&
          e.payload.reason === 'vendor_pool_frozen',
      ),
      'claude 的消息该因冻结而排队',
    );

    // codex 池是另一家：全程不受影响（结构性红利）
    await supervisor.send(codexWorker.id, { text: 'codex 的活' });
    await waitForEvents(
      (list) =>
        list.some(
          (e) => e.type === AGENT_EVENT_TYPES.messageDelivered && e.agentId === codexWorker.id,
        ),
      'codex 的消息被投出',
    );
    assert.equal(snapshotOf('claude-code').frozen, true, 'claude 池仍然冻着');
    assert.equal(snapshotOf('claude-code').pending, 1, 'claude 的单还压着');
  });
});

describe('冻结 → 不冲；解冻 → 冲', () => {
  it('冻结的池位空着也不起回合；releaseExpired 到期解冻后等位者被冲起（sweep 路径）', async () => {
    setup({ maxConcurrent: { 'claude-code': 2 } });
    const resetAt = Math.floor(Date.now() / 1000) + 3600;
    await freezeVendor('claude-code', resetAt);

    const agent = await supervisor.create({ name: 'w1', vendor: 'claude-code', cwd: workDir });
    await supervisor.send(agent.id, { text: '被冻住的活' });

    const blocked = await eventLog.query({ limit: 1000 });
    assert.ok(
      blocked.some(
        (e) =>
          e.type === AGENT_EVENT_TYPES.messageQueued &&
          e.agentId === agent.id &&
          e.payload.reason === 'vendor_pool_frozen',
      ),
    );
    // 位明明空着（inFlight 0），等 300ms 也不许起——冻结不是"慢"，是"停"
    await delay(300);
    const stillBlocked = await eventLog.query({ limit: 1000 });
    assert.ok(
      !stillBlocked.some(
        (e) => e.type === AGENT_EVENT_TYPES.messageDelivered && e.agentId === agent.id,
      ),
      '冻结期间一个回合都不许起',
    );

    // sweep 路径：monitor 每轮调 releaseExpired，到点解冻 → quota.unfrozen 事件 → 冲刷
    await pools.releaseExpired(resetAt * 1000 + 1000);
    assert.equal(snapshotOf('claude-code').frozen, false, '到点解冻');
    await waitForEvents(
      (list) =>
        list.some((e) => e.type === AGENT_EVENT_TYPES.messageDelivered && e.agentId === agent.id),
      '解冻后等位者的消息被投出',
    );
    assert.equal(snapshotOf('claude-code').pending, 0, '冲完后排队计数回落');
  });

  it('人工解冻 forceUnfreeze → quota.unfrozen 事件 → 等位者被冲起', async () => {
    setup({ maxConcurrent: { 'claude-code': 2 } });
    // resetAt 未知：唯一出路就是人工解冻
    await freezeVendor('claude-code', null);

    const agent = await supervisor.create({ name: 'w2', vendor: 'claude-code', cwd: workDir });
    await supervisor.send(agent.id, { text: '等人工解冻的活' });
    await waitForEvents(
      (list) =>
        list.some(
          (e) =>
            e.type === AGENT_EVENT_TYPES.messageQueued &&
            e.agentId === agent.id &&
            e.payload.reason === 'vendor_pool_frozen',
        ),
      'w2 的排队事件',
    );

    assert.equal(await pools.forceUnfreeze('claude-code'), true);
    await waitForEvents(
      (list) =>
        list.some((e) => e.type === AGENT_EVENT_TYPES.messageDelivered && e.agentId === agent.id),
      '人工解冻后等位者的消息被投出',
    );
    assert.equal(snapshotOf('claude-code').frozen, false);
    assert.equal(snapshotOf('claude-code').pending, 0);
  });
});


// ---------------------------------------------------------------------------
// 11 号票两轴评审 findings 的回归钉
// ---------------------------------------------------------------------------

/** 轮询池快照直到条件满足；失败时把当前快照打出来。 */
async function waitForSnapshot(
  vendor: VendorId,
  predicate: (snap: { inFlight: number; pending: number; frozen: boolean }) => boolean,
  label: string,
  timeoutMs = 5_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const snap = snapshotOf(vendor);
    if (predicate(snap)) return;
    if (Date.now() > deadline) {
      assert.fail(`等待快照「${label}」超时；当前：${JSON.stringify(snap)}`);
    }
    await new Promise((r) => setTimeout(r, 50));
  }
}

const eventsFor = async (type: string, agentId: string) =>
  (await eventLog.query({ limit: 1000 })).filter((e) => e.type === type && e.agentId === agentId);

describe('P1-1：还位点的持有性检查（onTurnEnded）', () => {
  it('看门狗还位后，旧回合迟到的 turn_end 不再还位、不冲队列', async () => {
    // stateFile 让回合数跨进程累计：A 是第 1 回合（400ms 后发 turn_end），
    // B 是第 2 回合（30s，测试期间永不终结）。C 的消息全程排队，不消耗回合数。
    setup({
      claudeBehavior: {
        stateFile: path.join(scratchDir, 'turns.json'),
        turnDelayMsByTurn: { '1': 400, '2': 30_000 },
      },
      maxConcurrent: { 'claude-code': 1 },
    });

    const agentA = await supervisor.create({ name: 'wd-a', vendor: 'claude-code', cwd: workDir });
    await supervisor.send(agentA.id, { text: 'A 的活' });
    assert.equal(snapshotOf('claude-code').inFlight, 1, 'A 占了唯一的位');

    // 看门狗按"回合已结束"处理 A：位被还掉，A 的 entry 变空闲（CLI 那边回合还在跑）
    const watchdog = await supervisor.releaseStuckTurns(Date.now() + 3_600_000);
    assert.deepEqual(watchdog.released, [agentA.id]);
    assert.equal(snapshotOf('claude-code').inFlight, 0, '看门狗已经把位还了');

    // B 拿到这个位（30s 长回合）；C 排队等位
    const agentB = await supervisor.create({ name: 'wd-b', vendor: 'claude-code', cwd: workDir });
    await supervisor.send(agentB.id, { text: 'B 的活' });
    const agentC = await supervisor.create({ name: 'wd-c', vendor: 'claude-code', cwd: workDir });
    await supervisor.send(agentC.id, { text: 'C 的活' });
    assert.deepEqual(
      { inFlight: snapshotOf('claude-code').inFlight, pending: snapshotOf('claude-code').pending },
      { inFlight: 1, pending: 1 },
      'B 占位、C 等位——这是迟到 turn_end 到达前的快照',
    );

    // A 的旧回合此刻才发 turn_end（400ms 到点）：曾经它会**再还一次位**并把 C 冲起来
    await waitForEvents(
      (list) => list.some((e) => e.type === AGENT_EVENT_TYPES.turnEnded && e.agentId === agentA.id),
      'A 迟到的 turn_end',
    );
    // 给"错误的还位+冲刷"留足发生窗口再断言（空集会说谎：断言"没发生"前先证明它有机会发生）
    await delay(400);

    const snap = snapshotOf('claude-code');
    assert.equal(snap.inFlight, 1, 'B 仍占着位：迟到的 turn_end 不许再还一次（双还会欠 1）');
    assert.equal(snap.pending, 1, 'C 仍在等位：迟到的 turn_end 不许冲队列');
    assert.ok(
      (await eventsFor(AGENT_EVENT_TYPES.messageDelivered, agentC.id)).length === 0,
      'C 的消息在 B 的回合结束前不许被投出——否则实际并发就是 2，超过上限 1',
    );
  });
});

describe('P1-2：stopAll 期间的还位冲刷不拉起孤儿进程', () => {
  it('retryPoolWaiter 与 retryAfterCrash 同款：shuttingDown 早退', async () => {
    // A 的回合拖 30s：stopAll 时它仍在飞，stopProcess 还位 → drainPoolWaiters →
    // retryPoolWaiter(B)。没有 shuttingDown 早退的话，B 会在停机途中被重新拉起。
    setup({
      claudeBehavior: { turnDelayMs: 30_000 },
      maxConcurrent: { 'claude-code': 1 },
    });

    const agentA = await supervisor.create({ name: 'sd-a', vendor: 'claude-code', cwd: workDir });
    await supervisor.send(agentA.id, { text: 'A 的长回合' });
    assert.equal(snapshotOf('claude-code').inFlight, 1);

    const agentB = await supervisor.create({
      name: 'sd-b',
      vendor: 'claude-code',
      cwd: workDir,
      autoStart: false,
    });
    await supervisor.send(agentB.id, { text: 'B 排队的活' });
    assert.equal(
      (await eventsFor(AGENT_EVENT_TYPES.processStarted, agentB.id)).length,
      1,
      '前提：B 的 send 拉起过一次进程（撞闸后排队等位）',
    );
    assert.equal(snapshotOf('claude-code').pending, 1, '前提：B 在等位台账上');

    await supervisor.stopAll();

    assert.equal(
      (await eventsFor(AGENT_EVENT_TYPES.processStarted, agentB.id)).length,
      1,
      '停机途中不许再把等位的 B 拉成孤儿进程',
    );
    assert.equal(supervisor.processIdOf(agentB.id), null);
  });
});

describe('P2-1：等位台账与 pending 计数同生同灭', () => {
  it('等位者被 disable 后，位空出来时摘台账、pending 回落', async () => {
    setup({
      claudeBehavior: {
        stateFile: path.join(scratchDir, 'turns.json'),
        turnDelayMsByTurn: { '1': 400 },
      },
      maxConcurrent: { 'claude-code': 1 },
    });

    const agentA = await supervisor.create({ name: 'ds-a', vendor: 'claude-code', cwd: workDir });
    await supervisor.send(agentA.id, { text: 'A 的活' });
    const agentB = await supervisor.create({
      name: 'ds-b',
      vendor: 'claude-code',
      cwd: workDir,
      autoStart: false,
    });
    await supervisor.send(agentB.id, { text: 'B 排队的活' });
    assert.equal(snapshotOf('claude-code').pending, 1, '前提：B 在等位台账上');

    await supervisor.disable(agentB.id, '排查中');

    // A 的回合结束 → 还位 → 冲刷：B 已是 disabled，台账该在这里被摘掉
    await waitForEvents(
      (list) => list.some((e) => e.type === AGENT_EVENT_TYPES.turnEnded && e.agentId === agentA.id),
      'A 的回合结束',
    );
    await waitForSnapshot('claude-code', (s) => s.pending === 0, 'pending 回落');
    assert.ok(
      (await eventsFor(AGENT_EVENT_TYPES.messageDelivered, agentB.id)).length === 0,
      'disabled 的等位者不该被冲起',
    );
  });

  it('急停作废队列时同步摘台账（cancelPendingAtEmergency）', async () => {
    setup({
      claudeBehavior: { turnDelayMs: 30_000 },
      maxConcurrent: { 'claude-code': 1 },
    });

    const agentA = await supervisor.create({ name: 'em-a', vendor: 'claude-code', cwd: workDir });
    await supervisor.send(agentA.id, { text: 'A 的长回合' });
    const agentB = await supervisor.create({
      name: 'em-b',
      vendor: 'claude-code',
      cwd: workDir,
      autoStart: false,
    });
    await supervisor.send(agentB.id, { text: 'B 排队的活' });
    assert.equal(snapshotOf('claude-code').pending, 1, '前提：B 在等位台账上');

    await supervisor.emergencyStopMany([agentB.id], { actor: 'human', reason: '别动' });

    // 急停把 B 的排队消息全部作废：它不再需要位——台账与计数必须同步消失，
    // 不然快照会一直为一个永远不需要位的 Agent 撒谎
    assert.equal(snapshotOf('claude-code').pending, 0);
  });
});

describe('P2-2：还位冲刷先过闸再拉进程', () => {
  it('池重冻时 retryPoolWaiter 不白拉进程；解冻后才拉起并投出', async () => {
    setup({
      claudeBehavior: {
        stateFile: path.join(scratchDir, 'turns.json'),
        turnDelayMsByTurn: { '1': 400 },
      },
      maxConcurrent: { 'claude-code': 1 },
    });

    const agentA = await supervisor.create({ name: 'fz-a', vendor: 'claude-code', cwd: workDir });
    await supervisor.send(agentA.id, { text: 'A 的活' });
    const agentB = await supervisor.create({
      name: 'fz-b',
      vendor: 'claude-code',
      cwd: workDir,
      autoStart: false,
    });
    await supervisor.send(agentB.id, { text: 'B 排队的活' });
    assert.equal(snapshotOf('claude-code').pending, 1, '前提：B 在等位台账上');

    // B 的进程先睡掉（等位期间进程不常驻）；再把池冻上
    await supervisor.sleep(agentB.id, '等位期间省资源');
    assert.equal(supervisor.processIdOf(agentB.id), null);
    await freezeVendor('claude-code', null);

    // A 的回合结束 → 还位 → 冲刷：池冻着，retryPoolWaiter 必须过闸即返，
    // 不能把 B 拉起来再让 flushPending 撞闸（白拉进程）
    await waitForEvents(
      (list) => list.some((e) => e.type === AGENT_EVENT_TYPES.turnEnded && e.agentId === agentA.id),
      'A 的回合结束',
    );
    await delay(400); // 给"错误的拉起"留足发生窗口再断言
    assert.equal(
      (await eventsFor(AGENT_EVENT_TYPES.processStarted, agentB.id)).length,
      1,
      '冻结期间不许白拉进程（仍只有 send 那一次）',
    );
    assert.equal(supervisor.processIdOf(agentB.id), null);
    assert.equal(snapshotOf('claude-code').pending, 1, '台账保留：解冻后还要冲它');

    // 解冻 → quota.unfrozen 事件 → 冲刷：这次过闸了，拉起并投出
    assert.equal(await pools.forceUnfreeze('claude-code'), true);
    await waitForEvents(
      (list) =>
        list.some((e) => e.type === AGENT_EVENT_TYPES.messageDelivered && e.agentId === agentB.id),
      '解冻后 B 的消息被投出',
    );
    assert.equal(snapshotOf('claude-code').pending, 0);
  });
});
