/**
 * 检查器右栏的内容分发（16 号票起，3A/3B 补齐）。
 *
 * - task / task-diff / task-file → TaskInspector 七区（16 号票四区 + 3A 三区）；
 * - conversation → ConversationInspector（3B）；
 * - team（频道时间流）→ TeamInspector（3B）；
 * - project → ProjectInspector（3B）；
 * - 其余（workspace / 资源页 / 设置）→ 轻占位。
 *
 * 容器（aside、折叠开关）归外壳；本组件只提供内容。整个检查器**零控制按钮**
 * （2026-08-01 裁决：可隐藏面板不承载介入原语）。导航不是介入原语——3A 起
 * Changes/Files 条目可点，3B 的检查器同样只导航不写内核：
 * 会话成员要增删就跳它的协作空间详情页（一档已建的连线），团队编制要改
 * 就跳团队详情页，检查器自己一个写请求都不发。
 *
 * team-detail 刻意**不进**检查器：那本身就是一整页团队信息，右栏再放一份
 * 同样的内容是重复而不是补充。
 */
import type { ApiClient, TimelineHub } from '../api/contract.js';
import type { SelectedObject } from '../shell/routing.js';
import { useT } from '../i18n/index.js';
import { TaskInspector } from './TaskInspector.js';
import { ConversationInspector } from './ConversationInspector.js';
import { TeamInspector } from './TeamInspector.js';
import { ProjectInspector } from './ProjectInspector.js';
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
  if (selected.kind === 'conversation') {
    return (
      <ConversationInspector
        key={selected.id}
        conversationId={selected.id}
        api={props.api}
        hub={props.hub}
        onSelect={props.onSelect}
      />
    );
  }
  if (selected.kind === 'team') {
    return (
      <TeamInspector
        key={selected.name}
        teamName={selected.name}
        api={props.api}
        hub={props.hub}
        onSelect={props.onSelect}
      />
    );
  }
  if (selected.kind === 'project') {
    return (
      <ProjectInspector
        key={selected.id}
        projectRef={selected.id}
        api={props.api}
        hub={props.hub}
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
