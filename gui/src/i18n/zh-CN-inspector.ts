/**
 * 检查器侧文案分片（状态 / 参与者 / 执行现场 Worktrees / 厂商池）。
 * 分片理由见 zh-CN-shell.ts：并行开发的文件所有权。键一律带 `inspector.` 前缀。
 *
 * 边界提醒：内核产生的中文（降级原因、清理错误、健康警告、lastNote 等
 * 事件/记录文本）按原样展示，不进本目录。
 */
export const zhInspector = {
  // ---- 非 task 对象的轻占位（团队/会话/项目检查器归后续票） ----------------
  'inspector.placeholder.workspace': '选中一个任务后，这里显示它的状态、参与者与执行现场。',
  'inspector.placeholder.other': '该对象的检查器由后续票交付（团队 / 会话 / 项目检查器不在 16 号票），此处为占位。',

  // ---- 状态区 -------------------------------------------------------------
  'inspector.status.title': '状态',
  'inspector.status.loading': '正在加载任务详情…',
  'inspector.status.loadError': '任务详情加载失败：{message}',
  'inspector.status.statusLabel': '当前状态',
  'inspector.status.revisionCount': '返工次数',
  'inspector.status.chainDepth': '因果链深度',
  'inspector.status.lastNote': '最近附注',
  'inspector.status.noNote': '（无）',
  'inspector.status.createdAt': '创建于',
  'inspector.status.updatedAt': '更新于',
  // 9 态标签自持一份：检查器不 import 房间分片的键（并行开发的文件所有权边界）
  'inspector.status.value.unassigned': '待指派',
  'inspector.status.value.assigned': '已派单',
  'inspector.status.value.in_progress': '执行中',
  'inspector.status.value.submitted': '待验收',
  'inspector.status.value.completed': '已完成',
  'inspector.status.value.revision': '返工中',
  'inspector.status.value.blocked': '阻塞',
  'inspector.status.value.paused': '已暂停',
  'inspector.status.value.cancelled': '已撤单',

  // ---- 参与者区（任务线程空间成员，只读） ----------------------------------
  'inspector.members.title': '参与者',
  'inspector.members.loading': '正在加载成员…',
  'inspector.members.loadError': '成员加载失败：{message}',
  'inspector.members.empty': '暂无成员',
  'inspector.members.derivedNote': '线程成员由内核推导写入，只读——手工增删会被内核拒绝。',
  'inspector.members.more': '成员共 {count} 位，未全部展示',
  'inspector.members.human': '你',
  'inspector.members.type.human': '人',
  'inspector.members.type.agent': 'Agent',
  'inspector.members.type.team': '团队',
  // addedBy 来源标注（审计：人加的与 Agent 加的意义完全不同）
  'inspector.members.addedBy.kernel': '内核推导',
  'inspector.members.addedBy.human': '你添加',
  'inspector.members.addedBy.agent': '{name} 添加',
  'inspector.members.addedBy.unknown': '来源未知（{raw}）',

  // ---- 执行现场区（Worktrees，从事件还原的台账投影） -----------------------
  'inspector.worktrees.title': 'Worktrees',
  'inspector.worktrees.empty': '本任务无 worktree',
  'inspector.worktrees.derivedNote': '台账由本任务的 worktree 事件还原（无独立查询面）。',
  'inspector.worktrees.state.active': '活跃',
  'inspector.worktrees.state.kept': '已保留',
  'inspector.worktrees.state.archived': '已归档',
  'inspector.worktrees.state.removed': '已删除',
  'inspector.worktrees.state.cleanup_failed': '清理失败（非终态，可重试）',
  'inspector.worktrees.branch': '分支 {branch}',
  'inspector.worktrees.reused': '复用既有现场',
  'inspector.worktrees.policy': '清理档位：{policy}',
  'inspector.worktrees.downgradeReason': '降级原因：{reason}',
  'inspector.worktrees.archivePath': '归档落点：{path}',
  'inspector.worktrees.cleanupError': '失败原因：{error}',
  'inspector.worktrees.problemsTitle': '移交健康警告：',

  // ---- 厂商池区（GET /api/quota/pools 快照；quota 事件到达即重拉） ----------
  'inspector.quota.title': '厂商池',
  'inspector.quota.loading': '正在加载厂商池…',
  'inspector.quota.loadError': '厂商池加载失败：{message}',
  'inspector.quota.empty': '暂无厂商池',
  'inspector.quota.frozen': '已冻结',
  'inspector.quota.normal': '正常',
  'inspector.quota.inFlight': '在飞 {inFlight} / {max}',
  'inspector.quota.pending': '排队 {pending}',
  'inspector.quota.resetAt': '预计恢复：{time}',
  'inspector.quota.resetUnknown': '恢复时间未知，需人工解冻（入口在 CLI）',
} as const;
