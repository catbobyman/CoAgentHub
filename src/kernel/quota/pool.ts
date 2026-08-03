import { CoagentError } from '../../shared/errors.js';
import type { EventLog } from '../events/event-log.js';
import type { KernelEvent } from '../events/types.js';
import { ACTOR_KERNEL } from '../events/types.js';
import { VENDOR_IDS, type AdapterCapabilities, type RateLimitQuota, type VendorId } from '../adapters/types.js';
import { AGENT_EVENT_TYPES, NOTIFICATION_EVENT_TYPES } from '../agents/events.js';
import { InboxProjection } from '../inbox/projection.js';

/**
 * 厂商分池与额度冻结（11 号票阶段一；SPEC §2 约束 2、§6："并发与额度：按厂商分池"）。
 *
 * ## 为什么是一个独立域，而不是 agents/ 下的一个文件
 *
 * 额度是**按厂商**的，不是按 Agent 的：同一家 CLI 的所有 Agent 共享同一个订阅账号的
 * 5h 窗口与周上限（SPEC §2 约束 2），冻结的是"这家厂商还能不能派"，与任何一个
 * Agent 的生命周期无关。放进 agents/ 会诱导后来人把池状态挂到 AgentRecord 上——
 * 那就把"账号级的事实"拆成了"实例级的状态"，两个 Worker 各冻各的，总额度照样超。
 *
 * ## 阶段一 / 阶段二的边界（改这个文件之前先看清自己在哪一阶段）
 *
 * 阶段一（本文件 + 阶段二已接线的部分）：
 *   - per-vendor 池状态与并发上限的**数据结构**；
 *   - 冻结消费者：订阅 `agent.quota.limited`，`exhausted === true` 冻结该厂商池并通知人；
 *   - 解冻：`releaseExpired(now)` 由 AgentMonitor.sweep 每轮调用（唯一周期定时器纪律，
 *     见 agents/monitor.ts 顶部），到点解冻并通知人；
 *   - {@link VendorPoolGate} 的完整实现。计数接线已落在阶段二的两路消费侧：
 *     supervisor 回合并发门控（tryAcquireTurn / releaseTurn / adjustPending）
 *     与 taskService 派单冻结闸（assertDispatchAllowed）。
 *
 * ## 池状态刻意只在内存里
 *
 * 冻结态不进数据库：内核重启后内存归零，而"这家厂商额度耗尽"这件事本身也是会过期的
 * ——重启之后最保守且最省事的做法是当作没冻过，让厂商自己的 rate_limit 播报在
 * 第一个回合重新告知。真要持久化，就得回答"重启时 resetAt 已过期的冻结记录算不算数"
 * 这类问题，而答案永远是"重新问厂商最准"。代价是重启后、第一条播报前有一个
 * 不冻结的窗口——它由厂商自己的拒绝兜底（回合失败、重试、通知人），不是静默失效。
 */

/**
 * 派单/回合路径面对的门面（11 号票阶段二两路并行的**既定签名**，原有四法一字不改；
 * 阶段二只追加了 {@link VendorPoolGate.adjustPending} 这一个排队计数口）。
 *
 * 阶段一由 {@link VendorPools} 实现并挂在 RunningKernel 上；supervisor 与 taskService
 * 在阶段二各自拿这个接口做门控，谁都不认识池的内部状态。
 */
export interface VendorPoolGate {
  /** 冻结 → CoagentError quota_frozen，details 带 vendor / resetAtEpochSec / reason。 */
  assertDispatchAllowed(vendor: VendorId): void;
  /** 超并发 → false（调用方排队）；冻结 → false。拿到 true 才算占了一个在跑回合位。 */
  tryAcquireTurn(vendor: VendorId): boolean;
  /**
   * 回合结束释放一个位。不返回值（11 号票评审收成 void）：等位者台账在
   * supervisor 一侧且按 vendor 索引，"谁被释放了"调用方自己知道，冲队列
   * 直接冲被释放的那个 vendor——池再报一遍是一份没人消费的第二真相。
   */
  releaseTurn(vendor: VendorId): void;
  /**
   * 排队计数调整口（阶段二 supervisor 接线用）。pending 只进通知与快照，不参与
   * 门控判定——它是给人看的"压了多少单"，不是给内核看的闸门。计数必须正负相抵：
   * 同一条排队消息只许 +1 一次、-1 一次，不然快照会撒谎。
   */
  adjustPending(vendor: VendorId, delta: number): void;
  /** 全部厂商池的当下快照（status 汇报、GUI 检查器用）。 */
  poolSnapshot(): ReadonlyArray<{
    vendor: VendorId;
    maxConcurrent: number;
    inFlight: number;
    pending: number;
    frozen: boolean;
    resetAtEpochSec: number | null;
  }>;
}

