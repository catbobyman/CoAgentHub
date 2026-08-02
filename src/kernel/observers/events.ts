/**
 * 内核观察者的事件类型（09 号票；SPEC §8.5、§8.2）。
 *
 * ## 为什么分成两族
 *
 * `observer.*` 进时间流，`notification.observer.*` 进收件箱（Inbox 是
 * `notification.*` 的投影，见 kernel/inbox/projection.ts）。分界线是
 * **"这条警告会不会自愈"**：
 *
 * - DAG 那几类是**活文档的常态噪音**。Leader 刚写下五个节点还没派单，
 *   "标记与任务状态不符"当场就成立；它下一回合派完单就自愈了。这种东西堆进
 *   收件箱会把真正要人处理的事淹掉——收件箱的价值全在于"里面每一条都要你做点
 *   什么"，掺进自愈噪音，人就整个不看它了。
 * - 越权写不一样：Worker 改了 spec.md，需求文档已经脏了，它不会自己变回去。
 *   人必须知道并决定怎么办。而且 `prompts/protocol.ts` 已经对模型许过诺——
 *   "内核会监视目录，越权写入会产生警告事件并出现在人的收件箱里"。
 *
 * 命名照 `<域>.<对象>.<动作>` 三段（GUI 时间流按域分组渲染）。
 */
export const OBSERVER_EVENT_TYPES = {
  /**
   * plan.md 内容变了、内核重解析了一遍。payload 带节点数与哈希。
   *
   * 存在的理由是 GUI：项目图要知道什么时候该重新拉一次 DAG。没有这条的话，
   * 前端只能轮询，或者干脆显示一张永远停在打开那一刻的图。
   */
  planParsed: 'observer.plan.parsed',
  /** 环依赖（顾问式，不拦截）。**每个环一条事件**，payload.cycle 是这个环的成员 */
  cycleDetected: 'observer.plan.cycle_detected',
  /**
   * 依赖坏了：指向不存在的节点，或依赖自己。
   *
   * SPEC §8.5 只举了三类警告，这是第四类。加它的理由是后果与环依赖**完全一样**
   * ——节点永远等不到就绪——而"坏依赖"恰恰比环常见得多（打错一个字母就是）。
   * 归进环依赖里的话，一次手滑会被描述成图论问题，读的人要顺着环的说明找半天。
   */
  brokenDependency: 'observer.plan.broken_dependency',
  /** 节点标记与它那一单的任务状态不符（顾问式，不拦截） */
  nodeStatusDrift: 'observer.plan.node_status_drift',
  /**
   * 依赖未就绪就派单。
   *
   * 非 strict 项目：发完这条照样派（SPEC §8.5「警告不拦截」）。
   * strict 项目：也发这条，然后拦。**拦截前必须先留痕**——只报错不留痕的话，
   * 时间流里看不到"有人试过越过依赖派单"，而那正是人调 strict 时想看的东西。
   */
  dependencyNotReady: 'observer.plan.dependency_not_ready',
} as const;

/**
 * 要人处置的观察结果。**只有这一族允许 `inbox dismiss`**
 * （见 kernel/inbox/projection.ts 与 api/task-routes.ts 的说明）。
 */
export const OBSERVER_NOTIFICATION_TYPES = {
  /** 越权写任务目录（SPEC §8.2：约定 + 观察者警告，不阻止写入） */
  ownershipViolation: 'notification.observer.ownership_violation',
} as const;

/** `notification.observer.` 前缀——dismiss 的准入判据只写这一处。 */
export const OBSERVER_NOTIFICATION_PREFIX = 'notification.observer.';
