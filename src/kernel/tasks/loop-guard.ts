/**
 * 防循环三段式的纯判断（21 号票；设计推演 §3.4、§4.6）。
 *
 * ## 三段各拦一种失败，缺一不可
 *
 * - **因果链 TTL**（`maxChainDepth`）：单次因果级联——A 的消息唤醒 B，B 因此发的
 *   消息深度 +1，到顶不再投递。拦的是"一次级联在单个预算窗口内烧掉大量额度"。
 * - **无进展预算**（`maxNoProgressMessages`）：per-任务连续计数，只被状态推进重置
 *   （比 TTL 的重置条件更窄——人发起的消息也会重开 TTL，但不清空预算）。拦的是
 *   "每次都在 TTL 内停下、靠状态推进反复重开新链，任务却始终不动"的慢速振荡。
 * - **熔断升级**：撞上任一上限时不静默丢弃——调用方（tasks/service.ts）据此转人，
 *   事件里写明是哪条限制、当时的链深/计数。
 *
 * ## 为什么是纯函数
 *
 * 与 spaces/reachability.ts 同款理由：这里只做比较判断，两个计数值由调用方
 * 经数据库原子自增（`TaskStore.bumpLoopCounters`）算出来再传进来。防循环的测试
 * 因此不必连着数据库——纯函数的分支覆盖用普通单测就能穷举。
 *
 * ## 严禁用带 limit 的列表数
 *
 * 本项目栽过四次（提交 b432014）：拿一个带 limit 的列表去"遍历"或"计数"，
 * 超过 limit 之后数字会静静地停住，而且看不出它在说谎。所以链深与无进展计数
 * **不是**靠扫事件日志数出来的，而是 `tasks` 表上两个由 SQL `= 列 + 1` 原子自增的
 * 整数列（`TaskStore.bumpLoopCounters`），任何状态推进都会把它们清零
 * （`TaskStore.transition`），人发起的消息额外清零链深（`TaskStore.resetChainDepth`）。
 */

export interface LoopGuardSettings {
  /**
   * 因果链 TTL：连续多少条 Agent 间投递消息（request/escalate）算一条未重置的因果链。
   *
   * 默认 6：一次"提问 → 回答"是两跳，6 等于**三个完整来回**的澄清。三个来回还没
   * 收敛，基本可断定不是在澄清而是在打转（量级参考 10 号票催办上限 `maxNudges`
   * 默认 2——催办是纯开销所以上限小，这里是真协作，放宽到三倍）。
   */
  maxChainDepth: number;
  /**
   * 无进展预算：同一任务连续多少条投递消息没有任何状态推进就转人。
   *
   * **必须明显大于 `maxChainDepth`**，否则预算会先撞上、TTL 那一段永远走不到，
   * 等于白写。同时要小到"一晚上跑飞"时能兜住。默认 20。
   */
  maxNoProgressMessages: number;
}

/** 两个上限的默认值。真正生效的值来自 shared/config.ts（可配置，见其注释）。 */
export const DEFAULT_LOOP_GUARD_SETTINGS: LoopGuardSettings = {
  maxChainDepth: 6,
  maxNoProgressMessages: 20,
};

/** 熔断触发的两种情形，与 {@link UndeliveredReason} 的前两档一一对应。 */
export type LoopBreach = 'chain_ttl' | 'no_progress_budget';

/** 自增之后的计数快照（由 `TaskStore.bumpLoopCounters` 原子返回）。 */
export interface LoopGuardCounts {
  chainDepth: number;
  noProgressCount: number;
}

export type LoopGuardVerdict =
  | { tripped: false }
  | { tripped: true; breach: LoopBreach; counts: LoopGuardCounts };

/**
 * 判定这一次投递是否撞上任一上限。**入参已经是自增之后的计数**——这里只做比较。
 *
 * **TTL 先判、预算后判**：同时撞上时报 TTL，因为它更接近根因。链深说明这条消息
 * 正处在一次失控的往返里；预算用尽只说明"慢速振荡"，人拿到"链深到顶"比拿到
 * "预算用尽"更容易看出是谁在跟谁打转（推演 §4.6）。
 */
export function evaluateLoopGuard(
  counts: LoopGuardCounts,
  settings: LoopGuardSettings = DEFAULT_LOOP_GUARD_SETTINGS,
): LoopGuardVerdict {
  if (counts.chainDepth > settings.maxChainDepth) {
    return { tripped: true, breach: 'chain_ttl', counts };
  }
  if (counts.noProgressCount > settings.maxNoProgressMessages) {
    return { tripped: true, breach: 'no_progress_budget', counts };
  }
  return { tripped: false };
}

/**
 * 因果链的"对话对象"键：把参与这一跳投递的两个 Agent id 收敛成一个与顺序
 * 无关的字符串。
 *
 * ## 为什么需要它——链深不能按任务整体池化
 *
 * 无进展预算按票面定案就是 per-任务（"per-任务连续计数"，字面明确），但因果链
 * TTL 描述的是**一条因果链**："消息带链深度，被消息唤醒后发出的消息深度递增"。
 * 同一任务上"我问 A"与"我问 B"是两条互不相关的链，不该共享同一个计数——
 * 否则 Worker 依次问几个不相关的人一句话（正常的并行协作，不是打转）就会被
 * 错记成一条越来越深的链，无端逼近熔断（假阳性），而这恰恰是因果链 TTL
 * 要避免误伤的那类正常协作（见迁移 008_message_loop_guard 的说明）。
 *
 * A 问 B 与 B 答 A 必须落在同一个键上，这样"一来一回"才被认成同一条链；
 * 换一个不相关的对象，键就不同，链深从 1 重新算起（`TaskStore.bumpLoopCounters`
 * 据此判断"上一次记的是不是同一对"）。
 *
 * ## 承认的局限
 *
 * 三方及以上同时互相打转的极端情形（A↔B 与 A↔C 同时交替进行，两条链都在真的
 * 打转）没有被这一层单独兜住——每次换对象都会把链深重置到 1。`no_progress_count`
 * 是它的后备防线：那个计数按任务整体池化、不受对象是谁影响，这类极端情形迟早
 * 会撞上无进展预算。
 */
export function chainPeerKey(a: string, b: string): string {
  return [a, b].sort().join('|');
}
