/**
 * 创建面文案分片（28 号票：新建工作整页 + 新建项目弹窗）。
 *
 * 分片的唯一理由是并行开发的文件所有权（同 zh-CN-shell.ts 头注释）。
 * 键一律带 `create.` 前缀；其他分片不得写入 create.* 键。
 *
 * 边界提醒：内核产生的中文（错误 message、路由理由）按原样展示，不进本目录——
 * 它们是内核的答案，翻译一遍等于在 GUI 里造第二份说法。
 */
export const zhCreate = {
  // ---- 新建工作：页头 ----
  'create.eyebrow': '新建工作',
  'create.heading': '你想完成什么？',
  'create.subheading': '先描述目标，再决定由 Manager 规划，还是直接交给指定 Agent。',

  // ---- 双模式切换 ----
  'create.mode.groupLabel': '工作路由方式',
  'create.mode.manager': '先由 Manager 规划',
  'create.mode.direct': '直接指定 Agent',
  'create.mode.managerNote': '先创建 Manager 会话并直接进入会话房间；需求明确后才物化任务。',
  'create.mode.directNote': '跳过 Manager 澄清，创建任务并直接派给选定的执行者。',
  // 3B 前这句写死「先在终端运行 coagent manager init」；初始化按钮进 GUI 后改口
  'create.mode.managerMissing': '当前 Workspace 还没有 Manager，这个模式暂时用不了。',
  'create.mode.statusLoading': '正在确认 Manager 是否在位…',
  'create.mode.statusError': '读取内核状态失败，无法确认 Manager 是否在位：{message}',

  // ---- Manager 初始化（3B；POST /api/manager 幂等，已存在则原样返回不改字段）----
  'create.manager.initButton': '初始化 Manager',
  'create.manager.initTitle': '初始化 Manager',
  'create.manager.initSubmit': '创建 Manager',
  'create.manager.cancel': '取消',
  // Workspace 单例 + 幂等语义：建完再想换厂商/目录，调同一个端点不生效也不报错
  'create.manager.singletonNote':
    'Manager 是 Workspace 单例。厂商与工作目录一旦定下就改不了——换它们等于换会话作用域，之前的对话历史会看不见。',
  'create.manager.nameLabel': '名称',
  'create.manager.vendorLabel': '厂商',
  'create.manager.cwdLabel': '工作目录',
  'create.manager.cwdHint': '必须是完整绝对路径（Windows 要带盘符）。',
  'create.manager.cwdAbsolute': '工作目录必须是完整绝对路径。',
  'create.manager.autoStart': '创建后立即拉起进程',
  'create.manager.defaultsLoading': '正在读取默认值…',
  'create.manager.pending': '正在创建…',
  'create.manager.done': 'Manager 已就位，现在可以用它规划工作了。',
  'create.manager.existed': 'Manager 本来就在位，没有改动任何配置。',

  // ---- 需求输入 ----
  'create.request.label': '描述新工作',
  'create.request.placeholder': '描述目标、约束和期望结果…',

  // ---- 直接模式：执行者 ----
  'create.agents.label': '执行者',
  'create.agents.loading': '正在加载 Agent 清单…',
  'create.agents.loadError': 'Agent 清单加载失败：{message}',
  'create.agents.empty': '还没有 Agent——先在终端运行 `coagent agent create` 创建一个执行者。',

  // ---- 直接模式：验收方式 ----
  'create.acceptance.label': '验收方式',
  'create.acceptance.human': '人工验收',
  'create.acceptance.humanHint': '关单前必须人放行（默认）',
  'create.acceptance.auto': '自动验收',
  'create.acceptance.autoHint': '提交后不等人放行，按内核验收流程自行判定',

  // ---- 直接模式：标题 ----
  'create.titleField.label': '标题',
  'create.titleField.hint': '自动取自需求首行，可以改；留空则由内核自行推导。',

  // ---- 提交 ----
  'create.submit': '开始工作',
  'create.submitting': '正在提交…',
  'create.blocker.emptyRequest': '先描述这次工作要做什么，才能提交。',
  'create.blocker.noAgent': '直接模式要先选一位执行者。',
  'create.blocker.managerUnavailable': 'Manager 不在位，Manager 模式提交不了。',

  // ---- 错误展示（内核错误体原样还原）----
  'create.error.title': '内核拒绝了这次提交',
  'create.error.detailsLabel': '错误详情',
  'create.error.noTask':
    '内核建了会话但没有返回任务，直接派单没有走完——页面不自动跳转，请从收件箱或会话清单查看它的下落。',

  // ---- 新建项目弹窗 ----
  'create.project.title': '新建项目',
  'create.project.nameLabel': '项目名称',
  'create.project.namePlaceholder': '必填，不超过 200 字',
  'create.project.goalLabel': '目标（可选）',
  'create.project.goalPlaceholder': '这个项目要达成什么？',
  'create.project.submit': '创建并进入',
  'create.project.submitting': '正在创建…',
  'create.project.cancel': '取消',
  'create.project.errorTitle': '内核拒绝了这次创建',
} as const;