/** 一个厂商池的全部状态。 */
interface VendorPoolState {
  readonly maxConcurrent: number;
  /** 在跑回合数。阶段一只维护数据结构，计数接线是阶段二的。 */
  inFlight: number;
  /**
   * 排队中的派单/回合数。阶段一同样只预留：还没有人排队，但冻结/解冻通知要带上
   * 这个数字——"冻住时压着 3 单"与"冻住时闲着"对人的含义完全不同。
   */
  pending: number;
  /** 冻结发生的时刻（epoch ms）；null = 未冻结。 */
  frozenAtMs: number | null;
  /** 厂商给出的窗口重置时刻（epoch 秒）；null = 未知，见 releaseExpired 的说明。 */
  resetAtEpochSec: number | null;
  /** 冻结原因分类（厂商原样：five_hour / rate_limit / …）。 */
  freezeReason: string | null;
  /** 最近一次额度播报的结构化快照（exhausted === false 的周期播报也会更新它）。 */
  lastQuota: RateLimitQuota | null;
  /** 最近一次额度播报（无论 exhausted 真假）的内核收到时刻（epoch ms）。 */
  lastQuotaAtMs: number | null;
}

export interface VendorPoolsOptions {
  eventLog: EventLog;
  /** 各家并发上限（在跑回合数），来自 shared/config.ts 的 maxConcurrentTurns。 */
  maxConcurrent: Record<VendorId, number>;
  /**
   * 能力矩阵取自适配器自己的声明，不在这里另抄一份"哪家有额度信号"——
   * 与 daemon 里 approvalGate 的 capabilitiesOf 同款理由：两处各写一份迟早分叉。
   */
  capabilitiesOf: (vendor: VendorId) => AdapterCapabilities;
  onLog?: (message: string) => void;
  onError?: (error: unknown) => void;
  /** 注入时钟（epoch ms），测试用。 */
  now?: () => number;
}

export class VendorPools implements VendorPoolGate {
  private readonly pools = new Map<VendorId, VendorPoolState>();
  private detach: (() => void) | null = null;
  /**
   * 收件箱投影。解冻时要回头把自己那条冻结告警标成已处理——**只读投影 + 追加标记**，
   * 池不因此获得任何改事件的能力（SPEC §4：Inbox 是投影不是真相源）。
   * 在构造体里建而不是字段初始化式：字段初始化式跑在参数属性赋值之前，`this.options` 还没有。
   */
  private readonly inbox: InboxProjection;

  constructor(private readonly options: VendorPoolsOptions) {
    this.inbox = new InboxProjection(options.eventLog);
    for (const vendor of VENDOR_IDS) {
      const maxConcurrent = options.maxConcurrent[vendor];
      // 上限为 0 等于永久停派——那必须是装配期就炸的配置错误，而不是一个
      // 运行时"恰好永远排不上"的静默状态（红线：设了没生效且不报错）。
      if (!Number.isInteger(maxConcurrent) || maxConcurrent <= 0) {
        throw new CoagentError(
          'invalid_request',
          `厂商 ${vendor} 的并发上限必须是正整数，实得 ${String(maxConcurrent)}`,
          { details: { vendor, maxConcurrent } },
        );
      }
      this.pools.set(vendor, {
        maxConcurrent,
        inFlight: 0,
        pending: 0,
        frozenAtMs: null,
        resetAtEpochSec: null,
        freezeReason: null,
        lastQuota: null,
        lastQuotaAtMs: null,
      });
    }
  }

  private get now(): number {
    return (this.options.now ?? Date.now)();
  }

  private poolOf(vendor: VendorId): VendorPoolState {
    // constructor 把 VENDOR_IDS 全部登记了，这里拿不到只能是调用方绕过了类型
    const pool = this.pools.get(vendor);
    if (pool === undefined) {
      throw new CoagentError('invalid_request', `未知厂商 "${vendor}"`, { details: { vendor } });
    }
    return pool;
  }

  // -------------------------------------------------------------------------
  // 冻结消费者：订阅 eventLog 的 agent.quota.limited
  // -------------------------------------------------------------------------

