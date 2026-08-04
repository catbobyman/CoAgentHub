/**
 * 任务 diff / 文件预览面（28 号票三档 3A）的挂载契约。主脑持有：
 * 导出名与 props 形状是 MainView 的接线依据，实现方不得改签名。
 *
 * - TaskDiffView：`{kind:'task-diff'}` 的主视图。吃内核
 *   `GET /api/tasks/:id/worktrees/:repo/diff`（无 file 参数拿变更清单，
 *   带 file 参数拿单文件 raw patch），GUI 侧纯函数解析成行模型渲染。
 *   file 缺省落第一个变更文件（原型 DiffPreview 回落规则）。
 * - TaskFileView：`{kind:'task-file'}` 的主视图。吃
 *   `GET /api/tasks/:id/files/content?path=`，只读文本预览。
 *
 * 两个视图都是任务房间的全屏子模式（原型：diff 顶替时间流、藏 composer——
 * 实现为独立路由 kind，「返回时间流」= onSelect({kind:'task', id})）。
 */
import type { ApiClient, TimelineHub } from '../api/contract.js';
import type { SelectedObject } from '../shell/routing.js';

export interface TaskDiffViewProps {
  taskId: string;
  repo: string;
  /** 缺省 = 落第一个变更文件 */
  file?: string;
  api: ApiClient;
  hub: TimelineHub;
  onSelect: (selected: SelectedObject) => void;
}

export interface TaskFileViewProps {
  taskId: string;
  path: string;
  api: ApiClient;
  hub: TimelineHub;
  onSelect: (selected: SelectedObject) => void;
}

export { TaskDiffView } from './TaskDiffView.js';
export { TaskFileView } from './TaskFileView.js';
