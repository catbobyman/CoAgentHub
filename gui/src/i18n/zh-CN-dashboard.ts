/**
 * 工作台/驾驶舱侧文案分片（17 号票：B 工作台、项目驾驶舱、Agent/Repo 详情页）。
 *
 * 分片的唯一理由是并行开发的文件所有权（同 zh-CN-shell.ts 头注释）。
 * 键一律带 `dashboard.` 前缀；其他分片不得写入 dashboard.* 键。
 *
 * 边界提醒：内核产生的中文（事件文本 / 错误 message / 收件箱 title/detail/hint）
 * 按原样展示，不进本目录。
 */
export const zhDashboard = {
  // ---- 通用状态（加载/错误/空态） ----
  'dashboard.loading': '加载中…',
  'dashboard.loadError': '加载失败：{message}',
  'dashboard.empty': '暂无',
  'dashboard.none': '—',

  // ---- 项目状态标签（全集与内核 PROJECT_STATUSES 一一对应，
  //      加态而不加键会在 projectStatusMessageKey 处编译不过） ----
  'dashboard.projectStatus.draft': '草稿',
  'dashboard.projectStatus.active': '进行中',
  'dashboard.projectStatus.paused': '已暂停',
  'dashboard.projectStatus.completed': '已完成',
  'dashboard.projectStatus.archived': '已归档',

  // ---- Agent 状态标签（全集与 AGENT_STATES 对应，四态一个不少） ----
  'dashboard.agentState.active': '工作中',
  'dashboard.agentState.sleeping': '休眠',
  'dashboard.agentState.disabled': '已停用',
  'dashboard.agentState.error': '异常',

  // ---- 收件箱条目严重度 ----
  'dashboard.severity.info': '提示',
  'dashboard.severity.warn': '警告',
  'dashboard.severity.error': '错误',

  // ---- 工作台（Workspace 选中） ----
  'dashboard.workspace.title': '工作台',
  'dashboard.workspace.subtitle': '跨项目聚合：状态 · 异常 · 预算 · 待审批',
  'dashboard.workspace.projects.title': '跨项目状态',
  'dashboard.workspace.projects.empty': '暂无项目',
  // 清单顶到窗口上限就得如实说没列全——响应的 count 是截断后的条数，不是总数
  'dashboard.workspace.projects.more': '仅显示 {count} 个项目，其余未列出',
  'dashboard.workspace.tasksSummary': '任务概况',
  'dashboard.workspace.decisions.title': '待审批 / 待验收',
  'dashboard.workspace.decisions.empty': '暂无待你拍板的事项',
  'dashboard.workspace.inbox.more': '仅显示 {shown} 条，收件箱共 {total} 条',
  'dashboard.workspace.exceptions.title': '异常',
  'dashboard.workspace.exceptions.empty': '一切正常，暂无异常',
  'dashboard.workspace.blockedTasks': '阻塞任务 {count} 个',
  'dashboard.workspace.errorAgent': 'Agent {name} 异常',
  'dashboard.workspace.frozenPool': '厂商池 {vendor} 已冻结',
  'dashboard.workspace.openInbox': '前往收件箱',

  // ---- 预算（厂商并发池；工作台与驾驶舱共用） ----
  'dashboard.budget.title': '预算（厂商并发池）',
  'dashboard.quota.frozen': '已冻结',
  'dashboard.quota.normal': '正常',
  'dashboard.quota.inFlight': '在飞 {inFlight}/{max}',
  'dashboard.quota.pending': '排队 {pending}',
  'dashboard.quota.resetAt': '预计恢复：{time}',
  'dashboard.quota.resetUnknown': '恢复时间未知',
  'dashboard.quota.empty': '暂无厂商池数据',

  // ---- 项目驾驶舱（Project 选中） ----
  'dashboard.project.tab.overview': '总览',
  'dashboard.project.tab.tasks': '任务',
  'dashboard.project.tab.team': '团队',
  'dashboard.project.tab.repos': '仓库',
  'dashboard.project.tab.activity': '活动',
  'dashboard.project.tabs.label': '项目视图切换',
  'dashboard.project.goal.title': '当前目标',
  'dashboard.project.goal.empty': '未设定目标',
  'dashboard.project.leader': 'Leader：{name}',
  'dashboard.project.leader.none': '无 Leader',
  'dashboard.project.strictBadge': 'strict',
  'dashboard.project.taskCounts.title': '任务状态',
  'dashboard.project.agents.title': '正在工作的 Agents',
  'dashboard.project.agents.empty': '本项目暂无 Agent',
  'dashboard.project.pending.title': '待你处理',
  'dashboard.project.pending.empty': '暂无待处理事项',
  'dashboard.project.activity.title': '最近活动',
  'dashboard.project.activity.empty': '暂无活动',
  'dashboard.project.dag.title': '任务执行图',

  // ---- 任务标签页 ----
  'dashboard.tasks.empty': '暂无任务',
  'dashboard.tasks.more': '仅显示最近 {count} 条，更早的任务未列出',
  'dashboard.tasks.assignee': '执行者：{name}',
  'dashboard.tasks.noAssignee': '未指派',

  // ---- 团队标签页 ----
  'dashboard.team.none': '未挂团队',
  'dashboard.team.openChannel': '进入频道',
  'dashboard.team.empty': '本项目暂无 Agent',

  // ---- 仓库（清单页 / 项目标签页 / 详情页共用） ----
  'dashboard.repos.hint': '选择一个仓库查看详情。',
  'dashboard.repos.empty': '暂无注册仓库',
  'dashboard.repos.missing': '路径不存在',
  'dashboard.repos.exists': '路径存在',
  'dashboard.repos.governedBy': '管辖团队：',
  'dashboard.repos.ungoverned': '已注册、暂无团队管辖',
  'dashboard.repos.brokenTitle': '读不出的团队 repos.yaml（{count} 个）',
  'dashboard.repos.brokenItem': '{name}（{code}）：{message}',
  'dashboard.repo.field.path': '路径',
  'dashboard.repo.field.description': '描述',
  'dashboard.repo.noDescription': '无描述',
  'dashboard.repo.readonlyNote':
    '仓库注册表是文件资产（repos.yaml），此页只读；增删登记走 CLI。',

  // ---- 任务执行图（DAG） ----
  'dashboard.dag.mark.todo': '未开始',
  'dashboard.dag.mark.doing': '进行中',
  'dashboard.dag.mark.done': '已完成',
  'dashboard.dag.mark.blocked': '受阻',
  'dashboard.dag.noPlan': '项目未挂 plan.md，暂无执行图',
  'dashboard.dag.unreadable': 'plan.md 读不出来：{error}',
  'dashboard.dag.emptyPlan': 'plan.md 里没有解析出任何节点',
  'dashboard.dag.planPath': 'plan.md：{path}',
  'dashboard.dag.strictNote': 'strict 项目：依赖未就绪的派单会被拦截',
  'dashboard.dag.drift': '标记与任务状态不符',
  'dashboard.dag.dependsOn': '依赖：{deps}',
  'dashboard.dag.unready': '未就绪的依赖：{deps}',
  'dashboard.dag.assignedTo': '指派：{name}',
  'dashboard.dag.unassignedNode': '未派单',
  'dashboard.dag.problems.title': '计划问题（{count}）',
  'dashboard.dag.unparsed.title': '未解析的标记行（{count}）',
  'dashboard.dag.unparsed.line': '第 {line} 行：{text}',
  'dashboard.dag.orphans.title': '已不在计划里的任务（{count}）',
  'dashboard.dag.orphans.item': '{taskId}（原节点 {node}）',

  // ---- 活动标签页（团队频道按 project_id 投影） ----
  'dashboard.activity.title': '项目频道',
  'dashboard.activity.note': '团队频道按 project_id 投影：人与 Agent 在这个项目上说过的话。完整事件流见总览的「最近活动」。',
  'dashboard.activity.empty': '这个项目的团队频道还没有消息',
  'dashboard.activity.limitNote': '仅显示最近 {count} 条',

  // ---- Agents 资源库与详情页 ----
  'dashboard.agents.hint': '选择一个 Agent 查看详情。',
  'dashboard.agents.empty': '暂无 Agent',
  'dashboard.agent.field.state': '状态',
  'dashboard.agent.field.role': '角色',
  'dashboard.agent.field.vendor': '厂商',
  'dashboard.agent.field.model': '模型',
  'dashboard.agent.field.cwd': '工作目录',
  'dashboard.agent.field.team': '团队',
  'dashboard.agent.field.project': '项目',
  'dashboard.agent.field.pid': '进程 PID',
  'dashboard.agent.field.session': '会话',
  'dashboard.agent.field.resumeAttempts': '重试次数',
  'dashboard.agent.field.lastActiveAt': '最近活跃',
  'dashboard.agent.field.createdAt': '创建于',
  'dashboard.agent.noProcess': '无进程',
  'dashboard.agent.lastError': '最近错误：{message}',
  'dashboard.agent.logs.title': '最近事件',
  'dashboard.agent.logs.empty': '暂无事件',
} as const;
