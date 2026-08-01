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
import { createAdapterRegistry, type AdapterRegistry } from '../../src/kernel/adapters/registry.js';
import type { VendorId } from '../../src/kernel/adapters/types.js';
import { VendorPools } from '../../src/kernel/quota/pool.js';
import { FakeVendorPoolGate } from '../helpers/quota-gate.js';

/**
 * Codex / Kimi 两家的额度冻结全链路（11 号票；SPEC §2 约束 2、§6）。
 *
 * quota-freeze.test.ts 钉住了 Claude 链（rate_limit 事件是结构化的播报行）；
 * 这里钉住的是另外两条**推导形态完全不同**的链：
 *
 *   - **Codex（能力位 rateLimitSignal = 'exit-code'）**：`--json` 流里没有结构化
 *     额度字段，信号是从 turn.failed / error 行的**错误文案**正则产出的
 *     （codex/normalize.ts 的 RATE_LIMIT_PATTERN）。假 CLI 发"usage limit"三层
 *     错误行 → 归一化成 rate_limit(exhausted) → 事件 → codex 池冻结 → 通知。
 *   - **Kimi**：403 + "usage limit" 的 turn.step.retrying（2026-07-31 偶得实测的
 *     耗尽形态）→ 归一化成 rate_limit(exhausted, resetAt 未知) → kimi 池冻结。
 *
 * 两家冻结时另两池必须全程不受影响（多厂商额度互独立是结构性红利）。
 *
 * 每一环都是真实现（PGlite、真事件日志、真监督者、真适配器、真收件箱投影），
 * 只有 CLI 是假的——与 quota-freeze.test.ts 同一条额度纪律。
 */

const ROOT = path.resolve(fileURLToPath(import.meta.url), '../../..');
const FAKE_CODEX = path.join(ROOT, 'test', 'helpers', 'fake-codex-cli.mjs');
const FAKE_KIMI = path.join(ROOT, 'test', 'helpers', 'fake-kimi-cli.mjs');

let testDb: TestDb;
let eventLog: EventLog;
let supervisor: AgentSupervisor;
let pools: VendorPools;
let detach: (() => void) | null = null;
let workDir: string;
let scratchDir: string;
let kimiHome: string;
let clock: number;

interface VendorBehavior {
  codex?: Record<string, unknown>;
  kimi?: Record<string, unknown>;
}

function buildRegistry(behavior: VendorBehavior): AdapterRegistry {
  return createAdapterRegistry({
    scratchDir,
    codex: {
      command: process.execPath,
      commandArgs: [FAKE_CODEX],
      // 本文件验的是额度链，与沙箱无关——显式 bypass 与 codex-supervisor.test.ts 同款
      windowsSandbox: 'bypass',
      env: {
        ...process.env,
        COAGENT_FAKE_CODEX_BEHAVIOR: JSON.stringify(behavior.codex ?? {}),
      },
    },
    kimi: {
      command: process.execPath,
      commandArgs: [FAKE_KIMI],
      noSandbox: 'accept-risk',
      kimiHome,
      env: {
        ...process.env,
        COAGENT_FAKE_KIMI_BEHAVIOR: JSON.stringify({ kimiHome, ...(behavior.kimi ?? {}) }),
      },
    },
  });
}

beforeEach(async () => {
  testDb = await createTestDb();
  eventLog = new EventLog(testDb.db);
  workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent-quota-v-cwd-'));
  scratchDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent-quota-v-scratch-'));
  kimiHome = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent-quota-v-khome-'));
  clock = Date.now();
});

afterEach(async () => {
  detach?.();
  detach = null;
  await supervisor?.stopAll().catch(() => undefined);
  await testDb?.close();
  removeTempDir(workDir);
  removeTempDir(scratchDir);
  removeTempDir(kimiHome);
});

