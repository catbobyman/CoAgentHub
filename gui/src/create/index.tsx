/**
 * 创建面（28 号票一档）的挂载契约。**组件名与 props 由主脑钉死**，
 * 实现（impl-28 agent）落地后本文件改成再导出——17/18/27 同型做法。
 *
 * - NewWorkPage：新建工作整页（路由伪对象 `{kind:'new-work'}`）。
 *   双模式（Manager 规划 / 直接指定 Agent）走 `POST /api/work`：
 *   Manager 模式 `{request, requireManager:true}` → 成功后 onSelect 进
 *   `{kind:'conversation', id: res.conversation.id}`；
 *   直接模式 `{request, agent, direct:true, requiresHumanAcceptance, title?}` →
 *   onSelect 进 `{kind:'task', id: res.task.id}`。
 *   Manager 未创建（/api/status 的 manager.present === false）时 Manager 模式
 *   禁用并给理由文案（裁决 2：不藏不装，不做一键初始化）。
 * - ProjectCreateDialog：新建项目弹窗（shell/Dialog 原语承载）。
 *   `POST /api/projects {name, goal?, activate:true}` → 成功后 onSelect 进
 *   `{kind:'project', id}` 并 onClose。原型的「仓库目录」「执行策略」两字段
 *   是虚构的，弃（裁决 4）。
 */
import type { ApiClient } from '../api/contract.js';
import type { SelectedObject } from '../shell/routing.js';
import { useT } from '../i18n/index.js';

export interface NewWorkPageProps {
  api: ApiClient;
  onSelect: (selected: SelectedObject) => void;
}

export interface ProjectCreateDialogProps {
  api: ApiClient;
  open: boolean;
  onClose: () => void;
  onSelect: (selected: SelectedObject) => void;
}

export function NewWorkPage(_props: NewWorkPageProps) {
  const t = useT();
  return <p>{t('create.stub')}</p>;
}

export function ProjectCreateDialog(props: ProjectCreateDialogProps) {
  const t = useT();
  if (!props.open) return null;
  return <p>{t('create.stub')}</p>;
}