  /**
   * 订阅事件日志，返回退订函数。
   *
   * 重复 attach 会抛错而不是悄悄订两份——两份订阅意味着同一条耗尽事件冻结两次、
   * 通知发两遍，而"重复冻结幂等"这条保证就是被这么撕开的。
   */
  attach(): () => void {
    if (this.detach !== null) {
      throw new CoagentError('conflict', '厂商池已经订阅了事件日志，不能重复 attach()');
    }
    const unsubscribe = this.options.eventLog.subscribe((event) => {
      if (event.type !== AGENT_EVENT_TYPES.quotaLimited) return;
      // 订阅者是同步扇出（见 EventLog.emit），追加通知是异步的——挂起它并把失败
      // 如实报给 onError。通知写不进去不等于池不该冻：冻结状态已经在内存里生效，
      // 丢的只是收件箱里那一条，onError 会留下痕迹。
      void this.onQuotaLimited(event).catch((error) => this.options.onError?.(error));
    });
    this.detach = () => {
      unsubscribe();
      this.detach = null;
    };
    return this.detach;
  }

  /**
   * 一条 `agent.quota.limited` 事件的处置。
   *
   * payload 的形状由 agents/events.ts 的 toKernelEventInput 保证（vendor / exhausted /
   * resetAtEpochSec / quota），但事件日志是持久存储、读写可能跨版本——**字段漂移
   * 一律如实记 onError 后返回，绝不猜**（RATE_LIMIT_UNPARSED 哨兵同一条纪律：
   * 猜一个 exhausted 等于在"平台看不懂厂商"与"厂商额度耗尽"之间掷硬币）。
   */
  private async onQuotaLimited(event: KernelEvent): Promise<void> {
    const payload = event.payload;
    const vendor = payload.vendor;
    if (typeof vendor !== 'string' || !(VENDOR_IDS as readonly string[]).includes(vendor)) {
      this.options.onError?.(
        new CoagentError('internal', `agent.quota.limited 事件的 vendor 字段无法识别：${String(vendor)}`, {
          details: { eventId: event.id, vendor },
        }),
      );
      return;
    }
    const exhausted = payload.exhausted;
    if (typeof exhausted !== 'boolean') {
      this.options.onError?.(
        new CoagentError('internal', `agent.quota.limited 事件缺少 exhausted 布尔字段（厂商可能改了形状）`, {
          details: { eventId: event.id, vendor, exhausted },
        }),
      );
      return;
    }
    // resetAtEpochSec 只接受 number / null / undefined；其他类型（字符串数字之类）
    // 如实报字段漂移并按"未知"处置——unknown 的语义本来就是 null，这不叫猜。
    const rawReset = payload.resetAtEpochSec;
    let resetAtEpochSec: number | null = null;
    if (typeof rawReset === 'number' && Number.isFinite(rawReset)) {
      resetAtEpochSec = rawReset;
    } else if (rawReset !== null && rawReset !== undefined) {
      this.options.onError?.(
        new CoagentError('internal', `agent.quota.limited 事件的 resetAtEpochSec 不是数字：${String(rawReset)}`, {
          details: { eventId: event.id, vendor, resetAtEpochSec: rawReset },
        }),
      );
    }

    const pool = this.poolOf(vendor as VendorId);
    pool.lastQuotaAtMs = this.now;
    if (payload.quota !== null && typeof payload.quota === 'object') {
      pool.lastQuota = payload.quota as RateLimitQuota;
    }

    // 周期播报（exhausted === false，含 RATE_LIMIT_UNPARSED 哨兵）：只更新配额快照。
    // 该不该停派一律看 exhausted——绝大多数播报是"一切正常"（见 adapters/types.ts
    // rate_limit 事件的说明），在这里冻结等于额度充足时集体停派。
    if (!exhausted) return;

    // 能力位 rateLimitSignal === 'none' 的厂商**不自动冻结**：它根本没有可编程的额度
    // 信号，这条 exhausted 事件要么是别的路径（退出码探测）误报，要么是字段漂移。
    // 这类厂商的冻结只能靠人工，或等阶段二的保守回退（连续失败兜底）——
    // 这里自动冻上等于替一个没有信号的厂商宣布"它说不行了"，而它没有说过。
    if (this.options.capabilitiesOf(vendor as VendorId).rateLimitSignal === 'none') {
      this.options.onLog?.(
        `厂商 ${vendor} 声明无额度信号（rateLimitSignal = none），忽略 exhausted 事件，不自动冻结。`,
      );
      return;
    }

    await this.freeze(vendor as VendorId, {
      resetAtEpochSec,
      reason: typeof payload.reason === 'string' ? payload.reason : 'rate_limit',
      detail: typeof payload.detail === 'string' ? payload.detail : '',
    });
  }

