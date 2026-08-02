/**
 * 检查器右栏的内容分发（16 号票）：选中对象是 task → TaskInspector 四区；
 * 其余对象轻占位——团队 / 会话 / 项目的检查器归后续票（17/18），此处写明。
 *
 * 容器（aside、折叠开关）归外壳；本组件只提供内容。整个检查器**零控制按钮**
 * （2026-08-01 裁决：可隐藏面板不承载介入原语）。
 */
import type { ApiClient, TimelineHub } from '../api/contract.js';
import type { SelectedObject } from '../shell/routing.js';
import { useT } from '../i18n/index.js';
import { TaskInspector } from './TaskInspector.js';
import styles from './inspector.module.css';

export interface InspectorProps {
  selected: SelectedObject;
  api: ApiClient;
  hub: TimelineHub;
}

export function Inspector(props: InspectorProps) {
  const t = useT();
  const { selected } = props;
  if (selected.kind === 'task') {
    // key 按任务切换重挂：订阅生命周期与内部请求状态都跟着任务走
    return (
      <TaskInspector key={selected.id} taskId={selected.id} api={props.api} hub={props.hub} />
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
