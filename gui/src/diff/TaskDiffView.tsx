/**
 * TaskDiffView：`{kind:'task-diff'}` 的主视图（28 号票三档 3A；挂载契约见 ./index.tsx）。
 *
 * 数据流两段：先拉变更清单（无 file 参数），props.file 缺省回落 files[0]；
 * 再拉当前文件 raw patch，diff-logic.parseUnifiedDiff 解析成行模型渲染。
 * MainView 的 key 只含 taskId+repo：同现场内切文件不重挂，靠 currentFile
 * 变化触发 patch 重拉，渲染侧用 `patch.file === currentFile` 守卫防串台。
 *
 * 刷新：事件只当刷新铃（16-api-surface.md §6）——task.worktree.* 或
 * agent.tool.result 到达即版本号 +1，两段 GET 都重拉；不做乐观更新。
 * 内核 409（worktree_unavailable 等）走通用错误行如实展示错误体 message。
 */
import { useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import type { KernelEvent } from '../../../src/kernel/events/types.js';
import { useT } from '../i18n/index.js';
import { errorText } from '../api/error-text.js';
import { refreshVersion } from '../store/event-refresh.js';
import {
  diffFilePatchPath,
  diffSubscriptionId,
  diffSummaryPath,
  diffToolsSubscriptionId,
  fallbackFile,
  isDiffRefreshEvent,
  parseUnifiedDiff,
  shortHash,
  splitPath,
} from './diff-logic.js';
import type { TaskDiffViewProps } from './index.js';
import styles from './diff.module.css';

const NO_EVENTS: readonly KernelEvent[] = [];

// ---------------------------------------------------------------------------
// 响应形状（主脑钉死的内核端点契约；只声明用到的字段）
// ---------------------------------------------------------------------------

interface DiffFileEntry {
  path: string;
  status: 'A' | 'M' | 'D';
  /** numstat 对二进制给 '-'，内核映射为 null */
  additions: number | null;
  deletions: number | null;
}

interface DiffSummary {
  taskId: string;
  repoName: string;
  base: string;
  files: DiffFileEntry[];
  totalAdditions: number;
  totalDeletions: number;
}

interface DiffFilePatch {
  taskId: string;
  repoName: string;
  base: string;
  file: string;
  patch: string;
  truncated: boolean;
}

export function TaskDiffView(props: TaskDiffViewProps) {
  const t = useT();
  const { taskId, repo, api, hub, onSelect } = props;
  const subscriptionId = diffSubscriptionId(taskId);

  // 刷新铃订阅：快照全靠 REST，事件不回放历史，since:null 只要新事件
  useEffect(() => {
    hub.open({ id: subscriptionId, filter: { taskId }, since: null });
    return () => hub.close(subscriptionId);
    // taskId 的身份已拼进 subscriptionId（照 TaskInspector 的订阅写法）
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [hub, subscriptionId]);

  const state = useSyncExternalStore(hub.subscribe, hub.getState);
  const events = state.subscriptions[subscriptionId]?.events ?? NO_EVENTS;
  const taskVersion = useMemo(() => refreshVersion(events, isDiffRefreshEvent), [events]);

  // ---- 执行者工具事件订阅（主脑复核修正）----------------------------------
  // 工具事件不挂 taskId，上面的主订阅收不到 agent.tool.result——Agent 边干活
  // diff 边变的场景全靠这路铃。执行者从详情拿（只为拿 assignee，失败静默降级：
  // 铃少一路，worktree 事件那路还在，不值得为增强铃挂错误面）
  const [assignee, setAssignee] = useState<string | null>(null);
  useEffect(() => {
    let cancelled = false;
    void api
      .get<{ assigneeAgentId: string | null }>(`/api/tasks/${encodeURIComponent(taskId)}`)
      .then((detail) => {
        if (!cancelled) setAssignee(detail.assigneeAgentId);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [api, taskId]);

  useEffect(() => {
    if (assignee === null) return;
    const id = diffToolsSubscriptionId(taskId);
    hub.open({ id, filter: { agentId: assignee, types: ['agent.tool.result'] }, since: null });
    return () => hub.close(id);
  }, [hub, taskId, assignee]);

  const toolEvents = state.subscriptions[diffToolsSubscriptionId(taskId)]?.events ?? NO_EVENTS;
  const toolsVersion = useMemo(
    () => refreshVersion(toolEvents, isDiffRefreshEvent),
    [toolEvents],
  );
  const version = taskVersion + toolsVersion;

  // ---- 第一段：变更清单 ----------------------------------------------------
  const [summary, setSummary] = useState<DiffSummary | null>(null);
  const [summaryError, setSummaryError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    void api
      .get<DiffSummary>(diffSummaryPath(taskId, repo))
      .then((loaded) => {
        if (cancelled) return;
        setSummary(loaded);
        setSummaryError(null);
      })
      .catch((error: unknown) => {
        if (!cancelled) setSummaryError(errorText(error));
      });
    return () => {
      cancelled = true;
    };
  }, [api, taskId, repo, version]);

  const currentFile = fallbackFile(summary?.files ?? [], props.file);

  // ---- 第二段：当前文件 patch ----------------------------------------------
  const [filePatch, setFilePatch] = useState<DiffFilePatch | null>(null);
  const [patchError, setPatchError] = useState<string | null>(null);

  useEffect(() => {
    if (currentFile === null) return;
    let cancelled = false;
    // 换文件/刷新时清掉旧错误；旧内容留着（渲染侧按 file 守卫），刷新不闪白
    setPatchError(null);
    void api
      .get<DiffFilePatch>(diffFilePatchPath(taskId, repo, currentFile))
      .then((loaded) => {
        if (cancelled) return;
        setFilePatch(loaded);
        setPatchError(null);
      })
      .catch((error: unknown) => {
        if (!cancelled) setPatchError(errorText(error));
      });
    return () => {
      cancelled = true;
    };
  }, [api, taskId, repo, currentFile, version]);

  // 防串台守卫：MainView key 不含 file，切文件不重挂，旧 patch 可能还在 state 里
  const patchLoaded = filePatch !== null && filePatch.file === currentFile ? filePatch : null;
  const parsed = useMemo(
    () => (patchLoaded === null ? null : parseUnifiedDiff(patchLoaded.patch)),
    [patchLoaded],
  );

  // ---- 渲染 ---------------------------------------------------------------
  const { dir, name } = currentFile !== null ? splitPath(currentFile) : { dir: '', name: repo };
  const stat = summary?.files.find((entry) => entry.path === currentFile) ?? null;

  return (
    <div className={styles.page}>
      <div className={styles.head}>
        <div className={styles.headLead}>
          <p className={styles.eyebrow}>
            {t('diff.eyebrow', { repo })}
            {dir !== '' ? (
              <span className={styles.eyebrowDir}>
                {' · '}
                {dir}
              </span>
            ) : null}
          </p>
          <h2 className={styles.title}>{name}</h2>
        </div>
        <div className={styles.actions}>
          {stat !== null ? (
            <span className={styles.stats}>
              {stat.additions !== null ? (
                <span className={styles.plus}>+{stat.additions}</span>
              ) : null}
              {/* del=0 不渲染负项（原型规则）；负号用 U+2212 */}
              {stat.deletions !== null && stat.deletions !== 0 ? (
                <span className={styles.minus}>
                  {'−'}
                  {stat.deletions}
                </span>
              ) : null}
            </span>
          ) : null}
          {summary !== null ? (
            <span className={styles.baseBadge}>
              {t('diff.baseLabel', { base: shortHash(summary.base) })}
            </span>
          ) : null}
          <button
            type="button"
            className={styles.backButton}
            onClick={() => onSelect({ kind: 'task', id: taskId })}
          >
            {t('diff.back')}
          </button>
        </div>
      </div>

      {summaryError !== null ? (
        <p className={styles.error}>{t('diff.loadError', { message: summaryError })}</p>
      ) : summary === null ? (
        <p className={styles.loading}>{t('diff.loading')}</p>
      ) : summary.files.length === 0 ? (
        <p className={styles.empty}>{t('diff.empty')}</p>
      ) : patchError !== null ? (
        <p className={styles.error}>{t('diff.loadError', { message: patchError })}</p>
      ) : patchLoaded === null || parsed === null ? (
        <p className={styles.loading}>{t('diff.loading')}</p>
      ) : parsed.isBinary ? (
        <p className={styles.empty}>{t('diff.binary')}</p>
      ) : (
        <>
          {patchLoaded.truncated ? <p className={styles.notice}>{t('diff.truncated')}</p> : null}
          <div className={styles.diff}>
            {parsed.lines.map((line, index) =>
              line.type === 'hunk' ? (
                <div key={index} className={styles.hunkRow}>
                  {line.text}
                </div>
              ) : (
                <div
                  key={index}
                  className={`${styles.row} ${
                    line.type === 'added'
                      ? styles.added
                      : line.type === 'removed'
                        ? styles.removed
                        : ''
                  }`}
                >
                  {/* 新增行旧行号位留空、删除行新行号位留空（null → 空串） */}
                  <span className={styles.ln}>{line.oldLine ?? ''}</span>
                  <span className={styles.ln}>{line.newLine ?? ''}</span>
                  <span className={styles.text}>{line.text}</span>
                </div>
              ),
            )}
          </div>
          {/* 尾注只随真渲染出来的 diff 出现——错误/空态下它是无中生有（实机抓的瑕疵） */}
          <p className={styles.footer}>{t('diff.producedBy', { repo })}</p>
        </>
      )}
    </div>
  );
}
