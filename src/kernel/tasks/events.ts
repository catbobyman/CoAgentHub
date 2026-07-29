/**
 * 任务域的内核事件类型（SPEC §7：新增语义加事件类型，不加表）。
 *
 * 命名沿用 `<域>.<对象>.<动作>`。任务线程 = 这些事件按 `task_id` 的投影，
 * `coagent watch task:<id>` 与 GUI 的 A 型时间流看的是同一批行。
 */
export const TASK_EVENT_TYPES = {
  created: 'task.lifecycle.created',
  /** 派单完成（原子化四步全成功）。payload 带 assignee 与任务目录 */
  delegated: 'task.lifecycle.delegated',
  /** 派单失败并已回滚。刻意入库：回滚把 DB 与目录清干净了，只有这条能说明发生过什么 */
  delegateFailed: 'task.lifecycle.delegate_failed',
  /** 每一次状态迁移都产生一条，payload: { from, to, trigger, note } */
  statusChanged: 'task.status.changed',
  /** Worker 提交结果，payload 带 result.md 解析出的结构化状态与摘要 */
  resultSubmitted: 'task.result.submitted',
  /** 任务线程里的一条消息（Worker 的进度播报、人的插话） */
  message: 'task.thread.message',

  /**
   * 内核把验收请求投给了派单方（SPEC §5 验收链自动）。
   *
   * 单独一条事件而不是只发消息：验收链卡住时，第一个要回答的问题是
   * "验收请求到底发出去没有"。只发消息的话，答案埋在 Agent 的事件流里，
   * 而任务线程上什么都看不见。
   */
  reviewRequested: 'task.review.requested',
  /** 派单方验收通过。任务标了"需人工验收"时它并不关单，只是背书 */
  reviewAccepted: 'task.review.accepted',
  /** 撤单（SPEC §10 cancel_task）。payload.notified 说明执行者是否收到了通知 */
  cancelled: 'task.lifecycle.cancelled',

  /**
   * 内核催办：定时器发现这个任务卡住了，构造带上下文的消息定向唤醒了执行者
   * （SPEC §7：周期监控内核化，无 Agent Heartbeat）。
   *
   * payload.delivered 必须如实：催办投不出去（Agent 已停用/异常）与"催了它不理"
   * 是两个完全不同的故障，后续该做的事也不同。
   */
  nudged: 'task.monitor.nudged',
} as const;

/**
 * 任务域产生的待办通知（SPEC §4：Inbox 是投影）。
 *
 * 一律以 `notification.` 开头——Inbox 按前缀投影，不逐个登记类型。
 */
export const NOTIFICATION_TASK_EVENT_TYPES = {
  /** 需人工验收的任务已提交，等你放行 */
  reviewRequired: 'notification.task.review_required',
  /** 任务卡住了，等你解除 */
  blocked: 'notification.task.blocked',
  /**
   * 验收请求没能送达派单方 —— 任务已提交却没有人在验收。
   *
   * 必须进收件箱：否则症状是任务安静地停在 submitted，而"停在 submitted"
   * 与"正在被验收"在任何视图里长得一模一样。
   */
  reviewUndeliverable: 'notification.task.review_undeliverable',
} as const;

/** Conversation 域（SPEC §4：一等线程对象）。 */
export const CONVERSATION_EVENT_TYPES = {
  created: 'conversation.lifecycle.created',
  message: 'conversation.thread.message',
  /** 对话物化成任务的那一刻（SPEC §4：开始执行时物化 Task） */
  taskMaterialized: 'conversation.lifecycle.task_materialized',
  /** 由该会话物化出来的任务关单了；人机频道据此知道"这件事结束了" */
  taskCompleted: 'conversation.lifecycle.task_completed',
  /**
   * 消息没能送达会话里的 Agent（如 Manager 的 CLI 起不来）。
   *
   * 与 task.lifecycle.delegate_failed 同款理由：会话已经建出来了、人也说了话，
   * 唯独没人收到——不留这条事件的话，人机频道看起来就只是"Manager 没理你"。
   */
  dispatchFailed: 'conversation.lifecycle.dispatch_failed',
} as const;

/**
 * 幂等调用的结果存根。
 *
 * 定义已上移到 kernel/events/idempotency.ts —— 08 号票的项目域要用同一份幂等实现，
 * 常量与实现分居两处迟早会分叉。这里保留再导出，任务域的既有引用不必跟着改。
 */
export { IDEMPOTENCY_EVENT_TYPE } from '../events/idempotency.js';
