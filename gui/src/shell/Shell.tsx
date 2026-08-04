/**
 * 三栏固定外壳（SPEC §12.1）：左树 / 主视图 / 可折叠检查器。
 *
 * - selectedObject 是唯一路由状态，hash 是它的持久化投影（刷新回位）；
 * - 首启动默认选中 Workspace 根（主视图 = 工作台占位，17 号票）；
 * - 连接横幅挂在上下文栏下方（reconnecting / 补收计数）；
 * - 检查器内容由 ../inspector 提供（task → 四区只读），折叠开关归外壳
 *   （介入原语不放这儿——它可被隐藏）。
 */
import { useEffect, useMemo, useState } from 'react';
import type { ApiClient, TimelineHub } from '../api/contract.js';
import { ProjectCreateDialog } from '../create/index.js';
import { SearchLayer } from '../search/index.js';
import { useT } from '../i18n/index.js';
import { Inspector } from '../inspector/Inspector.js';
import { ConnectionBanner } from './ConnectionBanner.js';
import { MainView } from './MainView.js';
import { Sidebar } from './Sidebar.js';
import { decodeHash, encodeHash, sameSelection, type SelectedObject } from './routing.js';
import { useShellData } from './useShellData.js';
import styles from './shell.module.css';

export interface ShellProps {
  api: ApiClient;
  hub: TimelineHub;
}

export function Shell(props: ShellProps) {
  const t = useT();
  const data = useShellData(props.api, props.hub);
  const [selected, setSelected] = useState<SelectedObject>(
    () => decodeHash(location.hash) ?? { kind: 'workspace' },
  );
  const [inspectorOpen, setInspectorOpen] = useState(true);
  // 新建项目弹窗（28 号票）：左树发信号，Shell 承载——弹窗要盖过三栏，不属于任何一栏
  const [projectDialogOpen, setProjectDialogOpen] = useState(false);
  // 全局搜索浮层（3C）：同款承载理由；它不是 SelectedObject，关掉就没了
  const [searchOpen, setSearchOpen] = useState(false);

  // Cmd/Ctrl+K 开搜索（浮层内部自带 Escape 关与上下键选择）。
  // 挂 document 而不是某个元素：焦点在任何一栏里都要能唤起
  useEffect(() => {
    const onKey = (event: KeyboardEvent): void => {
      if (event.key.toLowerCase() === 'k' && (event.metaKey || event.ctrlKey)) {
        event.preventDefault();
        setSearchOpen(true);
      }
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, []);

  // 地址栏 hash → 选中态（手改地址/前进后退）
  useEffect(() => {
    const onHashChange = (): void => {
      const decoded = decodeHash(location.hash);
      if (decoded !== null) {
        setSelected((prev) => (sameSelection(prev, decoded) ? prev : decoded));
      }
    };
    window.addEventListener('hashchange', onHashChange);
    return () => window.removeEventListener('hashchange', onHashChange);
  }, []);

  const select = (next: SelectedObject): void => {
    setSelected((prev) => (sameSelection(prev, next) ? prev : next));
    const hash = encodeHash(next);
    if (location.hash !== hash) {
      history.replaceState(null, '', hash);
    }
  };

  // 上下文栏标题：树数据里能找到名字就用名字，找不到用 id/名称本体兜底
  const contextTitle = useMemo(() => {
    switch (selected.kind) {
      case 'workspace':
        return t('shell.workspace.title');
      case 'inbox':
        return t('shell.context.inbox');
      case 'new-work':
        return t('shell.context.newWork');
      case 'settings':
        return t('shell.context.settings');
      case 'library':
        return t('shell.context.library', { section: selected.section });
      case 'project':
        return data.sources.projects.find((p) => p.id === selected.id)?.name ?? selected.id;
      case 'task':
      // diff / 文件预览是任务房间的子模式，顶栏标题跟随任务本体
      case 'task-diff':
      case 'task-file':
        return data.sources.tasks.find((task) => task.id === selected.id)?.title ?? selected.id;
      case 'conversation':
        return (
          data.sources.conversations.find((c) => c.id === selected.id)?.title ?? selected.id
        );
      case 'team':
      case 'team-detail':
        return selected.name;
      // 三个资源详情页此前没有标题分支，顶栏一直落空（3B 顺手补的既有账）。
      // 树数据里没有这三类的名字投影，用地址本体兜底——比空标题诚实。
      case 'agent':
        return selected.id;
      case 'repo':
        return selected.name;
      case 'space':
        return selected.id;
    }
  }, [selected, data.sources, t]);

  return (
    <div className={styles.shell}>
      <Sidebar
        tree={data.tree}
        loading={data.loading}
        loadError={data.loadError}
        selected={selected}
        onSelect={select}
        kernel={data.kernel}
        api={props.api}
        refreshKernel={data.refreshKernel}
        onCreateProject={() => setProjectDialogOpen(true)}
      />
      <ProjectCreateDialog
        api={props.api}
        open={projectDialogOpen}
        onClose={() => setProjectDialogOpen(false)}
        onSelect={select}
      />
      {/* 搜索浮层与弹窗同层：盖过三栏，不属于任何一栏（3C 裁决：搜索是瞬时
          动作不是对象，不进 routing——理由见 ../search/index.tsx 头注释） */}
      <SearchLayer
        open={searchOpen}
        onClose={() => setSearchOpen(false)}
        sources={data.sources}
        api={props.api}
        onSelect={select}
      />
      <div className={styles.stage}>
        <header className={styles.contextbar}>
          <h1 className={styles.contextTitle}>
            {contextTitle}
            <span className={styles.contextSubtitle}>{t('shell.topbar.subtitle')}</span>
          </h1>
          <button
            type="button"
            className={styles.iconButton}
            aria-label={t('search.open')}
            onClick={() => setSearchOpen(true)}
          >
            {t('search.open')}
          </button>
          <button
            type="button"
            className={styles.iconButton}
            aria-pressed={inspectorOpen}
            aria-label={inspectorOpen ? t('shell.inspector.collapse') : t('shell.inspector.expand')}
            onClick={() => setInspectorOpen((open) => !open)}
          >
            {inspectorOpen ? t('shell.inspector.collapse') : t('shell.inspector.expand')}
          </button>
        </header>
        <ConnectionBanner hub={props.hub} />
        <div
          className={
            inspectorOpen ? styles.stageBody : `${styles.stageBody} ${styles.stageBodyNoInspector}`
          }
        >
          <main className={styles.main} aria-label={t('shell.main.label')}>
            <MainView selected={selected} api={props.api} hub={props.hub} onSelect={select} />
          </main>
          {inspectorOpen ? (
            <aside className={styles.inspector} aria-label={t('shell.inspector.label')}>
              <Inspector selected={selected} api={props.api} hub={props.hub} onSelect={select} />
            </aside>
          ) : null}
        </div>
      </div>
    </div>
  );
}