  /**
   * 冻结一个厂商池：停派 + 通知人 + 记录重置时间。
   *
   * **重复冻结幂等**：已冻的池不重复发通知（窗口期内的每一条回合播报都是
   * exhausted，不幂等的话收件箱会被同一件事刷爆），只把 resetAtEpochSec 更新成
   * 新值——且只有新值非 null 才更新：用"未知"盖掉一个已知的解冻时刻，会让一个
   * 本来能自动解冻的池变成永远等人来捞。
   */
  private async freeze(
    vendor: VendorId,
    info: { resetAtEpochSec: number | null; reason: string; detail: string },
  ): Promise<void> {
    const pool = this.poolOf(vendor);
    if (pool.frozenAtMs !== null) {
      if (info.resetAtEpochSec !== null) pool.resetAtEpochSec = info.resetAtEpochSec;
      return;
    }
    pool.frozenAtMs = this.now;
    pool.resetAtEpochSec = info.resetAtEpochSec;
    pool.freezeReason = info.reason;

    const resetText =
      info.resetAtEpochSec !== null
        ? `窗口重置时间：${new Date(info.resetAtEpochSec * 1000).toISOString()}，到点内核自动解冻。`
        : '厂商未给出重置时间，内核**不会**自动解冻。';
    await this.options.eventLog.append({
      type: NOTIFICATION_EVENT_TYPES.quotaFrozen,
      actor: ACTOR_KERNEL,
      payload: {
        needsHuman: true,
        severity: 'warn',
        vendor,
        reason: info.reason,
        resetAtEpochSec: info.resetAtEpochSec,
        pending: pool.pending,
        title: `厂商池已冻结：${vendor} 额度耗尽（${info.reason}）`,
        detail:
          `${vendor} 报告额度耗尽，该厂商池已停派（其他厂商池不受影响）。` +
          `${info.detail ? `厂商说明：${info.detail}。` : ''}${resetText}` +
          `当前该池压着 ${pool.pending} 个排队派单/回合。`,
        hint:
          info.resetAtEpochSec !== null
            ? '到点自动解冻并恢复排队中的派单，无需操作；想提前恢复请先确认厂商侧额度已恢复，' +
              `然后人工解冻：POST /api/quota/pools/${vendor}/unfreeze（带内核令牌）。`
            : '确认厂商侧额度恢复后人工解冻：' +
              `POST /api/quota/pools/${vendor}/unfreeze（带内核令牌）。`,
      },
    });
    this.options.onLog?.(`厂商池已冻结：${vendor}（${info.reason}）。${resetText}`);
  }

  // -------------------------------------------------------------------------
  // 解冻：由 AgentMonitor.sweep 每轮调用（唯一周期定时器纪律）
  // -------------------------------------------------------------------------

  /**
   * 到点解冻。不返回值（11 号票评审收成 void）：解冻后冲等位者走
   * `quota.unfrozen` 事件订阅（supervisor 构造函数），返回值曾是没人消费的
   * 第二份真相。
   *
   * **resetAt 未知（null）的冻结不自动解**：那不是"马上就好"，是"厂商没说什么时候
   * 好"——按一个保守拍脑袋的时长解冻，等于在厂商仍然拒绝时恢复派单，烧一串
   * 必然失败的回合。这类冻结只能靠人工（forceUnfreeze）或阶段二的保守回退。
   */
  async releaseExpired(nowMs: number = this.now): Promise<void> {
    for (const [vendor, pool] of this.pools) {
      if (pool.frozenAtMs === null || pool.resetAtEpochSec === null) continue;
      if (pool.resetAtEpochSec * 1000 > nowMs) continue;
      await this.unfreeze(vendor, `窗口重置时间已到（${new Date(pool.resetAtEpochSec * 1000).toISOString()}）`);
    }
  }

  /**
   * 人工解冻（resetAt 未知的冻结唯一的出路），经 REST 暴露：
   * `POST /api/quota/pools/:vendor/unfreeze`。返回 false 表示该池本来就没冻着。
   */
  async forceUnfreeze(vendor: VendorId): Promise<boolean> {
    const pool = this.poolOf(vendor);
    if (pool.frozenAtMs === null) return false;
    await this.unfreeze(vendor, '人工解冻');
    return true;
  }

  private async unfreeze(vendor: VendorId, cause: string): Promise<void> {
    const pool = this.poolOf(vendor);
    const resetAtEpochSec = pool.resetAtEpochSec;
    pool.frozenAtMs = null;
    pool.resetAtEpochSec = null;
    pool.freezeReason = null;
    await this.options.eventLog.append({
      type: NOTIFICATION_EVENT_TYPES.quotaUnfrozen,
      actor: ACTOR_KERNEL,
      payload: {
        needsHuman: false,
        severity: 'info',
        vendor,
        resetAtEpochSec,
        pending: pool.pending,
        title: `厂商池已解冻：${vendor}`,
        detail:
          `${vendor} 池恢复派单（${cause}）。` +
          `该池压着 ${pool.pending} 个排队派单/回合，将随调度恢复。`,
        hint: null,
      },
    });
    await this.resolveFrozenNotifications(vendor, cause);
    this.options.onLog?.(`厂商池已解冻：${vendor}（${cause}），排队 ${pool.pending} 个。`);
  }

