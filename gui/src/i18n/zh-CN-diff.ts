/**
 * diff / 任务文件预览面文案分片（28 号票三档 3A）。键一律带 `diff.` 前缀。
 *
 * 边界提醒：patch 正文、文件内容、路径、分支名是数据不是文案，按原样展示。
 * +N/−N 统计是数字符号拼接，不含中文，不进本片（组件直接渲染）。
 */
export const zhDiff = {
  // ---- 变更视图（TaskDiffView） --------------------------------------------
  'diff.loading': '正在加载变更…',
  'diff.loadError': '变更加载失败：{message}',
  'diff.empty': '这个执行现场当前没有代码变更',
  'diff.back': '返回时间流',
  'diff.eyebrow': '代码变更 · {repo}',
  'diff.truncated': 'diff 过大，已截断显示',
  'diff.binary': '二进制文件，不展示内容',
  'diff.producedBy': '由 {repo} 执行现场在当前任务中产生。',
  'diff.baseLabel': '基线 {base}',
  'diff.fileListLabel': '变更文件',

  // ---- 文件预览视图（TaskFileView） ----------------------------------------
  'diff.file.loading': '正在读取文件…',
  'diff.file.loadError': '文件读取失败：{message}',
  'diff.file.truncated': '文件过大，已截断显示',
  'diff.file.eyebrow': '任务目录文件',
  'diff.file.back': '返回时间流',
  'diff.file.empty': '（空文件）',
} as const;
