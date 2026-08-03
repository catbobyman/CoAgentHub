/**
 * B 形态：工作台 / 项目驾驶舱 / Agent·Repo 资源页（17 号票，SPEC §12.2）。
 *
 * 本文件是主脑放的**挂载契约**：MainView 只 import 这里的导出，props 形状
 * 由主脑钉死。17 号票实现 agent 拥有 gui/src/dashboard/ 整个目录，可以把
 * 实现拆成任意子文件，但对外导出必须保持本文件的组件名与 props 不变；
 * 改契约先报主脑（同 api/contract.ts 的规矩）。
 *
 * 当前全部是编译存根，复用 shell 的占位文案键；实现落地时替换。
 */
import type { ApiClient, TimelineHub } from '../api/contract.js';
import { useT } from '../i18n/index.js';
import type { SelectedObject } from '../shell/routing.js';
import styles from '../shell/shell.module.css';

/** 三件套装配 props：与 MainView 的挂载点一一对应。 */
export interface DashboardMountProps {
  api: ApiClient;
  hub: TimelineHub;
  onSelect: (selected: SelectedObject) => void;
}

/** Workspace 选中 → B 工作台（跨项目、异常、预算、待审批）。 */
export function WorkspaceDashboard(_props: DashboardMountProps) {
  const t = useT();
  return (
    <div className={styles.placeholderPage}>
      <h2 className={styles.placeholderTitle}>{t('shell.workspace.title')}</h2>
      <p className={styles.placeholderBody}>{t('shell.main.workspacePlaceholder')}</p>
    </div>
  );
}

/** Project 选中 → B 执行驾驶舱（五标签：总览｜任务｜团队｜仓库｜活动）。 */
export function ProjectDashboard(props: DashboardMountProps & { projectRef: string }) {
  const t = useT();
  return (
    <div className={styles.placeholderPage}>
      <h2 className={styles.placeholderTitle}>{props.projectRef}</h2>
      <p className={styles.placeholderBody}>{t('shell.main.projectPlaceholder')}</p>
    </div>
  );
}

/** 资源库 Agents 清单（Agent 详情页的入口）。 */
export function AgentsLibrary(_props: DashboardMountProps) {
  const t = useT();
  return (
    <div className={styles.placeholderPage}>
      <h2 className={styles.placeholderTitle}>{t('shell.library.agents')}</h2>
      <p className={styles.placeholderBody}>
        {t('shell.main.libraryPlaceholder', { section: t('shell.library.agents') })}
      </p>
    </div>
  );
}

/** 资源库 Repos 清单（Repository 详情页的入口）。 */
export function ReposLibrary(_props: DashboardMountProps) {
  const t = useT();
  return (
    <div className={styles.placeholderPage}>
      <h2 className={styles.placeholderTitle}>{t('shell.library.repos')}</h2>
      <p className={styles.placeholderBody}>
        {t('shell.main.libraryPlaceholder', { section: t('shell.library.repos') })}
      </p>
    </div>
  );
}

/** Agent 资源详情页。agentRef 是 agent id 或名称（REST :ref 两者都认）。 */
export function AgentDetail(props: DashboardMountProps & { agentRef: string }) {
  return (
    <div className={styles.placeholderPage}>
      <h2 className={styles.placeholderTitle}>{props.agentRef}</h2>
    </div>
  );
}

/** Repository 资源详情页（只读，/api/repos/:name）。 */
export function RepoDetail(props: DashboardMountProps & { repoName: string }) {
  return (
    <div className={styles.placeholderPage}>
      <h2 className={styles.placeholderTitle}>{props.repoName}</h2>
    </div>
  );
}
