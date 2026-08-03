/**
 * 收件箱分屏侧文案分片（18 号票：C 分屏列表/详情/动作条）。
 *
 * 分片的唯一理由是并行开发的文件所有权（同 zh-CN-shell.ts 头注释）。
 * 键一律带 `inbox.` 前缀；其他分片不得写入 inbox.* 键。
 *
 * 边界提醒：内核产生的中文（InboxItem 的 title/detail/hint、错误消息、
 * 审批结论 message）**不进本目录**，组件按原样展示——这里只登记 GUI 自产文案。
 */
export const zhInbox = {
  // ---- 列表区骨架 ---------------------------------------------------------
  'inbox.title': '收件箱',
  'inbox.list.label': '收件箱列表',
  'inbox.pendingCount': '待处理 {count} 条',
  'inbox.totalCount': '共 {count} 条',
  'inbox.archiveToggle': '显示已处理',
  'inbox.list.loading': '正在加载收件箱…',
  'inbox.list.empty': '收件箱是空的：没有等你处理的事。',
  'inbox.list.emptyArchive': '还没有任何通知记录。',
  'inbox.list.loadError': '收件箱加载失败：{message}',
  'inbox.list.resolvedTag': '已处理',
  'inbox.list.keyboardHint': '↑/↓ 或 j/k 换条 · A 通过/放行 · R 打回/拒绝 · D 划掉 · Esc 收起表单',

  // ---- severity（严重度徽章） ---------------------------------------------
  'inbox.severity.info': '提示',
  'inbox.severity.warn': '警告',
  'inbox.severity.error': '错误',

  // ---- 类型徽章（七类 + 观察者族；认不出的类型原样直显） --------------------
  'inbox.type.review_required': '任务待验收',
  'inbox.type.task_blocked': '任务阻塞',
  'inbox.type.review_undeliverable': '验收请求未送达',
  'inbox.type.message_escalated': '消息升级转人',
  'inbox.type.agent_failed': 'Agent 故障',
  'inbox.type.human_requested': 'Agent 请求人工介入',
  'inbox.type.quota_frozen': '厂商池冻结',
  'inbox.type.quota_unfrozen': '厂商池解冻',
  'inbox.type.approval_requested': '操作待审批',
  'inbox.type.observer': '观察者提醒',

  // ---- 详情区 -------------------------------------------------------------
  'inbox.detail.label': '条目详情',
  'inbox.detail.pickOne': '在左侧选择一条待办查看详情。',
  'inbox.detail.loading': '正在加载条目详情…',
  'inbox.detail.loadError': '条目详情加载失败：{message}',
  'inbox.detail.hintLabel': '建议动作',
  'inbox.detail.payloadLabel': '原始载荷',
  'inbox.detail.taskTitle': '关联任务',
  'inbox.detail.taskAssignee': '执行者：{name}',
  'inbox.detail.taskUnassigned': '未指派',
  'inbox.detail.resultTitle': '结果摘要（result.md）',
  'inbox.detail.resultStatus': '结果状态：{status}',
  'inbox.detail.jumpLabel': '跳到对象',
  'inbox.jump.task': '任务 {id}',
  'inbox.jump.conversation': '会话 {id}',
  'inbox.jump.project': '项目 {id}',
  'inbox.jump.agent': 'Agent {id}',
  'inbox.jump.team': '团队 {name}',

  // ---- 动作条 -------------------------------------------------------------
  'inbox.actions.label': '动作条',
  'inbox.action.approveReview': '通过验收',
  'inbox.action.rejectReview': '打回',
  'inbox.action.approve': '放行',
  'inbox.action.reject': '拒绝',
  'inbox.action.dismiss': '划掉',
  'inbox.action.cancel': '取消',
  'inbox.action.reviewNotePlaceholder': '验收备注（可选）',
  'inbox.action.approveNotePlaceholder': '放行备注（可选）',
  'inbox.action.reasonPlaceholder': '打回理由（必填）',
  'inbox.action.rejectReasonPlaceholder': '拒绝理由（必填）',
  'inbox.action.dismissNotePlaceholder': '划掉备注（可选）',
  'inbox.action.force': '越权强制通过（force）',
  'inbox.action.forceHint': '常规验收未通过时的人类越权门，请确认后再用',
  'inbox.action.accepted': '动作已受理；条目状态以内核事件为准，稍候自动刷新',
  'inbox.action.staleTag': '已失效：Agent 那一步不会继续',
  'inbox.action.resolvedNote': '已处理：原始记录保留，可在「显示已处理」里回溯',
  'inbox.action.none': '这条通知没有收件箱内动作，按详情里的建议处理。',
  'inbox.action.observerHint': '观察者提醒：看过即可划掉，不推动任何状态机',
  'inbox.action.blockedHint': '这条是阻塞告警：「打回」会带着理由解除阻塞并重新派单',
} as const;
