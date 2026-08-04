/**
 * 检查器右栏的内容分发（16 号票）：选中对象是 task → TaskInspector；
 * task-diff / task-file 子模式同样挂 TaskInspector（28 号票三档 3A：变更清单
 * 就是 diff 视图的文件切换器，检查器必须在场且知道当前选中项）。
 * 其余对象轻占位——团队 / 会话 / 项目的检查器归 3B，此处写明。
 *
 * 容器（aside、折叠开关）归外壳；本组件只提供内容。整个检查器**零控制按钮**
 * （2026-08-01 裁决：可隐藏面板不承载介入原语）。导航不是介入原语——原型的
 * Changes/Files 条目本就可点，点击只改选中对象，不写内核。
 */
import type { ApiClient, TimelineHub } from '../api/contract.js';
import type { SelectedObject } from '../shell/routing.js';
import { useT } from '../i18n/index.js';
import { TaskInspector } from './TaskInspector.js';
import styles from './inspector.module.css';

/** TaskInspector 能收编的选中态（任务本体 + 两个子模式） */
export type TaskScopedSelection = Extract<
  SelectedObject,
  { kind: 'task' } | { kind: 'task-diff' } | { kind: 'task-file' }
>;

export interface InspectorProps {
  selected: SelectedObject;
  api: ApiClient;
  hub: TimelineHub;
  onSelect: (selected: SelectedObject) => void;
}

export function Inspector(props: InspectorProps) {
  const t = useT();
  const { selected } = props;
  if (selected.kind === 'task' || selected.kind === 'task-diff' || selected.kind === 'task-file') {
    // key 按任务切换重挂：订阅生命周期与内部请求状态都跟着任务走；
    // 子模式切换（task ↔ task-diff ↔ task-file）不重挂，保住已拉取的数据
    return (
      <TaskInspector
        key={selected.id}
        taskId={selected.id}
        api={props.api}
        hub={props.hub}
        selected={selected}
        onSelect={props.onSelect}
      />
    );
  }
  return (
    <p className={styles.placeholder}>
      {selected.kind === 'workspace'
        ? t('inspector.placeholder.workspace')
        : t('inspector.placeholder.other')}
    </p>
  );
}
