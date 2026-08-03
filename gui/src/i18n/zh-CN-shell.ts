/**
 * 外壳侧文案分片（左树 / 顶栏 / 连接横幅 / 资源库入口 / 急停 / 会话失效）。
 *
 * 分片的唯一理由是**并行开发的文件所有权**：外壳与任务房间由不同实现者
 * 同时推进，共写一个目录文件会在工作区里互相覆盖。三片在 index.ts 合并成
 * 单一类型化目录，t() 的键空间不感知分片。键一律带 `shell.` 前缀。
 *
 * 注意：`shell.tree.label` / `shell.main.label` / `shell.inspector.label` /
 * `shell.topbar.subtitle` / `ws.backfilling` 已在基础分片 zh-CN.ts 里，
 * 此处不得重复登记（合并时后者静默覆盖前者，是隐性冲突源）。
 */
export const zhShell = {
  // 侧栏顶部 Workspace 根行（可点 = 选中 Workspace 根，首启动默认选中）
  'shell.workspace.title': '我的工作区',
  'shell.workspace.subtitle': '本机 · 单用户',

  // 左树分区标题与条目
  'shell.tree.section.work': '工作',
  'shell.tree.inbox': '收件箱',
  'shell.tree.section.projects': '项目',
  'shell.tree.section.standalone': '独立工作',
  'shell.tree.section.archived': '已归档',
  'shell.tree.empty': '暂无',
  'shell.tree.loading': '加载中…',
  'shell.tree.loadError': '左树加载失败：{message}',

  // 底部资源库与设置（Skills / MCP / Agents / Teams / Repos 是产品名词，不翻译）
  'shell.library.title': '资源库',
  'shell.library.skills': 'Skills',
  'shell.library.mcp': 'MCP',
  'shell.library.agents': 'Agents',
  'shell.library.teams': 'Teams',
  'shell.library.repos': 'Repos',
  'shell.settings': '设置',

  // Kernel 状态行 + 全局急停（P1 裁决归 16 号票）
  'shell.kernel.label': 'Kernel',
  'shell.kernel.status': 'Kernel {status}',
  'shell.kernel.unknown': 'Kernel 状态未知',
  'shell.emergency.button': '急停',
  'shell.emergency.confirmTitle': '确认全局急停？',
  'shell.emergency.confirmText': '将停止全部活动任务与 Agent。',
  'shell.emergency.confirm': '确认急停',
  'shell.emergency.cancel': '取消',
  'shell.emergency.running': '正在执行急停…',
  'shell.emergency.done': '急停完成：已暂停任务 {tasks} 个，已停止 Agent {agents} 个',
  'shell.emergency.partial':
    '急停部分完成：已暂停任务 {tasks} 个，已停止 Agent {agents} 个，失败 {failures} 项',
  'shell.emergency.failed': '急停失败：{message}',
  'shell.emergency.dismiss': '知道了',

  // 全局连接横幅（首连 connecting 不算断线；补收计数键 ws.backfilling 在基础分片）
  'shell.banner.reconnecting': '连接已断开，正在重连…',

  // 会话失效全屏态（内核 401 的中文 message 按原样展示，里面已指路 coagent gui）
  'shell.session.title': '会话已失效',
  'shell.session.reload': '重新加载',

  // ApiClient 兜底文案（错误体不是 JSON 时的最后一道）
  'shell.api.httpError': '内核返回 HTTP {status}',
  'shell.api.timeout': '内核 {seconds} 秒没有把这次请求答完，已放弃等待；确认守护进程还在跑，然后重试。',

  // 主视图占位页（B 工作台 = 17 号票、C Inbox 分屏 = 18 号票、资源详情 = 后续波）
  'shell.main.workspacePlaceholder': '工作台视图由 17 号票交付，此处为占位。',
  'shell.main.projectPlaceholder': '项目驾驶舱由 17 号票交付，此处为占位。',
  'shell.main.inboxPlaceholder': '收件箱分屏由 18 号票交付，此处为占位。',
  'shell.main.settingsPlaceholder': '设置页由后续票交付，此处为占位。',
  'shell.main.libraryPlaceholder': '{section} 资源页由后续票交付，此处为占位。',

  // Teams 资源入口的最小清单（团队频道时间流的唯一可达入口，深做归后续票）
  'shell.teams.hint': '选择一个团队进入其频道时间流。',
  'shell.teams.empty': '暂无团队',
  'shell.teams.loadError': '团队列表加载失败：{message}',
  'shell.teams.brokenTitle': '损坏的团队资产（{count} 个）',
  'shell.teams.brokenItem': '{name}（{code}）：{message}',

  // 检查器（本波只有占位内容，折叠控制归外壳）
  'shell.inspector.collapse': '折叠检查器',
  'shell.inspector.expand': '展开检查器',

  // 上下文栏对象标题兜底（拿不到对象名时显示 id / 名称本体）
  'shell.context.inbox': '收件箱',
  'shell.context.settings': '设置',
  'shell.context.library': '资源库 · {section}',
} as const;
