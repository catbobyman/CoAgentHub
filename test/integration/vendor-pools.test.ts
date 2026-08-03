import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createTestDb, type TestDb } from '../helpers/db.js';
import { EventLog } from '../../src/kernel/events/event-log.js';
import type { KernelEvent } from '../../src/kernel/events/types.js';
import { ACTOR_KERNEL } from '../../src/kernel/events/types.js';
import { InboxProjection } from '../../src/kernel/inbox/projection.js';
import { AGENT_EVENT_TYPES, NOTIFICATION_EVENT_TYPES } from '../../src/kernel/agents/events.js';
import { VendorPools } from '../../src/kernel/quota/pool.js';
import type { AdapterCapabilities, RateLimitSignal, VendorId } from '../../src/kernel/adapters/types.js';
import { CoagentError } from '../../src/shared/errors.js';

/**
 * 厂商分池与额度冻结（11 号票阶段一；SPEC §2 约束 2、§6）。
 *
 * 这里钉的是池域自己的全部机制：冻结消费者（agent.quota.limited → 冻结 + 通知）、
 * 幂等、未知 resetAt 不自动解、releaseExpired 到期解冻、VendorPoolGate 门面。
 * 全链路（假 CLI → 归一化 → 事件 → 池）在 quota-freeze.test.ts。
 *
 * 用真 EventLog（PGlite）而不是假订阅源：Inbox 是 notification.* 的投影，
 * "通知进了收件箱"这件事只有真投影能证明。
 */

let testDb: TestDb;
let eventLog: EventLog;
let inbox: InboxProjection;
let clock: number;
let errors: unknown[];
let logs: string[];
const detachFns: Array<() => void> = [];

function caps(rateLimitSignal: RateLimitSignal): AdapterCapabilities {
  return {
    processModel: 'resident',
    resume: 'session-id',
    sessionScopedToCwd: true,
    perOperationApproval: false,
    interrupt: true,
    sandbox: 'os-level',
    rateLimitSignal,
    mcpInjection: 'config-flag',
    subagentAttribution: false,
    additionalDirectories: 'flag',
  };
}

/** 默认三家都有信号；用 overrides 把某家改成 'none'（不自动冻结）。 */
function makePools(
  overrides: Partial<Record<VendorId, RateLimitSignal>> = {},
  maxConcurrent: Partial<Record<VendorId, number>> = {},
): VendorPools {
  const pools = new VendorPools({
    eventLog,
    maxConcurrent: {
      'claude-code': maxConcurrent['claude-code'] ?? 3,
      codex: maxConcurrent.codex ?? 2,
      kimi: maxConcurrent.kimi ?? 2,
    },
    capabilitiesOf: (vendor) => caps(overrides[vendor] ?? 'events'),
    now: () => clock,
    onLog: (message) => logs.push(message),
    onError: (error) => errors.push(error),
  });
  detachFns.push(pools.attach());
  return pools;
}

/** 发一条 agent.quota.limited 事件（形状照 agents/events.ts 的 toKernelEventInput）。 */
async function emitQuotaLimited(payload: Record<string, unknown>): Promise<void> {
  await eventLog.append({
    type: AGENT_EVENT_TYPES.quotaLimited,
    actor: ACTOR_KERNEL,
    payload: { vendor: 'claude-code', ...payload },
  });
}

/** 轮询事件日志直到条件满足；失败时把现有事件类型打出来，别只报一句超时。 */
async function waitForEvents(
  predicate: (events: KernelEvent[]) => boolean,
  label: string,
  timeoutMs = 5000,
): Promise<KernelEvent[]> {
  const deadline = Date.now() + timeoutMs;
  let events: KernelEvent[] = [];
  for (;;) {
    events = await eventLog.query({ limit: 1000 });
    if (predicate(events)) return events;
    if (Date.now() > deadline) {
      assert.fail(`等待「${label}」超时；事件日志现有：\n${events.map((e) => e.type).join('\n')}`);
    }
    await new Promise((r) => setTimeout(r, 30));
  }
}

const RESET_AT = 1_900_000_000; // epoch 秒，足够远的将来