  /**
   * 解冻时把该厂商此前那条（些）尚未处理的 `notification.quota.frozen` 标成已处理。
   *
   * **不这么做，冻结告警就是永久垃圾**：它没有 approve/reject 语义（背后没有任务），
   * 也不在 dismiss 的开放范围内（那只对 `notification.observer.*`），于是人在收件箱里
   * 永远清不掉一条早就自动解冻了的告警——正是 projects/events.ts 顶部点破的
   * "发了没人能 resolve，那比不发更糟"。
   *
   * 三点纪律：
   *   - **原始事件保留**（SPEC §4），只追加 `notification.item.resolved` 指回它；
   *   - 只 resolve **尚未处理**的那些：同一厂商会冻结-解冻多轮，历史上已经处理过的
   *     不该被再标一次（`inbox-resolve:<id>` 幂等键也兜着这一层）；
   *   - **按 vendor 过滤**：解冻 codex 不能顺手把 kimi 那条还冻着的告警清掉——
   *     那才是真正的静默丢待办。
   *
   * 失败**不吞**：这里不 catch，异常照原样冒给调用方（人工解冻走 REST 报错，
   * 到点解冻走 monitor.sweep 的 onError）。冻结告警清不掉却一声不响，
   * 与它从来没被清过在现场是一模一样的。
   */
  private async resolveFrozenNotifications(vendor: VendorId, cause: string): Promise<void> {
    const pending = await this.inbox.pendingOfType(NOTIFICATION_EVENT_TYPES.quotaFrozen);
    for (const item of pending) {
      if (item.payload.vendor !== vendor) continue;
      await this.inbox.resolve({
        item,
        action: 'unfrozen',
        actor: ACTOR_KERNEL,
        note: `厂商池已解冻（${cause}）`,
      });
    }
  }

  // -------------------------------------------------------------------------
  // VendorPoolGate（阶段二的暴露缝，签名既定）
  // -------------------------------------------------------------------------

  assertDispatchAllowed(vendor: VendorId): void {
    const pool = this.poolOf(vendor);
    if (pool.frozenAtMs === null) return;
    const resetText =
      pool.resetAtEpochSec !== null
        ? `预计 ${new Date(pool.resetAtEpochSec * 1000).toISOString()} 自动解冻`
        : `重置时间未知，需人工解冻（POST /api/quota/pools/${vendor}/unfreeze）`;
    throw new CoagentError(
      'quota_frozen',
      `厂商 ${vendor} 的额度池处于冻结态（${pool.freezeReason ?? 'rate_limit'}），派单已暂停。${resetText}。`,
      {
        details: {
          vendor,
          reason: pool.freezeReason,
          resetAtEpochSec: pool.resetAtEpochSec,
          frozenAt: new Date(pool.frozenAtMs).toISOString(),
          pending: pool.pending,
        },
      },
    );
  }

  tryAcquireTurn(vendor: VendorId): boolean {
    const pool = this.poolOf(vendor);
    if (pool.frozenAtMs !== null) return false;
    if (pool.inFlight >= pool.maxConcurrent) return false;
    pool.inFlight += 1;
    return true;
  }

  releaseTurn(vendor: VendorId): void {
    const pool = this.poolOf(vendor);
    if (pool.inFlight > 0) pool.inFlight -= 1;
  }

  /**
   * 排队计数调整口（supervisor 回合并发门控接线处）。pending 只进通知与快照，
   * 不参与门控判定——它是给人看的"压了多少单"，不是给内核看的闸门。
   */
  adjustPending(vendor: VendorId, delta: number): void {
    const pool = this.poolOf(vendor);
    pool.pending = Math.max(0, pool.pending + delta);
  }

  poolSnapshot(): ReadonlyArray<{
    vendor: VendorId;
    maxConcurrent: number;
    inFlight: number;
    pending: number;
    frozen: boolean;
    resetAtEpochSec: number | null;
  }> {
    return [...this.pools.entries()].map(([vendor, pool]) => ({
      vendor,
      maxConcurrent: pool.maxConcurrent,
      inFlight: pool.inFlight,
      pending: pool.pending,
      frozen: pool.frozenAtMs !== null,
      resetAtEpochSec: pool.resetAtEpochSec,
    }));
  }
}
