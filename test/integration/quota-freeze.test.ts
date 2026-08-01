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
import { InboxProjection } from '../../src/kernel/inbox/projection.js';
import { AgentSupervisor } from '../../src/kernel/agents/supervisor.js';
import { AGENT_EVENT_TYPES, NOTIFICATION_EVENT_TYPES } from '../../src/kernel/agents/events.js';
import { createAdapterRegistry } from '../../src/kernel/adapters/registry.js';
import { VendorPools } from '../../src/kernel/quota/pool.js';
import { FakeVendorPoolGate } from '../helpers/quota-gate.js';

/**
 * 额度冻结全链路（11 号票阶段一；SPEC §2 约束 2、§6）：
 *
 *   假 CLI 发 rate_limit_event 播报行
 *   → 适配器归一化成 rate_limit(exhausted)
 *   → 监督者落 agent.quota.limited 事件
 *   → 池消费者冻结该厂商池 + notification.quota.frozen 进 Inbox 投影
 *   → releaseExpired 到点 → notification.quota.unfrozen，池恢复
 *
 * 每一环都是真实现（PGlite、真事件日志、真监督者、真适配器、真收件箱投影），
 * 只有 CLI 是假的——额度纪律（SPEC §2 约束 2）：真 CLI 的额度是 0 成本的反面，
 * 且真 CLI 也无法按需要求"这一刻恰好额度耗尽"。
 */

const ROOT = path.resolve(fileURLToPath(import.meta.url), '../../..');
const FAKE_CLI = path.join(ROOT, 'test', 'helpers', 'fake-claude-cli.mjs');

let testDb: TestDb;
let eventLog: EventLog;
let supervisor: AgentSupervisor;
let pools: VendorPools;
let detach: (() => void) | null = null;
let workDir: string;
let scratchDir: string;
let clock: number;

interface Behavior {
  emitRateLimitEvent?: true | {
    status?: string;
    resetsAt?: number;
    rateLimitType?: string;
  };
}

async function setup(behavior: Behavior) {
  testDb = await createTestDb();
  eventLog = new EventLog(testDb.db);
  workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent-quota-cwd-'));
  scratchDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent-quota-scratch-'));
  clock = Date.now();

  const registry = createAdapterRegistry({
    scratchDir,
    claudeCode: {
      command: process.execPath,
      commandArgs: [FAKE_CLI],
      env: { ...process.env, COAGENT_FAKE_BEHAVIOR: JSON.stringify(behavior) },
    },
  });
  supervisor = new AgentSupervisor({
    pools: new FakeVendorPoolGate(),
    db: testDb.db,
    eventLog,
    registry,
    settings: { maxResumeRetries: 0, resumeBackoffMs: 20 },
  });
  pools = new VendorPools({
    eventLog,
    maxConcurrent: { 'claude-code': 3, codex: 2, kimi: 2 },
    capabilitiesOf: (vendor) => registry.get(vendor).capabilities,
    now: () => clock,
  });
  detach = pools.attach();
}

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

describe('额度耗尽 → 池冻结 → 收件箱通知 → 到点解冻（全链路）', () => {
  it('假 CLI 播报 status=rejected → claude-code 池冻结并通知人；到点 releaseExpired 解冻', async () => {
    const resetsAt = Math.floor(Date.now() / 1000) + 3600;
    await setup({ emitRateLimitEvent: { status: 'rejected', resetsAt, rateLimitType: 'five_hour' } });

    const agent = await supervisor.create({ name: 'w1', vendor: 'claude-code', cwd: workDir });
    await supervisor.send(agent.id, { text: '干活' });

    // 链路的每一环都要在场，不能只断言最后一环（空集会说谎的另一面：
    // 只盯通知的话，一条绕过归一化的旁路也能"通过"这条测试）
    const events = await waitForEvents(
      (list) => list.some((e) => e.type === NOTIFICATION_EVENT_TYPES.quotaFrozen),
      'notification.quota.frozen',
    );
    const quotaEvent = events.find((e) => e.type === AGENT_EVENT_TYPES.quotaLimited);
    assert.ok(quotaEvent, '前提：agent.quota.limited 已落库');
    assert.equal(quotaEvent.payload.vendor, 'claude-code');
    assert.equal(quotaEvent.payload.exhausted, true);
    assert.equal(quotaEvent.payload.resetAtEpochSec, resetsAt);

    // 池态：claude-code 冻了，另两家照常
    const snapshot = pools.poolSnapshot();
    assert.equal(snapshot.find((s) => s.vendor === 'claude-code')!.frozen, true);
    assert.equal(snapshot.find((s) => s.vendor === 'codex')!.frozen, false);
    assert.equal(pools.tryAcquireTurn('claude-code'), false);
    assert.throws(() => pools.assertDispatchAllowed('claude-code'), /quota|冻结/);

    // Inbox 投影：人真的能在收件箱里看到这条
    const inbox = new InboxProjection(eventLog);
    const item = (await inbox.list()).find((i) => i.type === NOTIFICATION_EVENT_TYPES.quotaFrozen);
    assert.ok(item, '冻结通知必须进收件箱');
    assert.equal(item.payload.vendor, 'claude-code');
    assert.equal(item.payload.resetAtEpochSec, resetsAt);

    // 到点解冻（monitor.sweep 的挂点在 vendor-pools.test.ts 单独钉）
    assert.deepEqual(await pools.releaseExpired(resetsAt * 1000), ['claude-code']);
    await waitForEvents(
      (list) => list.some((e) => e.type === NOTIFICATION_EVENT_TYPES.quotaUnfrozen),
      'notification.quota.unfrozen',
    );
    assert.equal(pools.poolSnapshot().find((s) => s.vendor === 'claude-code')!.frozen, false);
    assert.equal(pools.tryAcquireTurn('claude-code'), true, '解冻后回合位恢复可占');
  });

  it('假 CLI 播报 status=allowed → 池不冻结（正常播报不是故障）', async () => {
    await setup({ emitRateLimitEvent: { status: 'allowed' } });

    const agent = await supervisor.create({ name: 'w1', vendor: 'claude-code', cwd: workDir });
    await supervisor.send(agent.id, { text: '干活' });

    // 先等到 exhausted=false 的 quota.limited 落库（证明播报确实流过整条链），
    // 再断言"没有冻结"——否则断言的是一个还没跑到终点的中间态
    const events = await waitForEvents(
      (list) => list.some((e) => e.type === AGENT_EVENT_TYPES.quotaLimited),
      'agent.quota.limited',
    );
    const quotaEvent = events.find((e) => e.type === AGENT_EVENT_TYPES.quotaLimited)!;
    assert.equal(quotaEvent.payload.exhausted, false, 'allowed 播报不该被判定为耗尽');
    await new Promise((r) => setTimeout(r, 300));

    assert.ok(
      !(await eventLog.query({ limit: 1000 })).some((e) => e.type === NOTIFICATION_EVENT_TYPES.quotaFrozen),
      '正常播报绝不能触发冻结通知',
    );
    assert.equal(pools.poolSnapshot().every((s) => !s.frozen), true);
    assert.equal(pools.tryAcquireTurn('claude-code'), true);
  });
});
