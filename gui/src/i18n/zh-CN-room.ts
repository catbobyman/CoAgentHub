/**
 * 任务房间侧文案分片（时间流卡片 / TaskMetaBar / composer / 事件形态家族）。
 * 分片理由见 zh-CN-shell.ts。键一律带 `room.` 前缀。
 *
 * 边界提醒：内核产生的中文（事件 payload 里的 title/detail/note、错误消息、
 * 审批文案）**不进本目录**，组件按原样展示——这里只登记 GUI 自产的文案。
 */
export const zhRoom = {
  // ---- 时间流骨架 ---------------------------------------------------------
  'room.timeline.label': '事件时间流',
  'room.timeline.empty': '还没有事件。',
  'room.timeline.jumpLatest': '回到最新',
  'room.timeline.payloadLabel': '原始载荷',

  // ---- 事件来源 -----------------------------------------------------------
  'room.actor.human': '你',
  'room.actor.kernel': '内核',

  // ---- 监督事件族 ---------------------------------------------------------
  'room.supervision.monitor_nudged': '内核催办',
  'room.supervision.process_exited': '执行进程异常退出',
  'room.supervision.process_resumed': '执行进程恢复重试中',
  'room.supervision.process_failed': '执行进程重试耗尽',
  'room.supervision.task_blocked': '任务已转 blocked，等人解除',
  'room.supervision.agent_failed': 'Agent 异常，需要人工处理',
  'room.supervision.reconciled': '内核对账修正了 Agent 状态',
  // payload.delivered 必须如实二分："催没催到"与"催了不理"是两种故障
  'room.supervision.nudgeDelivered': '催办已送达执行者',
  'room.supervision.nudgeUndelivered': '催办未能送达执行者',

  // ---- worktree 清理结果族（三义不许合并成"已清理"） -----------------------
  'room.worktree.created': 'Worktree 已创建',
  'room.worktree.removed': 'Worktree 已删除',
  'room.worktree.kept': 'Worktree 按策略保留',
  'room.worktree.kept_downgraded': 'Worktree 工作区不干净，降级保留',
  'room.worktree.downgraded': 'Worktree 清理档降级为保留',
  'room.worktree.cleanup_failed': 'Worktree 清理失败',
  'room.worktree.handoff_unhealthy': 'Worktree 移交前健康检查异常',
  'room.worktree.retryable': '可重试：现场未清，但任务结局不受影响',
  'room.worktree.policy': '清理档位：{policy}',
  'room.worktree.reason': '降级原因：{reason}',

  // ---- 人工介入生效族 -----------------------------------------------------
  'room.intervention.human_message': '你插话（排队送达）',
  'room.intervention.human_interrupt': '你插话并打断当前回合',
  'room.intervention.interruptTag': '打断',
  'room.intervention.message_undelivered': '消息未能送达',
  'room.intervention.turn_interrupted': '当前回合已被打断',
  'room.intervention.paused': '任务已暂停',
  'room.intervention.notified': '执行者已收到通知',
  'room.intervention.notNotified': '执行者未收到通知',
  'room.intervention.status_changed': '人工介入生效：{label}',
  'room.intervention.transition': '{from} → {to}',
  'room.intervention.reassigned': '任务改派',
  // reassigned 带 notificationState:'pending' 时的三种收口读法（tasks/events.ts:93-99）
  'room.intervention.reassignPending': '改派通知投递中，等待收口',
  'room.intervention.reassignCompleted': '改派通知已全部送达',
  'room.intervention.reassignRolledBack': '改派已撤销（通知失败已回滚），不会再有收口事件',
  'room.intervention.reassign_completed': '改派通知投递完成',
  'room.intervention.reassign_rolled_back': '改派已回滚',
  'room.intervention.cancelled': '任务已撤单',
  'room.intervention.emergency_stop': '急停已执行',
  'room.intervention.emergencySummary': '暂停 {paused} 个任务，停止 {stopped} 个 Agent，失败 {failures} 项',

  // ---- 审批四档（视觉两两可辨；超时是自动拒绝不是放行） ---------------------
  'room.approval.requestTitle': '审批请求：等待人工决定',
  'room.approval.approved': '已放行',
  'room.approval.rejected': '已拒绝',
  'room.approval.timeout': '超时未决，已自动拒绝（不是放行）',
  'room.approval.kernel_shutdown': '内核关闭，按拒绝收口',
  'room.approval.approve': '放行',
  'room.approval.reject': '拒绝',
  'room.approval.staleTag': '已失效：Agent 那一步不会继续',
  'room.approval.tool': '{agent} · {tool}',

  // ---- 验收双投影卡 -------------------------------------------------------
  'room.review.title': '任务待验收',
  'room.review.approve': '通过验收',
  'room.review.reject': '打回',
  'room.review.notePlaceholder': '验收备注（可选）',
  'room.review.reasonPlaceholder': '打回理由（必填）',
  'room.review.reasonRequired': '打回必须填写理由。',
  'room.review.force': '越权强制通过（force）',
  'room.review.forceHint': '常规验收未通过时的人类越权门，请确认后再用',
  'room.review.resolvedTag': '已处理',
  'room.review.accepted': '动作已受理；时间线以内核事件为准，稍候自动刷新',
  'room.review.confirm': '确认',
  'room.review.cancel': '取消',

  // ---- 消息卡 -------------------------------------------------------------
  'room.message.kind.inform': '周知',
  'room.message.kind.request': '请求',
  'room.message.kind.escalate': '升级',
  'room.message.escalateNotice': '升级事项，需要关注',
  'room.message.to': '发给 {name}',
  'room.message.requestType': '类型：{type}',
  'room.message.reason': '理由：{reason}',
  'room.message.thinkingTag': '思考',

  // ---- 团队频道三档（26 号票裁决） -----------------------------------------
  'room.channel.mode.publish': '发布',
  'room.channel.mode.mention': '@成员',
  'room.channel.mode.coordinator': '请协调者',
  'room.channel.publishNote': '公告：未唤醒任何人',
  'room.channel.recipient': '唤醒对象：{name}',
  'room.channel.resolution.team_leader': '协调者解析为团队 Leader',
  'room.channel.resolution.fallbackManager': '该团队没有 Leader，已转交 Manager',

  // ---- TaskMetaBar --------------------------------------------------------
  'room.metabar.label': '任务控制',
  'room.metabar.loading': '正在加载任务详情…',
  'room.metabar.assigneeLabel': '执行者',
  'room.metabar.unassigned': '未指派',
  'room.metabar.projectLabel': '项目',
  'room.metabar.teamLabel': '团队',
  // 9 态状态标签在基础分片（task.status.<状态>），房间与检查器共用，不在此重复
  'room.metabar.pause': '暂停',
  'room.metabar.resume': '恢复',
  'room.metabar.retry': '重试',
  'room.metabar.reassign': '改派',
  'room.metabar.more': '更多任务操作',
  'room.metabar.cancelTask': '撤单',
  'room.metabar.emergencyStop': '急停本任务',
  // 禁用理由 tooltip：label 取状态机 transitionLabel，status 是当前状态原文
  'room.metabar.disabledTooltip': '「{label}」在当前状态（{status}）不可用',
  'room.metabar.actionAccepted': '已受理，等待内核事件刷新状态（不做本地预写）',
  'room.metabar.cancelDialogTitle': '撤单',
  'room.metabar.cancelReasonLabel': '撤单理由（必填）',
  'room.metabar.reasonRequired': '撤单必须填写理由。',
  'room.metabar.assigneeRequired': '请选择新的执行者。',
  'room.metabar.reassignDialogTitle': '改派',
  'room.metabar.reassignPick': '新的执行者',
  'room.metabar.pausedReassignHint': '任务处于暂停态：改派不会隐式恢复，恢复要另按「恢复」',
  'room.metabar.agentsLoading': '正在加载执行者列表…',
  'room.metabar.confirm': '确认',
  'room.metabar.cancel': '取消',
  'room.metabar.emergencyConfirm': '急停将暂停本任务并立即停止相关 Agent 进程。确认执行？',
  'room.metabar.emergencyDone': '急停完成：暂停 {paused} 个任务，停止 {stopped} 个 Agent',
  'room.metabar.emergencyPartial': '急停部分失败——已成功的部分不会回滚，摘要如下',

  // ---- result.md 预览（P1 归 16：只读纯文本，富渲染留后续票） ---------------
  'room.result.title': '结果摘要（result.md）',
  'room.result.status': '结果状态：{status}',

  // ---- composer -----------------------------------------------------------
  'room.composer.label': '发言',
  'room.composer.modeGroupLabel': '投递档位',
  'room.composer.placeholderTask': '给任务线程发消息，默认排队送达',
  'room.composer.placeholderConversation': '在会话里发言',
  'room.composer.placeholderTeam': '在团队频道发言',
  'room.composer.send': '发送',
  'room.composer.interruptToggle': '立即打断当前回合',
  'room.composer.queueHint': '默认排队：当前回合结束后送达',
  'room.composer.interruptHint': '打断会中止执行者当前步骤',
  'room.composer.publishHint': '本条不会唤醒任何人',
  'room.composer.mentionHint': '唤醒被点名的单个团队成员',
  'room.composer.coordinatorHint': '唤醒团队 Leader；无 Leader 时转交 Manager',
  'room.composer.mentionLabel': '要 @ 的成员',
  'room.composer.mentionRequired': '请选择要 @ 的成员。',
  'room.composer.textRequired': '消息内容不能为空。',
  'room.composer.membersLoading': '正在加载成员列表…',
  // @ 的是**活实例**而不是成员位：内核只按 Agent 的 id/名字找人（见 Composer 的说明）
  'room.composer.mentionOption': '{agent}（成员位 {slot}）',
  'room.composer.mentionEmpty': '这个团队还没有在跑的成员实例，暂时 @ 不到人；先起一个成员再来。',
  'room.composer.disabledHint': '连接中断：草稿已保留，恢复连接后再发送',
  'room.composer.receiptTitle': '投递回执',
  'room.composer.receiptDelivered': '已送达：{names}',
  'room.composer.receiptNone': '未唤醒任何人',
  'room.composer.receiptUndelivered': '未送达 {name}：{reason}',
  'room.composer.receiptInterrupt': '已请求打断当前回合',
  'room.composer.receiptMode': '档位：{mode}',

  // ---- 28 号票（键由主脑钉死，impl-28-assign / impl-28-nav 只消费不新增） ----
  // 派单（unassigned → assigned；内核触发器 assign_task）
  'room.metabar.assign': '派单',
  'room.metabar.assignDialogTitle': '派单',
  'room.metabar.assignPick': '执行者',
  'room.metabar.assignRequired': '请选择执行者。',
  // 时间流卡片导航（物化卡 / 任务锚点）
  'room.materialized.open': '进任务房间',
  'room.anchor.openTask': '打开任务 {id}',
  // 会话房间 → 它的协作空间详情页（成员管理在那边，27 号票）
  'room.conversation.openSpace': '协作空间',

  // ---- 3C：工具调用聚合卡 ----------------------------------------------------
  // 内核 3C 起给工具事件挂 taskId，任务流里终于能看到 Agent 在调什么工具；
  // 但一个真回合能调几十次，逐条一卡会把业务事件淹掉，所以连续的折成一张
  'room.tools.title': '执行了 {count} 次工具调用',
  'room.tools.expand': '展开工具记录',
  'room.tools.collapse': '收起工具记录',
  'room.tools.range': '{from} – {to}',
  // 三家厂商的工具名语义不同（claude 给真工具名、codex 给条目类型、kimi 给函数名），
  // 一律原样展示不翻译；名字拿不到的情形见下一条
  'room.tools.unknownName': '（工具名未知）',
  'room.tools.failed': '{count} 次失败',
  // 单行的失败标记（折叠头上的 failed 是计数，这里是这一条本身失败了）
  'room.tools.failedTag': '失败',
  'room.tools.listLabel': '工具调用记录',
  // result 事件不带工具名，要靠 toolUseId 回查 invoked；invoked 落在补收窗口外
  // 就永远查不到——如实说明，不猜
  'room.tools.orphanNote': '有 {count} 条结果的调用记录不在本次补收窗口内，工具名无从得知。',

  // ---- 3C：composer 引用菜单 -------------------------------------------------
  // 原型的四档（文件/变更/事件/@成员）。插入的是**消息正文里的 token**，
  // 不是新的请求字段——内核的 body schema 是 strictObject，多一个键就 400
  'room.reference.open': '引用',
  'room.reference.menuLabel': '引用什么',
  'room.reference.file': '引用文件',
  'room.reference.fileHint': '把任务目录里的文件名写进消息',
  'room.reference.change': '引用变更',
  'room.reference.changeHint': '把改动过的文件写进消息',
  'room.reference.event': '引用事件',
  'room.reference.eventHint': '把时间流里的这一刻写进消息',
  'room.reference.member': '提及成员',
  'room.reference.memberHint': '消息仍然发给整个线程，@ 只是点名',
  'room.reference.loading': '正在加载可引用的对象…',
  'room.reference.empty': '暂时没有可引用的对象',
  // token 文本形态（原型：`[类型: 名字] `，结尾带一个空格）
  'room.reference.tokenFile': '[文件: {name}] ',
  'room.reference.tokenChange': '[变更: {name}] ',
  'room.reference.tokenEvent': '[事件: {name}] ',
} as const;