function wirePools(registry: AdapterRegistry): void {
  supervisor = new AgentSupervisor({
    db: testDb.db,
    eventLog,
    registry,
    pools: new FakeVendorPoolGate(),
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

/** 除 target 之外的两池必须全程不受影响（结构性红利：多厂商额度互独立）。 */
function assertOtherPoolsIntact(target: VendorId): void {
  for (const entry of pools.poolSnapshot()) {
    if (entry.vendor === target) continue;
    assert.equal(entry.frozen, false, `${entry.vendor} 池不该受 ${target} 冻结影响`);
    // 探一下回合位照常可占，然后立刻还回去——占位不放会累积撞上限，污染后续断言
    assert.equal(pools.tryAcquireTurn(entry.vendor), true, `${entry.vendor} 池回合位照常可占`);
    pools.releaseTurn(entry.vendor);
  }
}

describe('Codex：错误文案产出 rate_limit → codex 池冻结 → 通知 → 到点解冻', () => {
  it('假 Codex 播报 usage limit（带 resets_at）→ 冻结只冻 codex 池，Claude/Kimi 照常', async () => {
    const resetsAt = Math.floor(Date.now() / 1000) + 3600;
    wirePools(buildRegistry({ codex: { emitUsageLimit: { resetsAt } } }));

    const agent = await supervisor.create({ name: 'cx1', vendor: 'codex', cwd: workDir });
    await supervisor.send(agent.id, { text: '干活' });

    // 链路的每一环都要在场（与 quota-freeze.test.ts 同一条理由）
    const events = await waitForEvents(
      (list) => list.some((e) => e.type === NOTIFICATION_EVENT_TYPES.quotaFrozen),
      'notification.quota.frozen',
    );
    const quotaEvents = events.filter((e) => e.type === AGENT_EVENT_TYPES.quotaLimited);
    assert.ok(quotaEvents.length > 0, '前提：agent.quota.limited 已落库');
    for (const quotaEvent of quotaEvents) {
      assert.equal(quotaEvent.payload.vendor, 'codex');
      assert.equal(quotaEvent.payload.exhausted, true);
      // 三层错误行各产一条 rate_limit，但至少有一条必须从文案里提出了 resets_at
    }
    assert.ok(
      quotaEvents.some((e) => e.payload.resetAtEpochSec === resetsAt),
      'turn.failed 那条必须从文案里提出 resets_at',
    );

    // 池态：codex 冻了，另两家照常（结构性红利）
    const snapshot = pools.poolSnapshot();
    assert.equal(snapshot.find((s) => s.vendor === 'codex')!.frozen, true);
    assertOtherPoolsIntact('codex');
    assert.equal(pools.tryAcquireTurn('codex'), false);
    assert.throws(() => pools.assertDispatchAllowed('codex'), /quota_frozen|冻结/);

    // 冻结幂等：三条 exhausted 事件只发**一条**冻结通知，收件箱不被刷爆
    const frozenNotifications = events.filter(
      (e) => e.type === NOTIFICATION_EVENT_TYPES.quotaFrozen,
    );
    assert.equal(frozenNotifications.length, 1, '重复冻结幂等，不重复通知');

    // Inbox 投影：人真的能在收件箱里看到这条
    const inbox = new InboxProjection(eventLog);
    const item = (await inbox.list()).find((i) => i.type === NOTIFICATION_EVENT_TYPES.quotaFrozen);
    assert.ok(item, '冻结通知必须进收件箱');
    assert.equal(item.payload.vendor, 'codex');
    assert.equal(item.payload.resetAtEpochSec, resetsAt);

    // 到点解冻，另两池依旧无事
    assert.deepEqual(await pools.releaseExpired(resetsAt * 1000), ['codex']);
    await waitForEvents(
      (list) => list.some((e) => e.type === NOTIFICATION_EVENT_TYPES.quotaUnfrozen),
      'notification.quota.unfrozen',
    );
    assert.equal(pools.poolSnapshot().find((s) => s.vendor === 'codex')!.frozen, false);
    assert.equal(pools.tryAcquireTurn('codex'), true, '解冻后回合位恢复可占');
    assertOtherPoolsIntact('codex');
  });

  it('正常回合（不撞额度）→ 池不冻结（error 文案的退化路径不误判）', async () => {
    wirePools(buildRegistry({ codex: {} }));

    const agent = await supervisor.create({ name: 'cx2', vendor: 'codex', cwd: workDir });
    await supervisor.send(agent.id, { text: '干活' });

    await waitForEvents(
      (list) => list.some((e) => e.type === AGENT_EVENT_TYPES.turnEnded),
      'agent.turn.ended',
    );
    await new Promise((r) => setTimeout(r, 300));

    assert.ok(
      !(await eventLog.query({ limit: 1000 })).some(
        (e) => e.type === NOTIFICATION_EVENT_TYPES.quotaFrozen,
      ),
      '正常回合绝不能触发冻结通知',
    );
    assert.equal(pools.poolSnapshot().every((s) => !s.frozen), true);
  });
});

describe('Kimi：403 + usage limit 的 retrying → kimi 池冻结 → 通知 → 人工解冻', () => {
  it('假 Kimi 发 emitUsageLimit → 冻结只冻 kimi 池（resetAt 未知，不自动解冻）', async () => {
    wirePools(buildRegistry({ kimi: { emitUsageLimit: true } }));

    const agent = await supervisor.create({ name: 'k1', vendor: 'kimi', cwd: workDir });
    await supervisor.send(agent.id, { text: '干活' });

    const events = await waitForEvents(
      (list) => list.some((e) => e.type === NOTIFICATION_EVENT_TYPES.quotaFrozen),
      'notification.quota.frozen',
    );
    const quotaEvent = events.find((e) => e.type === AGENT_EVENT_TYPES.quotaLimited);
    assert.ok(quotaEvent, '前提：agent.quota.limited 已落库');
    assert.equal(quotaEvent.payload.vendor, 'kimi');
    assert.equal(quotaEvent.payload.exhausted, true);
    // Kimi 的 retrying 行没有重置时刻，如实报 null
    assert.equal(quotaEvent.payload.resetAtEpochSec, null);

    // 池态：kimi 冻了，另两家照常
    const snapshot = pools.poolSnapshot();
    assert.equal(snapshot.find((s) => s.vendor === 'kimi')!.frozen, true);
    assertOtherPoolsIntact('kimi');
    assert.equal(pools.tryAcquireTurn('kimi'), false);
    assert.throws(() => pools.assertDispatchAllowed('kimi'), /quota_frozen|冻结/);

    // Inbox 投影
    const inbox = new InboxProjection(eventLog);
    const item = (await inbox.list()).find((i) => i.type === NOTIFICATION_EVENT_TYPES.quotaFrozen);
    assert.ok(item, '冻结通知必须进收件箱');
    assert.equal(item.payload.vendor, 'kimi');
    assert.equal(item.payload.resetAtEpochSec, null);

    // resetAt 未知的冻结**不自动解**（那不是"马上就好"，是"厂商没说什么时候好"）
    assert.deepEqual(await pools.releaseExpired(clock + 30 * 24 * 3600 * 1000), []);
    assert.equal(pools.poolSnapshot().find((s) => s.vendor === 'kimi')!.frozen, true);

    // 人工解冻是唯一的出路
    assert.equal(await pools.forceUnfreeze('kimi'), true);
    await waitForEvents(
      (list) => list.some((e) => e.type === NOTIFICATION_EVENT_TYPES.quotaUnfrozen),
      'notification.quota.unfrozen',
    );
    assert.equal(pools.poolSnapshot().find((s) => s.vendor === 'kimi')!.frozen, false);
    assertOtherPoolsIntact('kimi');
  });

  it('普通 429 退避（emitRetrying）→ exhausted=false，池不冻结', async () => {
    wirePools(buildRegistry({ kimi: { emitRetrying: true } }));

    const agent = await supervisor.create({ name: 'k2', vendor: 'kimi', cwd: workDir });
    await supervisor.send(agent.id, { text: '干活' });

    // 先等到 exhausted=false 的 quota.limited 落库（证明播报确实流过整条链），
    // 再断言"没有冻结"——否则断言的是一个还没跑到终点的中间态
    const events = await waitForEvents(
      (list) => list.some((e) => e.type === AGENT_EVENT_TYPES.quotaLimited),
      'agent.quota.limited',
    );
    const quotaEvent = events.find((e) => e.type === AGENT_EVENT_TYPES.quotaLimited)!;
    assert.equal(quotaEvent.payload.vendor, 'kimi');
    assert.equal(quotaEvent.payload.exhausted, false, 'CLI 自己退避重试不该被判成耗尽');
    await new Promise((r) => setTimeout(r, 300));

    assert.ok(
      !(await eventLog.query({ limit: 1000 })).some(
        (e) => e.type === NOTIFICATION_EVENT_TYPES.quotaFrozen,
      ),
      '退避播报绝不能触发冻结通知',
    );
    assert.equal(pools.poolSnapshot().every((s) => !s.frozen), true);
  });
});