beforeEach(async () => {
  testDb = await createTestDb();
  eventLog = new EventLog(testDb.db);
  inbox = new InboxProjection(eventLog);
  clock = Date.now();
  errors = [];
  logs = [];
});

afterEach(async () => {
  for (const detach of detachFns.splice(0)) detach();
  await testDb?.close();
});

describe('VendorPoolGate 门面（未冻结时）', () => {
  it('并发上限门控 tryAcquireTurn，releaseTurn 释放，快照如实汇报', () => {
    const pools = makePools({}, { codex: 2 });
    assert.equal(pools.tryAcquireTurn('codex'), true);
    assert.equal(pools.tryAcquireTurn('codex'), true);
    assert.equal(pools.tryAcquireTurn('codex'), false, '第 3 个回合超出上限，调用方该排队');
    pools.releaseTurn('codex');
    assert.equal(pools.tryAcquireTurn('codex'), true, '释放后又能占到位');

    const codex = pools.poolSnapshot().find((s) => s.vendor === 'codex')!;
    assert.deepEqual(codex, {
      vendor: 'codex',
      maxConcurrent: 2,
      inFlight: 2,
      pending: 0,
      frozen: false,
      resetAtEpochSec: null,
    });
    // 快照必须三家齐全——GUI 检查器与 status 汇报按 vendor 找，少一家就是静默丢池
    assert.equal(pools.poolSnapshot().length, 3);
  });

  it('未冻结时 assertDispatchAllowed 不拦', () => {
    const pools = makePools();
    pools.assertDispatchAllowed('claude-code');
  });

  it('并发上限为 0 是装配错误，当场抛 invalid_request', () => {
    assert.throws(
      () => makePools({}, { codex: 0 }),
      (err: any) => err instanceof CoagentError && err.code === 'invalid_request',
    );
  });
});

