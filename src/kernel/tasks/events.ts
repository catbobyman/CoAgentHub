/**
 * 任务域的内核事件类型（SPEC §7：新增语义加事件类型，不加表）。
 *
 * 命名沿用 `<域>.<对象>.<动作>`。任务线程 = 这些事件按 `task_id` 的投影，
 * `coagent watch task:<id>` 与 GUI 的 A 型时间流看的是同一批行。
 */
export const TASK_EVENT_TYPES = {
  created: 'task.lifecycle.created',
  /** 未指派任务创建失败；payload.rolledBack / cleanupErrors 如实记录补偿结果。 */
  createFailed: 'task.lifecycle.create_failed',
  /** 派单完成（原子化四步全成功）。payload 带 assignee 与任务目录 */
  delegated: 'task.lifecycle.delegated',
  /** 派单失败。payload.rolledBack / cleanupErrors 区分“已清干净”与“仍有孤儿”。 */
  delegateFailed: 'task.lifecycle.delegate_failed',
  /** 每一次状态迁移都产生一条，payload: { from, to, trigger, note } */
  statusChanged: 'task.status.changed',
  /** 线程空间同步失败后，任务行已恢复到迁移前快照。 */
  statusSpaceSyncRolledBack: 'task.status.space_sync_rolled_back',
  /** Worker 提交结果，payload 带 result.md 解析出的结构化状态与摘要 */
  resultSubmitted: 'task.result.submitted',
  /**
   * delegate 为编码任务建好 worktree（07 号票）。payload.worktrees 是数组，
   * 每项带 repoName / repoPath / worktreePath / branch / **实际用的 base** 与
   * baseCommit（裁决点 7：起点不许静默）/ reused（幂等复用还是新建）。
   */
  worktreeCreated: 'task.worktree.created',
  /**
   * submit_task 时工作区不干净（07 号票；设计 §七"提交干净度"）：
   * **不阻断提交**，但该 worktree 的清理档自动降级 keep，本事件就是那句
   * "为什么留着"的如实记录。payload: repoName / worktreePath / detail /
   * previousPolicy / downgradedTo。
   */
  worktreeDowngraded: 'task.worktree.downgraded',
  /**
   * 任务落定（验收关单 / 撤单）时按台账档位清理了一个 worktree（07 号票；
   * 票面"任务结束按策略清理"）。payload: trigger（accept|cancel）/ repoName /
   * worktreePath / branch / policy（**实际执行**的档位）/ removed / archivePath /
   * downgraded / downgradeReason / headCommit。清理途中因脏降级 keep 的，
   * downgraded + downgradeReason 就是那句"为什么留着"的如实记录。
   */
  worktreeCleaned: 'task.worktree.cleaned',
  /**
   * 任务落定时的 worktree 清理失败（07 号票）。**不阻断关单/撤单**——任务本身
   * 已成功/已取消；但现场没清掉必须可见：台账记 cleanup_failed，本条是事件面的
   * 同款记录。payload: trigger / repoName / worktreePath / policy / error。
   */
  worktreeCleanupFailed: 'task.worktree.cleanup_failed',
  /**
   * 改派移交前的 worktree 健康复核发现问题（07 号票；设计 §八"先确认旧
   * worktree 没被别的进程占着再移交"的最小如实版本）。**不阻断改派**——
   * 结构性隔离仍在，但不健康必须可见。payload: repoName / worktreePath /
   * branch / problems。进程占用本身在 Windows 上没有可靠只读判据，见票文件
   * 已知限制。
   */
  worktreeHandoffUnhealthy: 'task.worktree.handoff_unhealthy',
  /** 任务线程里的一条消息（Worker 的进度播报、人的插话） */
  message: 'task.thread.message',
  /**
   * 一条 `request` / `escalate` 消息没能投到它原定的收件人（21 号票）。
   *
   * 与 `message` 分开成两条事件，而不是把投递结果塞进同一条 payload：`message`
   * 在事件落库那一刻就已经写定（"事件先落库，再投递"，顺序不能反），
   * 而投递结果要等落库之后才知道——事件是追加型的，不能回头改。
   *
   * payload: { kind, to, requestType, reason, undeliveredReason, detail,
   *            chainDepth?, noProgressCount? }。四种 `undeliveredReason`
   * （chain_ttl / no_progress_budget / escalated_to_human / recipient_undeliverable）
   * 穷举于 tasks/types.ts 的 UndeliveredReason，这条事件是它们**共同**的可见落点——
   * 不管调用方最终收到的是一个错误还是一句"已转人"，线程里都留得下这一条。
   */
  messageUndelivered: 'task.thread.message_undelivered',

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
  /** 普通暂停已生效。payload.notified 说明执行者是否收到了协作式暂停通知 */
  paused: 'task.lifecycle.paused',
  /** 协作式暂停通知失败，任务与线程已恢复到暂停前。 */
  pauseRolledBack: 'task.lifecycle.pause_rolled_back',
  /** 改派权威提交；payload 保留新旧执行者以及通知状态（通知完成另记事件）。 */
  reassigned: 'task.lifecycle.reassigned',
  /** 改派权威落库后，旧 Worker 停手与新 Worker 接手通知已全部投递。 */
  reassignNotificationsCompleted: 'task.lifecycle.reassign_notifications_completed',
  /** 改派投递/成员同步失败后的补偿回滚；payload 保留新旧执行者与原因。
   *
   * 读取契约：reassigned 若带 notificationState:'pending'，其后只会二选一收口——
   * reassign_notifications_completed（通知全部送达）或本事件（已回滚）。
   * 因此消费方见到 pending + reassign_rolled_back 即应判定“改派已撤销”，
   * 不得继续等待 reassign_notifications_completed，它不会再来。 */
  reassignRolledBack: 'task.lifecycle.reassign_rolled_back',
  /** 首次指派失败后的补偿回滚；任务重新变为 unassigned。 */
  assignRolledBack: 'task.lifecycle.assign_rolled_back',
  /** 返工/重试重新投递失败后的补偿回滚；payload 保留恢复状态与原因 */
  redispatchRolledBack: 'task.lifecycle.redispatch_rolled_back',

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
  /**
   * 一条 Agent 间消息被转人了（21 号票）：撞上防循环熔断（TTL / 预算），
   * 或 `escalate` 沿派单边解析不到 Agent（派单方是人，或发起者本身已是派单方）。
   *
   * 与 `task.thread.message_undelivered` 的差别：那条是**线程可见**的审计事件，
   * 这条是**人的收件箱**待办——三种转人情形都需要人看见，唯独
   * `recipient_undeliverable`（收件人这一刻投不进去）不在此列：那一档报错给
   * 发起 Agent 自己判断下一步，不自动占用人的收件箱。
   */
  messageEscalated: 'notification.task.message_escalated',
} as const;

/** Conversation 域（SPEC §4：一等线程对象）。 */
export const CONVERSATION_EVENT_TYPES = {
  created: 'conversation.lifecycle.created',
  message: 'conversation.thread.message',
  /** startWork 为这条会话锁定的团队；append-only，后续 Manager 派单不得覆盖。 */
  teamConstrained: 'conversation.routing.team_constrained',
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
