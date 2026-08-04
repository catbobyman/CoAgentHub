/**
 * 左侧工作树（SPEC §12.1）+ 底部资源库/设置 + Kernel 状态行与全局急停。
 *
 * 树结构由 tree.ts 的纯函数给出，这里只画；选中态即对象路由（无模式切换）。
 * Workspace 根行可点 = 选中 Workspace 根（裁决：不设显式「工作台」导航项）。
 */
import type { ApiClient, ApiErrorShape } from '../api/contract.js';
import { useT } from '../i18n/index.js';
import type { LibrarySection, SelectedObject } from './routing.js';
import { sameSelection } from './routing.js';
import type { TreeNode, TreeSection } from './tree.js';
import type { KernelDaemonSummary } from './useShellData.js';
import { KernelFooter } from './KernelFooter.js';
import styles from './shell.module.css';

// labelKey 收窄成 `shell.library.*`：加一档资源库入口而漏登记文案，会在这里编译不过
const LIBRARY_ENTRIES: Array<{ section: LibrarySection; labelKey: `shell.library.${LibrarySection}` }> = [
  { section: 'skills', labelKey: 'shell.library.skills' },
  { section: 'mcp', labelKey: 'shell.library.mcp' },
  { section: 'agents', labelKey: 'shell.library.agents' },
  { section: 'teams', labelKey: 'shell.library.teams' },
  { section: 'repos', labelKey: 'shell.library.repos' },
  { section: 'spaces', labelKey: 'shell.library.spaces' },
];

/** 状态原文 → 状态点样式。组件不感知主题名，只挑语义档位。 */
function dotClass(status: string | undefined): string | undefined {
  switch (status) {
    case 'blocked':
      return `${styles.statusDot} ${styles.statusDotDanger}`;
    case 'paused':
    case 'revision':
    case 'frozen':
      return `${styles.statusDot} ${styles.statusDotWarn}`;
    case 'submitted':
      return `${styles.statusDot} ${styles.statusDotAccent}`;
    case 'completed':
    case 'cancelled':
    case 'archived':
    case 'closed':
    case 'draft':
      return `${styles.statusDot} ${styles.statusDotMuted}`;
    default:
      return styles.statusDot;
  }
}

export interface SidebarProps {
  tree: TreeSection[];
  loading: boolean;
  loadError: ApiErrorShape | null;
  selected: SelectedObject;
  onSelect: (selected: SelectedObject) => void;
  kernel: KernelDaemonSummary | null;
  api: ApiClient;
  refreshKernel: () => void;
  /** 打开新建项目弹窗（28 号票；弹窗由 Shell 承载，左树只发信号） */
  onCreateProject: () => void;
}

export function Sidebar(props: SidebarProps) {
  const t = useT();

  const renderNode = (node: TreeNode, child: boolean) => {
    const current = sameSelection(node.select, props.selected);
    // 收件箱节点的 label 由目录给（tree.ts 留空避免目录外中文）
    const label = node.key === 'inbox' ? t('shell.tree.inbox') : node.label;
    return (
      <li key={node.key}>
        <button
          type="button"
          className={child ? `${styles.navItem} ${styles.navItemChild}` : styles.navItem}
          aria-current={current ? 'page' : undefined}
          onClick={() => props.onSelect(node.select)}
        >
          {node.status !== undefined ? <span className={dotClass(node.status)} /> : null}
          <span className={styles.navItemText}>{label}</span>
          {node.badge !== undefined && node.badge > 0 ? (
            <span className={styles.count}>{node.badge}</span>
          ) : null}
        </button>
        {node.children !== undefined && node.children.length > 0 ? (
          <ul className={styles.navList}>{node.children.map((c) => renderNode(c, true))}</ul>
        ) : null}
      </li>
    );
  };

  return (
    <aside className={styles.sidebar} aria-label={t('shell.tree.label')}>
      <div className={styles.brand}>
        <span className={styles.logo}>CA</span>
        <span>{t('app.title')}</span>
      </div>

      <button
        type="button"
        className={styles.newWorkButton}
        aria-current={props.selected.kind === 'new-work' ? 'page' : undefined}
        onClick={() => props.onSelect({ kind: 'new-work' })}
      >
        {t('shell.newWork.button')}
      </button>

      <button
        type="button"
        className={styles.workspaceRoot}
        aria-current={props.selected.kind === 'workspace' ? 'page' : undefined}
        onClick={() => props.onSelect({ kind: 'workspace' })}
      >
        <span className={styles.workspaceAvatar}>W</span>
        <span className={styles.workspaceMeta}>
          <span className={styles.workspaceTitle}>{t('shell.workspace.title')}</span>
          <span className={styles.workspaceSubtitle}>{t('shell.workspace.subtitle')}</span>
        </span>
      </button>

      {props.loadError !== null ? (
        <p className={styles.treeError}>
          {t('shell.tree.loadError', { message: props.loadError.message })}
        </p>
      ) : null}

      {props.tree.map((section) => (
        <nav key={section.id} className={styles.navGroup} aria-label={t(section.labelKey)}>
          <span className={styles.navLabel}>
            {t(section.labelKey)}
            {section.id === 'projects' ? (
              <button
                type="button"
                className={styles.navLabelAction}
                aria-label={t('shell.projects.create')}
                title={t('shell.projects.create')}
                onClick={props.onCreateProject}
              >
                +
              </button>
            ) : null}
          </span>
          {section.nodes.length === 0 ? (
            <span className={styles.navEmpty}>
              {props.loading ? t('shell.tree.loading') : t('shell.tree.empty')}
            </span>
          ) : (
            <ul className={styles.navList}>
              {section.nodes.map((node) => renderNode(node, false))}
            </ul>
          )}
        </nav>
      ))}

      <div className={styles.sidebarBottom}>
        <span className={styles.navLabel}>{t('shell.library.title')}</span>
        {LIBRARY_ENTRIES.map((entry) => (
          <button
            key={entry.section}
            type="button"
            className={`${styles.navItem} ${styles.navItemChild}`}
            aria-current={
              sameSelection({ kind: 'library', section: entry.section }, props.selected)
                ? 'page'
                : undefined
            }
            onClick={() => props.onSelect({ kind: 'library', section: entry.section })}
          >
            <span className={styles.navItemText}>{t(entry.labelKey)}</span>
          </button>
        ))}
        <button
          type="button"
          className={styles.navItem}
          aria-current={props.selected.kind === 'settings' ? 'page' : undefined}
          onClick={() => props.onSelect({ kind: 'settings' })}
        >
          <span className={styles.navItemText}>{t('shell.settings')}</span>
        </button>
        <KernelFooter kernel={props.kernel} api={props.api} refreshKernel={props.refreshKernel} />
      </div>
    </aside>
  );
}