describe('冻结消费者：agent.quota.limited（exhausted）→ 冻结 + 通知', () => {
  it('exhausted=true 冻结该厂商池，通知进 Inbox，其他池照常', async () => {
    const pools = makePools();
    pools.adjustPending('claude-code', 2);
    await emitQuotaLimited({
      exhausted: true,
      resetAtEpochSec: RESET_AT,
      reason: 'five_hour',
      detail: '额度窗口 five_hour：rejected',
      quota: { windowType: 'five_hour', status: 'rejected', overageStatus: 'rejected', overageDisabledReason: 'out_of_credits', usingOverage: false },
    });

    await waitForEvents(
      (events) => events.some((e) => e.type === NOTIFICATION_EVENT_TYPES.quotaFrozen),
      'notification.quota.frozen',
    );

    const claude = pools.poolSnapshot().find((s) => s.vendor === 'claude-code')!;
    assert.equal(claude.frozen, true);
    assert.equal(claude.resetAtEpochSec, RESET_AT);
    assert.equal(pools.tryAcquireTurn('claude-code'), false, '冻结后不能再占回合位');
    assert.equal(pools.tryAcquireTurn('codex'), true, '其他厂商池全程不受影响（结构性红利）');

    // Inbox 是 notification.* 的投影——通知必须真的以收件箱条目形态出现
    const items = await inbox.list();
    const item = items.find((i) => i.type === NOTIFICATION_EVENT_TYPES.quotaFrozen);
    assert.ok(item, '冻结通知必须进收件箱');
    assert.equal(item.severity, 'warn');
    assert.equal(item.payload.needsHuman, true);
    assert.equal(item.payload.vendor, 'claude-code');
    assert.equal(item.payload.resetAtEpochSec, RESET_AT);
    assert.equal(item.payload.pending, 2, '通知要带该池压着的排队数');
    assert.match(item.title, /claude-code/);
    // resetAt 已知档的 hint 也要教得出"想提前恢复"的真实动作（错误文案也是接口）
    assert.match(item.hint ?? '', /POST \/api\/quota\/pools\/claude-code\/unfreeze/);

    // 派单门面的结构化错误（票面条文：quota_frozen，带 resetAtEpochSec/details）
    assert.throws(
      () => pools.assertDispatchAllowed('claude-code'),
      (err: any) =>
        err instanceof CoagentError &&
        err.code === 'quota_frozen' &&
        err.details?.vendor === 'claude-code' &&
        err.details?.resetAtEpochSec === RESET_AT &&
        err.details?.pending === 2,
    );
    assert.deepEqual(errors, [], '正常冻结不该有 onError');
  });

  it('重复冻结幂等：不重复通知，resetAtEpochSec 更新为新值', async () => {
    const pools = makePools();
    await emitQuotaLimited({ exhausted: true, resetAtEpochSec: RESET_AT, reason: 'five_hour', detail: '', quota: null });
    await waitForEvents(
      (events) => events.some((e) => e.type === NOTIFICATION_EVENT_TYPES.quotaFrozen),
      '第一次冻结通知',
    );

    await emitQuotaLimited({ exhausted: true, resetAtEpochSec: RESET_AT + 600, reason: 'five_hour', detail: '', quota: null });
    // 给消费者一点处理窗口再断言——幂等的反面是"多发了一条"，断言前必须确定它有机会发
    await new Promise((r) => setTimeout(r, 200));

    const frozen = (await eventLog.query({ limit: 1000 })).filter(
      (e) => e.type === NOTIFICATION_EVENT_TYPES.quotaFrozen,
    );
    assert.equal(frozen.length, 1, '已冻的池重复冻结不重复通知');
    const claude = pools.poolSnapshot().find((s) => s.vendor === 'claude-code')!;
    assert.equal(claude.resetAtEpochSec, RESET_AT + 600, '重复冻结只更新解冻时刻');
  });

  it('exhausted=false 的周期播报只更新快照，不冻结', async () => {
    const pools = makePools();
    await emitQuotaLimited({
      exhausted: false,
      resetAtEpochSec: RESET_AT,
      reason: 'five_hour',
      detail: '额度窗口 five_hour：allowed',
      quota: { windowType: 'five_hour', status: 'allowed', overageStatus: 'rejected', overageDisabledReason: 'out_of_credits', usingOverage: false },
    });
    await new Promise((r) => setTimeout(r, 200));

    // 先证明查询本身非空（空集会说谎）：那条 quota.limited 事件必须在
    const all = await eventLog.query({ limit: 1000 });
    assert.ok(all.some((e) => e.type === AGENT_EVENT_TYPES.quotaLimited), '前提：播报事件已落库');
    assert.ok(
      !all.some((e) => e.type === NOTIFICATION_EVENT_TYPES.quotaFrozen),
      '正常播报绝不能冻结——绝大多数播报是"一切正常"',
    );
    assert.equal(pools.poolSnapshot().every((s) => !s.frozen), true);
    assert.equal(pools.tryAcquireTurn('claude-code'), true);
  });

  it('rateLimitSignal = none 的厂商不自动冻结（只能靠人工/超时兜底）', async () => {
    const pools = makePools({ kimi: 'none' });
    await emitQuotaLimited({ vendor: 'kimi', exhausted: true, resetAtEpochSec: RESET_AT, reason: 'rate_limit', detail: '', quota: null });
    await new Promise((r) => setTimeout(r, 200));

    const all = await eventLog.query({ limit: 1000 });
    assert.ok(all.some((e) => e.type === AGENT_EVENT_TYPES.quotaLimited), '前提：事件已落库');
    assert.ok(!all.some((e) => e.type === NOTIFICATION_EVENT_TYPES.quotaFrozen));
    assert.equal(pools.poolSnapshot().find((s) => s.vendor === 'kimi')!.frozen, false);
    assert.ok(
      logs.some((line) => /rateLimitSignal = none/.test(line)),
      '忽略了 exhausted 事件要留一句日志，否则与"没收到事件"无法区分',
    );
  });

  it('字段漂移（vendor 不认识 / exhausted 缺失）如实记 onError，不猜、不冻结', async () => {
    const pools = makePools();
    await emitQuotaLimited({ vendor: 'future-cli', exhausted: true, resetAtEpochSec: RESET_AT });
    await emitQuotaLimited({ resetAtEpochSec: RESET_AT }); // exhausted 整个缺失
    await new Promise((r) => setTimeout(r, 200));

    assert.equal(errors.length, 2, '两条漂移各记一次 onError');
    assert.ok(errors.every((e) => e instanceof CoagentError));
    assert.equal(pools.poolSnapshot().every((s) => !s.frozen), true, '漂移绝不猜成"耗尽"');
    const all = await eventLog.query({ limit: 1000 });
    assert.ok(!all.some((e) => e.type === NOTIFICATION_EVENT_TYPES.quotaFrozen));
  });
});

