/**
 * 中文消息目录（v1 唯一语言）。
 *
 * 规则（guide-26-16.md §多语言，违反即打回）：
 * - 组件里禁止硬编码用户可见字符串，全部文案在此登记，经 t('key') 取用；
 * - 带参数的文案用 {name} 占位符，禁止在组件里做字符串拼接（语序问题）；
 * - `as const` 导出：键的全集即类型，键写错编译期就炸；
 * - 将来加语言 = 加一个同形目录文件（键集合对齐由类型约束），不动组件。
 *
 * 边界：内核产生的中文（事件文本 / 错误消息 / 审批文案）按原样展示，
 * 不进本目录——后端多语言不在 16 号票。
 */
export const zhCN = {
  'app.title': 'CoAgenthub',

  // 顶部一行（外壳占位，真实 TaskMetaBar / ContextBar 由后续票实现）
  'shell.topbar.subtitle': '多 Agent 协作工作台',

  // 三栏骨架占位
  'shell.tree.label': '导航',
  'shell.tree.placeholder': '左树（收件箱 / 项目 / 独立工作 / 已归档 / 资源库）由后续实现填充',
  'shell.main.label': '主视图',
  'shell.main.placeholder': '选中左树对象后，此处按对象路由呈现对应视图',
  'shell.inspector.label': '检查器',
  'shell.inspector.placeholder': '检查器（状态 / 参与者 / 执行现场）由后续实现填充',

  // 带参数文案示例（占位符插值的地基用法，供后续票沿用）
  'ws.backfilling': '正在补收 {count} 条事件',

  // 任务状态 9 态标签：房间（TaskMetaBar）与检查器（TaskInspector）共用，
  // 跨片共享的文案放基础分片。键形 task.status.<状态>，状态全集与内核状态机
  // TASK_STATUSES 一一对应，映射经 store/task-status.ts 消费——加态而不加键
  // 会在 taskStatusMessageKey 处编译不过（判决表测试见 gui-task-status.test.ts）
  'task.status.unassigned': '待指派',
  'task.status.assigned': '已派单',
  'task.status.in_progress': '执行中',
  'task.status.submitted': '待验收',
  'task.status.completed': '已完成',
  'task.status.revision': '返工中',
  'task.status.blocked': '阻塞',
  'task.status.paused': '已暂停',
  'task.status.cancelled': '已撤单',

  // store 层可冒泡的诊断文案：GUI 自产文本一律进目录（零豁免——
  // 与"内核文本按原样展示"边界不冲突，这不是内核产生的）
  'store.timeline.duplicateSubscription':
    '订阅 id "{id}" 已存在：先 closeSubscription 再重开，不许静默替换',
} as const;
