/**
 * Changes 区（28 号票三档 3A）：各 active 执行现场的变更文件清单。
 *
 * 取数：GET /api/tasks/:id/worktrees（台账 REST 出口）→ 对每个 active 现场
 * GET /api/tasks/:id/worktrees/:repo/diff（无 file 参数 = numstat 清单）。
 * 事件只当刷新铃：isChangesRefreshEvent 命中即由父组件递增 version 触发重拉，
 * 不做乐观更新；旧数据在新数据到达前保留（与既有各区同款，不闪 loading）。
 *
 * 条目是导航按钮（点击 → task-diff 子模式，变更清单就是 diff 视图的文件切换器），
 * 不是控制按钮——检查器零控制按钮红线不涉导航（Inspector.tsx 头注释）。
 */
import { useEffect, useState, type ReactNode } from 'react';
import type { ApiClient } from '../api/contract.js';
import type { SelectedObject } from '../shell/routing.js';
import { useT, type MessageKey } from '../i18n/index.js';
import { errorText } from '../api/error-text.js';
import {
  changeRowsForRepo,
  taskWorktreeDiffPath,
  taskWorktreesPath,
  type ChangeRowModel,
  type DiffFileEntry,
  type SelectionLike,
} from './inspector-logic.js';
import styles from './inspector.module.css';

// ---------------------------------------------------------------------------
// 响应形状（只声明用到的字段）
// ---------------------------------------------------------------------------

interface WorktreeApiItem {
  repoName: string;
  state: string;
  clean: boolean | null;
  cleanDetail: string | null;
}

interface WorktreesResponse {
  taskId: string;
  worktrees: WorktreeApiItem[];
}

interface DiffSummaryResponse {
  files: DiffFileEntry[];
}

/** 每个 active 仓的 diff 拉取结局：清单或错误（单仓失败不拖垮整区）。 */
type DiffOutcome = { files: DiffFileEntry[] } | { error: string };

interface ChangesData {
  worktrees: WorktreeApiItem[];
  diffs: ReadonlyMap<string, DiffOutcome>;
}

/** 非 active 现场的状态标签（复用 Worktrees 区的状态键；认不出原样透传）。 */
const STATE_LABEL: Record<string, MessageKey> = {
  active: 'inspector.worktrees.state.active',
  kept: 'inspector.worktrees.state.kept',
  archived: 'inspector.worktrees.state.archived',
  removed: 'inspector.worktrees.state.removed',
  cleanup_failed: 'inspector.worktrees.state.cleanup_failed',
};

export function ChangesSection(props: {
  taskId: string;
  api: ApiClient;
  /** 刷新版本号（isChangesRefreshEvent 命中计数），变了就重拉 */
  version: number;
  selected: SelectionLike;
  onSelect: (selected: SelectedObject) => void;
}) {
  const t = useT();
  const { taskId, api, version, selected, onSelect } = props;

  const [data, setData] = useState<ChangesData | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    void api
      .get<WorktreesResponse>(taskWorktreesPath(taskId))
      .then(async (response) => {
        const active = response.worktrees.filter((worktree) => worktree.state === 'active');
        const outcomes = await Promise.all(
          active.map(async (worktree): Promise<readonly [string, DiffOutcome]> => {
            try {
              const diff = await api.get<DiffSummaryResponse>(
                taskWorktreeDiffPath(taskId, worktree.repoName),
              );
              return [worktree.repoName, { files: diff.files }] as const;
            } catch (diffError: unknown) {
              return [worktree.repoName, { error: errorText(diffError) }] as const;
            }
          }),
        );
        if (cancelled) return;
        setData({ worktrees: response.worktrees, diffs: new Map(outcomes) });
        setError(null);
      })
      .catch((loadError: unknown) => {
        if (!cancelled) setError(errorText(loadError));
      });
    return () => {
      cancelled = true;
    };
  }, [api, taskId, version]);

  function stateLabel(state: string): string {
    const key = STATE_LABEL[state];
    // 认不出的台账状态原样直显（内核文本不猜标签）
    return key !== undefined ? t(key) : state;
  }

  function changeRow(row: ChangeRowModel): ReactNode {
    return (
      <button
        key={row.path}
        type="button"
        className={styles.changeRow}
        aria-current={row.current ? 'true' : undefined}
        aria-label={t('inspector.changes.open', { file: row.path })}
        onClick={() =>
          onSelect({ kind: 'task-diff', id: taskId, repo: row.repoName, file: row.path })
        }
      >
        <span className={styles.changeMain}>
          <span className={styles.changeName}>{row.fileName}</span>
          {row.dirPath !== '' ? <span className={styles.changeDir}>{row.dirPath}</span> : null}
        </span>
        <span className={styles.changeStats}>
          {row.stats.kind === 'binary' ? (
            <span className={styles.changeBinary}>{t('inspector.changes.binary')}</span>
          ) : (
            <>
              <span className={styles.plus}>{`+${row.stats.additions}`}</span>
              {/* del=0 整个不渲染负项；负号是 U+2212（数学负号，非连字符） */}
              {row.stats.deletions > 0 ? (
                <span className={styles.minus}>{`−${row.stats.deletions}`}</span>
              ) : null}
            </>
          )}
        </span>
      </button>
    );
  }

  /** 单个现场的区内内容（非 active → 不可查说明；active → 清单/空态/错误）。 */
  function repoBody(worktree: WorktreeApiItem): ReactNode {
    if (worktree.state !== 'active') {
      return (
        <p className={styles.empty}>
          {t('inspector.changes.unavailable', { state: stateLabel(worktree.state) })}
        </p>
      );
    }
    const outcome = data?.diffs.get(worktree.repoName);
    if (outcome === undefined) {
      return <p className={styles.loading}>{t('inspector.changes.loading')}</p>;
    }
    if ('error' in outcome) {
      return (
        <p className={styles.error}>{t('inspector.changes.loadError', { message: outcome.error })}</p>
      );
    }
    if (outcome.files.length === 0) {
      return <p className={styles.empty}>{t('inspector.changes.empty')}</p>;
    }
    return changeRowsForRepo(worktree.repoName, outcome.files, selected).map(changeRow);
  }

  let body: ReactNode;
  let changedCount = 0;
  if (error !== null) {
    body = <p className={styles.error}>{t('inspector.changes.loadError', { message: error })}</p>;
  } else if (data === null) {
    body = <p className={styles.loading}>{t('inspector.changes.loading')}</p>;
  } else if (data.worktrees.length === 0) {
    body = <p className={styles.empty}>{t('inspector.changes.noWorktree')}</p>;
  } else {
    for (const outcome of data.diffs.values()) {
      if ('files' in outcome) changedCount += outcome.files.length;
    }
    // 多仓才起分组小标题（repoName 是数据不是文案，直接渲染）
    const grouped = data.worktrees.length > 1;
    body = (
      <div className={styles.changeList}>
        {data.worktrees.map((worktree) => (
          <div key={worktree.repoName}>
            {grouped ? <h3 className={styles.repoGroup}>{worktree.repoName}</h3> : null}
            {repoBody(worktree)}
          </div>
        ))}
      </div>
    );
  }

  return (
    <section className={styles.section} aria-label={t('inspector.changes.title')}>
      <h2 className={styles.sectionTitle}>
        {t('inspector.changes.title')}
        {changedCount > 0 ? <span className={styles.count}>{changedCount}</span> : null}
      </h2>
      {body}
    </section>
  );
}