describe('解冻：releaseExpired 与人工解冻', () => {
  it('到点解冻：发 notification.quota.unfrozen（带 pending），池恢复派单', async () => {
    const pools = makePools();
    pools.adjustPending('claude-code', 3);
    const resetAtEpochSec = Math.floor(clock / 1000) + 60; // 60 秒后到期
    await emitQuotaLimited({ exhausted: true, resetAtEpochSec, reason: 'five_hour', detail: '', quota: null });
    await waitForEvents(
      (events) => events.some((e) => e.type === NOTIFICATION_EVENT_TYPES.quotaFrozen),
      '冻结通知',
    );

    await pools.releaseExpired(clock);
    assert.equal(
      pools.poolSnapshot().find((s) => s.vendor === 'claude-code')!.frozen,
      true,
      '没到点不解',
    );
    await pools.releaseExpired(clock + 61_000);
    assert.equal(
      pools.poolSnapshot().find((s) => s.vendor === 'claude-code')!.frozen,
      false,
      '到点解冻（等位者的冲刷走 quota.unfrozen 事件订阅，不靠返回值）',
    );

    await waitForEvents(
      (events) => events.some((e) => e.type === NOTIFICATION_EVENT_TYPES.quotaUnfrozen),
      'notification.quota.unfrozen',
    );
    const item = (await inbox.list()).find((i) => i.type === NOTIFICATION_EVENT_TYPES.quotaUnfrozen)!;
    assert.equal(item.severity, 'info');
    assert.equal(item.payload.pending, 3, '解冻通知要带将恢复的排队数');
    assert.equal(pools.poolSnapshot().find((s) => s.vendor === 'claude-code')!.frozen, false);
    pools.assertDispatchAllowed('claude-code');
  });

  it('resetAt 未知（null）的冻结不自动解，forceUnfreeze 是唯一出路', async () => {
    const pools = makePools();
    await emitQuotaLimited({ exhausted: true, resetAtEpochSec: null, reason: 'rate_limit', detail: '', quota: null });
    await waitForEvents(
      (events) => events.some((e) => e.type === NOTIFICATION_EVENT_TYPES.quotaFrozen),
      '冻结通知',
    );

    // 远未来也不解——"厂商没说什么时候好"不等于"明天就好"
    await pools.releaseExpired(clock + 365 * 86_400_000);
    assert.equal(pools.poolSnapshot().find((s) => s.vendor === 'claude-code')!.frozen, true);

    // 通知文案必须如实说出"不会自动解冻"，且 hint 要教得出真实存在的人工解冻
    // 动作（错误文案也是接口；11 号票评审：'入口随阶段二提供'已过期，入口就是
    // POST /api/quota/pools/:vendor/unfreeze）
    const item = (await inbox.list()).find((i) => i.type === NOTIFICATION_EVENT_TYPES.quotaFrozen)!;
    assert.match(item.detail, /不会.*自动解冻/);
    assert.match(item.hint ?? '', /POST \/api\/quota\/pools\/claude-code\/unfreeze/);

    assert.equal(await pools.forceUnfreeze('claude-code'), true);
    assert.equal(await pools.forceUnfreeze('claude-code'), false, '没冻着的池 forceUnfreeze 如实报 false');
    await waitForEvents(
      (events) => events.some((e) => e.type === NOTIFICATION_EVENT_TYPES.quotaUnfrozen),
      '人工解冻通知',
    );
    assert.equal(pools.poolSnapshot().find((s) => s.vendor === 'claude-code')!.frozen, false);
  });

  it('到点解冻把该厂商的冻结告警标成已处理：待处理列表里没了，--all 仍查得到', async () => {
    const pools = makePools();
    const resetAtEpochSec = Math.floor(clock / 1000) + 60;
    await emitQuotaLimited({ exhausted: true, resetAtEpochSec, reason: 'five_hour', detail: '', quota: null });
    await waitForEvents(
      (events) => events.some((e) => e.type === NOTIFICATION_EVENT_TYPES.quotaFrozen),
      '冻结通知',
    );
    const frozenItem = (await inbox.list()).find(
      (i) => i.type === NOTIFICATION_EVENT_TYPES.quotaFrozen,
    )!;
    assert.equal(frozenItem.payload.vendor, 'claude-code');

    await pools.releaseExpired(clock + 61_000);
    await waitForEvents(
      (events) => events.some((e) => e.type === NOTIFICATION_EVENT_TYPES.quotaUnfrozen),
      'notification.quota.unfrozen',
    );

    // 冻结告警没有 approve/reject 语义（背后没有任务），也不在 dismiss 的开放范围内，
    // 解冻时不自己收口的话，它就在收件箱里永久留着，人一辈子清不掉。
    const pending = await inbox.list();
    assert.ok(
      !pending.some((i) => i.id === frozenItem.id),
      '解冻之后那条冻结告警不该还在待处理列表里',
    );

    // 但**原始记录保留**（SPEC §4：Inbox 是投影不是真相源）：--all 照样查得到
    const all = await inbox.list({ includeResolved: true });
    assert.ok(
      all.some((i) => i.id === frozenItem.id),
      '处理标记只是追加，不许把原始通知抹掉',
    );
  });

  it('人工解冻同样收口，且只清自己那家——另一家还冻着的告警不受影响', async () => {
    const pools = makePools();
    // 两家各冻一次：claude-code 的 resetAt 未知（只能人工解），codex 的照常冻着
    await emitQuotaLimited({ exhausted: true, resetAtEpochSec: null, reason: 'rate_limit', detail: '', quota: null });
    await emitQuotaLimited({ vendor: 'codex', exhausted: true, resetAtEpochSec: null, reason: 'rate_limit', detail: '', quota: null });
    await waitForEvents(
      (events) =>
        events.filter((e) => e.type === NOTIFICATION_EVENT_TYPES.quotaFrozen).length === 2,
      '两家的冻结通知',
    );

    assert.equal(await pools.forceUnfreeze('claude-code'), true);
    await waitForEvents(
      (events) => events.some((e) => e.type === NOTIFICATION_EVENT_TYPES.quotaUnfrozen),
      'notification.quota.unfrozen',
    );

    const frozenPending = (await inbox.list()).filter(
      (i) => i.type === NOTIFICATION_EVENT_TYPES.quotaFrozen,
    );
    assert.deepEqual(
      frozenPending.map((i) => i.payload.vendor),
      ['codex'],
      '解冻 claude-code 只能清掉它自己那条；顺手清掉 codex 那条就是静默丢待办',
    );
    assert.equal(pools.poolSnapshot().find((s) => s.vendor === 'codex')!.frozen, true);
  });

  it('冻结-解冻多轮：新一轮的告警是新的一条，不会被上一轮的处理标记盖住', async () => {
    const pools = makePools();
    const firstReset = Math.floor(clock / 1000) + 60;
    await emitQuotaLimited({ exhausted: true, resetAtEpochSec: firstReset, reason: 'five_hour', detail: '', quota: null });
    await waitForEvents(
      (events) => events.some((e) => e.type === NOTIFICATION_EVENT_TYPES.quotaFrozen),
      '第一轮冻结通知',
    );
    await pools.releaseExpired(clock + 61_000);
    await waitForEvents(
      (events) => events.some((e) => e.type === NOTIFICATION_EVENT_TYPES.quotaUnfrozen),
      '第一轮解冻通知',
    );
    assert.ok(
      !(await inbox.list()).some((i) => i.type === NOTIFICATION_EVENT_TYPES.quotaFrozen),
      '第一轮的告警已收口',
    );

    // 第二轮：又耗尽了
    clock += 120_000;
    const secondReset = Math.floor(clock / 1000) + 60;
    await emitQuotaLimited({ exhausted: true, resetAtEpochSec: secondReset, reason: 'five_hour', detail: '', quota: null });
    await waitForEvents(
      (events) =>
        events.filter((e) => e.type === NOTIFICATION_EVENT_TYPES.quotaFrozen).length === 2,
      '第二轮冻结通知',
    );
    const pending = (await inbox.list()).filter(
      (i) => i.type === NOTIFICATION_EVENT_TYPES.quotaFrozen,
    );
    assert.equal(pending.length, 1, '新一轮的冻结必须重新出现在待处理列表里');
    assert.equal(pending[0]!.payload.resetAtEpochSec, secondReset);
    assert.equal(pools.poolSnapshot().find((s) => s.vendor === 'claude-code')!.frozen, true);
    assert.deepEqual(errors, [], '收口路径不该产生 onError');
  });

  it('AgentMonitor.sweep 每轮调 releaseExpired（唯一周期定时器纪律）', async () => {
    // 这条钉的是 monitor.ts 的挂点本身：池不持有定时器，解冻全靠 sweep 带到。
    // 用真 AgentMonitor（假监督者 + 真任务环境）而不是直接调 releaseExpired——
    // 否则"sweep 里忘了调"这一行改动没有任何测试会发现。
    const { createTaskTestEnv } = await import('../helpers/task-env.js');
    const { AgentMonitor } = await import('../../src/kernel/agents/monitor.js');
    const env = await createTaskTestEnv();
    try {
      // 池与监控器共用 env.eventLog：通知要落在同一个日志里才算链通
      const pools = new VendorPools({
        eventLog: env.eventLog,
        maxConcurrent: { 'claude-code': 3, codex: 2, kimi: 2 },
        capabilitiesOf: () => caps('events'),
        now: () => clock,
        onError: (error) => errors.push(error),
      });
      const detach = pools.attach();
      const monitor = new AgentMonitor({
        supervisor: {
          async get() {
            throw new Error('不该被调到');
          },
          async hasPendingMessages() {
            return false;
          },
          async reconcile() {
            return { repaired: [] };
          },
          async releaseStuckTurns() {
            return { released: [] };
          },
          async sleepIdleAgents() {
            return { slept: [] };
          },
        },
        taskService: env.taskService,
        eventLog: env.eventLog,
        quotaPools: pools,
        settings: { intervalMs: 0, taskAckTimeoutMs: 60_000, taskStallTimeoutMs: 300_000, maxNudges: 2 },
        now: () => clock,
      });

      const resetAtEpochSec = Math.floor(clock / 1000) + 60;
      await env.eventLog.append({
        type: AGENT_EVENT_TYPES.quotaLimited,
        actor: ACTOR_KERNEL,
        payload: { vendor: 'claude-code', exhausted: true, resetAtEpochSec, reason: 'five_hour', detail: '', quota: null },
      });
      // 等冻结通知真的落进 env 的日志（消费者的通知追加是异步的）
      {
        const deadline = Date.now() + 5000;
        for (;;) {
          const events = await env.eventLog.query({ limit: 1000 });
          if (events.some((e) => e.type === NOTIFICATION_EVENT_TYPES.quotaFrozen)) break;
          if (Date.now() > deadline) assert.fail('等待冻结通知超时');
          await new Promise((r) => setTimeout(r, 30));
        }
      }

      await monitor.sweep();
      assert.equal(pools.poolSnapshot().find((s) => s.vendor === 'claude-code')!.frozen, true, '没到点 sweep 也不解');

      clock += 61_000;
      await monitor.sweep();
      assert.equal(pools.poolSnapshot().find((s) => s.vendor === 'claude-code')!.frozen, false, 'sweep 把到期的池解冻');
      const events = await env.eventLog.query({ limit: 1000 });
      assert.ok(events.some((e) => e.type === NOTIFICATION_EVENT_TYPES.quotaUnfrozen), '解冻通知已落库');
      await monitor.stop();
      detach();
    } finally {
      await env.close();
    }
  });
});
