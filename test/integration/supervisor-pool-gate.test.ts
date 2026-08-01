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
    settings: { maxResumeRetries: 0, resumeBackoffMs: 20 },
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
    const released = await pools.releaseExpired(resetAt * 1000 + 1000);
    assert.deepEqual(released, ['claude-code']);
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
