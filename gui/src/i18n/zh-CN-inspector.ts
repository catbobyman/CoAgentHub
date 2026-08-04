/**
 * 检查器侧文案分片（状态 / 参与者 / 执行现场 Worktrees / 厂商池）。
 * 分片理由见 zh-CN-shell.ts：并行开发的文件所有权。键一律带 `inspector.` 前缀。
 *
 * 边界提醒：内核产生的中文（降级原因、清理错误、健康警告、lastNote 等
 * 事件/记录文本）按原样展示，不进本目录。
 */
export const zhInspector = {
  // ---- 仍无检查器的对象（资源详情页与设置——那些页面本身就是全部信息） ----
  'inspector.placeholder.workspace': '选中一个任务后，这里显示它的状态、参与者与执行现场。',
  'inspector.placeholder.other': '这个对象的信息在主视图里已经全部展开，右栏不再重复一份。',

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
  // 9 态状态标签在基础分片（task.status.<状态>），房间与检查器共用，不在此重复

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
  'inspector.worktrees.derivedNote': '台账由本任务的 worktree 事件还原。',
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

  // ---- 上下文区（3A：任务规格/执行计划/验收方式/结果文档 的在场与确认态） ----
  'inspector.context.title': '上下文',
  'inspector.context.loading': '正在加载上下文…',
  'inspector.context.spec': '任务规格',
  'inspector.context.provided': '已提供',
  'inspector.context.missing': '未提供',
  'inspector.context.plan': '执行计划',
  'inspector.context.planPresent': '已产出',
  'inspector.context.planMissing': '未产出',
  'inspector.context.acceptance': '验收方式',
  'inspector.context.acceptanceHuman': '人工验收',
  'inspector.context.acceptanceAuto': '自动验收',
  'inspector.context.result': '结果文档',
  'inspector.context.resultMissing': '未产出',

  // ---- 变更区（3A：GET /api/tasks/:id/worktrees + 各现场 diff 清单） --------
  'inspector.changes.title': '变更',
  'inspector.changes.loading': '正在加载变更…',
  'inspector.changes.loadError': '变更加载失败：{message}',
  'inspector.changes.empty': '暂无代码变更',
  'inspector.changes.noWorktree': '本任务无执行现场，不产生代码变更',
  'inspector.changes.unavailable': '执行现场已不在（{state}），变更不可查',
  'inspector.changes.binary': '二进制',
  'inspector.changes.open': '查看 {file} 的变更',

  // ---- 文件区（3A：GET /api/tasks/:id/files，任务目录协议投影） -------------
  'inspector.files.title': '文件',
  'inspector.files.loading': '正在加载文件清单…',
  'inspector.files.loadError': '文件清单加载失败：{message}',
  'inspector.files.missing': '未创建',
  'inspector.files.count': '{count} 项',
  'inspector.files.open': '打开 {name}',
  'inspector.files.desc.spec': '任务规格',
  'inspector.files.desc.plan': '执行计划',
  'inspector.files.desc.input': '输入材料',
  'inspector.files.desc.progress': '进度记录',
  'inspector.files.desc.result': '结果文档',
  'inspector.files.desc.deliverables': '交付物',
  'inspector.files.desc.workspace': '工作区',
  'inspector.files.desc.worktree': '执行现场说明',

  // ===========================================================================
  // 3B：会话 / 频道 / 项目三个检查器（各自独立组件，与上面 task 的七区并列）
  // ===========================================================================

  // ---- 会话检查器 ----------------------------------------------------------
  'inspector.conversation.title': '会话',
  'inspector.conversation.loading': '正在加载会话…',
  'inspector.conversation.loadError': '会话加载失败：{message}',
  'inspector.conversation.titleLabel': '标题',
  'inspector.conversation.createdBy': '发起人',
  'inspector.conversation.createdAt': '创建于',
  'inspector.conversation.updatedAt': '更新于',
  // conversation.status 在 v1 恒为 open（内核没有任何关闭路径），显示它等于给
  // 一格永远不变的假信息——真正会变的是它那个协作空间的 active/frozen
  'inspector.conversation.spaceStatus': '线程状态',
  'inspector.conversation.spaceStatusHint': '取自这条会话的协作空间；冻结后不再接收发言。',
  'inspector.conversation.linksTitle': '关联对象',
  'inspector.conversation.linksEmpty': '暂无关联',
  'inspector.conversation.link.project': '项目',
  'inspector.conversation.link.task': '任务',
  'inspector.conversation.link.team': '团队',
  'inspector.conversation.link.agent': 'Agent',
  'inspector.conversation.membersTitle': '参与者',
  'inspector.conversation.membersEmpty': '暂无参与者',
  // 检查器零控制按钮：成员增删在协作空间详情页（一档已建的连线）
  'inspector.conversation.manageMembers': '去协作空间管理成员',

  // ---- 频道（团队）检查器 --------------------------------------------------
  'inspector.team.title': '团队',
  'inspector.team.loading': '正在加载团队…',
  'inspector.team.loadError': '团队加载失败：{message}',
  'inspector.team.openDetail': '查看团队详情',
  'inspector.team.membersTitle': '编制',
  'inspector.team.membersEmpty': '暂无成员',
  'inspector.team.memberCount': '{count} 名成员',
  // 成员位是槽、instances 才是活人（room-logic.ts 的 @ 候选同款判据）
  'inspector.team.instanceCount': '{count} 个实例',
  'inspector.team.noInstance': '未实例化',
  'inspector.team.scopeTitle': '管辖范围',
  'inspector.team.scopeEmpty': '未声明管辖仓库',
  'inspector.team.repoExists': '路径在',
  'inspector.team.repoMissing': '路径不在了',
  'inspector.team.unmatchedTitle': '不在编制内的实例',

  // ---- 项目检查器 ----------------------------------------------------------
  'inspector.project.title': '项目',
  'inspector.project.loading': '正在加载项目…',
  'inspector.project.loadError': '项目加载失败：{message}',
  'inspector.project.statusLabel': '状态',
  'inspector.project.goal': '目标',
  'inspector.project.noGoal': '（未填）',
  'inspector.project.leader': 'Leader',
  'inspector.project.noLeader': '（未指定）',
  'inspector.project.strict': 'DAG 执法',
  'inspector.project.strictOn': '严格（依赖未就绪不许派）',
  'inspector.project.strictOff': '宽松',
  'inspector.project.planPath': '计划文件',
  'inspector.project.noPlan': '（无）',
  'inspector.project.tasksTitle': '任务概况',
  'inspector.project.tasksEmpty': '暂无任务',
  'inspector.project.conversations': '关联会话 {count} 条',
  'inspector.project.createdAt': '创建于',
  'inspector.project.updatedAt': '更新于',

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
  // 二档后解冻入口已进 GUI（工作台/驾驶舱的厂商池行）；检查器零控制按钮，只指路
  'inspector.quota.resetUnknown': '恢复时间未知，需人工解冻（入口在工作台或项目驾驶舱的厂商池行）',
} as const;
