/**
 * TaskInspector：选中对象是 task / task-diff / task-file 时的检查器右栏内容
 * （16 号票四区 + 28 号票三档 3A 三区）。
 *
 * 七个区，**全只读、零控制按钮**（2026-08-01 裁决：检查器可被顶栏开关隐藏，
 * 介入原语是安全入口，不得依赖可隐藏面板——控制全在 TaskMetaBar。
 * Changes/Files 的条目是导航按钮，导航不算控制，见 Inspector.tsx 头注释）：
 *
 * 1. 状态区：GET /api/tasks/:id（与 MetaBar 各拉各的，不共享缓存——票面允许）；
 *    task.status.changed / lifecycle / result.submitted 事件到达即重拉，不做乐观更新。
 * 2. 参与者区：任务线程空间成员（GET /api/spaces/task:<id>，resolve 见
 *    spaces/service.ts:160-184）；每行名字 + 角色 + addedBy 来源；derived 只读说明。
 * 3. 执行现场区（Worktrees）：从任务订阅的 task.worktree.* 事件纯函数还原台账
 *    （worktree-ledger.ts）；列表设计不写死单仓。
 * 4. Context 区（3A）：任务规格/执行计划/验收方式/结果文档的在场与状态——
 *    复用详情请求 + 任务目录清单请求（与 Files 区共用一份），ContextSection.tsx。
 * 5. Changes 区（3A）：各 active 现场的变更文件清单，点击进 task-diff 子模式，
 *    ChangesSection.tsx 自拉 /worktrees + /diff，isChangesRefreshEvent 当刷新铃。
 * 6. Files 区（3A）：任务目录八项协议投影，present 文件与目录一层子行可点进
 *    task-file 预览，FilesSection.tsx；清单本组件拉（isFilesRefreshEvent 当刷新铃）。
 * 7. 厂商池区：GET /api/quota/pools 快照；notification.quota.* 事件（不挂 taskId，
 *    单开 types 过滤订阅）到达即重拉；frozen 醒目。
 *
 * 订阅：任务事件订阅 inspector:task:<id>（与房间的 room:task:<id> 并存，
 * 一条 WS 连接多路复用，api/ws.ts 的既有设计），厂商池订阅 inspector:quota
 * （since:null 只要新事件——快照来自 REST，事件只当刷新铃）。
 */
import { useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import type { ApiClient, TimelineHub } from '../api/contract.js';
import type { KernelEvent } from '../../../src/kernel/events/types.js';
import { useT, formatDateTime, formatNumber, type MessageKey } from '../i18n/index.js';
import { errorText } from '../api/error-text.js';
import { isTaskDetailRefreshEvent } from '../store/task-refresh.js';
import {
  asTaskStatus,
  taskStatusMessageKey,
  taskStatusTone,
  type TaskStatusTone,
} from '../store/task-status.js';
import {
  QUOTA_SUBSCRIPTION_ID,
  inspectorQuotaOpenInput,
  inspectorSubscriptionId,
  isChangesRefreshEvent,
  isFilesRefreshEvent,
  isMembersRefreshEvent,
  isQuotaRefreshEvent,
  inspectorToolsOpenInput,
  inspectorToolsSubscriptionId,
  memberSource,
  refreshVersion,
  taskFilesPath,
  taskSpaceDetailPath,
  type TaskFileEntry,
} from './inspector-logic.js';
import { worktreeLedger, type WorktreeLedgerRow } from './worktree-ledger.js';
import { ContextSection } from './ContextSection.js';
import { ChangesSection } from './ChangesSection.js';
import { FilesSection } from './FilesSection.js';
import styles from './inspector.module.css';

const NO_EVENTS: readonly KernelEvent[] = [];

// ---------------------------------------------------------------------------
// 响应形状（只声明用到的字段；线上字段一律小驼峰）
// ---------------------------------------------------------------------------

interface TaskDetail {
  id: string;
  title: string;
  status: string;
  revisionCount: number;
  chainDepth: number;
  lastNote: string | null;
  createdAt: string;
  updatedAt: string;
  /** SPEC §5：关单前是否必须人放行（Context 区"验收方式"行，tasks/types.ts:32） */
  requiresHumanAcceptance: boolean;
  /** 执行者（改派会换人）：工具事件刷新铃按它开订阅（工具事件不挂 taskId） */
  assigneeAgentId: string | null;
  /** spec.md 正文（磁盘文件随详情读出，task-routes.ts:150）；读不到为 null */
  spec: string | null;
  /** result.md 的结构化投影（status 是内核文本原样）；未提交为 null */
  result: { status: string; summary: string } | null;
}

interface SpaceMemberItem {
  type: 'human' | 'agent' | 'team';
  id: string;
  addedBy: string;
  addedAt: string;
}

interface SpaceDetailResponse {
  space: { id: string; status: string };
  members: SpaceMemberItem[];
  nextCursor: unknown;
  memberCount: number;
}

interface AgentListItem {
  id: string;
  name: string;
  role: string;
  state: string;
}

interface QuotaPool {
  vendor: string;
  maxConcurrent: number;
  inFlight: number;
  pending: number;
  frozen: boolean;
  resetAtEpochSec: number | null;
}

// ---------------------------------------------------------------------------
// 状态标签
// ---------------------------------------------------------------------------

/** 语义色调 → 本组件 css module 的徽章类（tone 语义在 store/task-status，绑定在视图层）。 */
const TONE_BADGE_CLASS: Record<TaskStatusTone, string> = {
  neutral: '',
  accent: styles.badgeAccent ?? '',
  warn: styles.badgeWarn ?? '',
  ok: styles.badgeOk ?? '',
  danger: styles.badgeDanger ?? '',
};

const WORKTREE_STATE_LABEL: Record<WorktreeLedgerRow['state'], MessageKey> = {
  active: 'inspector.worktrees.state.active',
  kept: 'inspector.worktrees.state.kept',
  archived: 'inspector.worktrees.state.archived',
  removed: 'inspector.worktrees.state.removed',
  cleanup_failed: 'inspector.worktrees.state.cleanup_failed',
};

const WORKTREE_STATE_TONE: Record<WorktreeLedgerRow['state'], string> = {
  active: 'badgeAccent',
  kept: 'badgeWarn',
  archived: '',
  removed: '',
  cleanup_failed: 'badgeDanger',
};

// ---------------------------------------------------------------------------
// 组件
// ---------------------------------------------------------------------------

export function TaskInspector(props: {
  taskId: string;
  api: ApiClient;
  hub: TimelineHub;
  /** 当前选中态（含 diff/文件预览子模式）：Changes/Files 条目据此点亮 aria-current（3A） */
  selected: import('./Inspector.js').TaskScopedSelection;
  /** 条目导航唯一通道（3A）：Changes → task-diff，Files → task-file */
  onSelect: (selected: import('../shell/routing.js').SelectedObject) => void;
}) {
  const t = useT();
  const { taskId, api, hub } = props;
  const subscriptionId = inspectorSubscriptionId(taskId);

  // 任务事件订阅：since:0 从头补收（worktree 台账要完整历史才还原得出来）
  useEffect(() => {
    hub.open({ id: subscriptionId, filter: { taskId }, since: 0 });
    return () => hub.close(subscriptionId);
    // taskId 的身份已拼进 subscriptionId
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [hub, subscriptionId]);

  // 厂商池刷新订阅：quota 事件不挂 taskId，单开 types 过滤；只要新事件
  useEffect(() => {
    hub.open(inspectorQuotaOpenInput());
    return () => hub.close(QUOTA_SUBSCRIPTION_ID);
  }, [hub]);

  const state = useSyncExternalStore(hub.subscribe, hub.getState);
  const events = state.subscriptions[subscriptionId]?.events ?? NO_EVENTS;
  const quotaEvents = state.subscriptions[QUOTA_SUBSCRIPTION_ID]?.events ?? NO_EVENTS;

  const detailVersion = useMemo(() => refreshVersion(events, isTaskDetailRefreshEvent), [events]);
  const membersVersion = useMemo(() => refreshVersion(events, isMembersRefreshEvent), [events]);
  const quotaVersion = useMemo(() => refreshVersion(quotaEvents, isQuotaRefreshEvent), [quotaEvents]);
  const taskChangesVersion = useMemo(() => refreshVersion(events, isChangesRefreshEvent), [events]);
  const taskFilesVersion = useMemo(() => refreshVersion(events, isFilesRefreshEvent), [events]);
  const ledger = useMemo(() => worktreeLedger(events), [events]);

  // ---- 状态区：任务详情 ----------------------------------------------------
  const [detail, setDetail] = useState<TaskDetail | null>(null);
  const [detailError, setDetailError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    void api
      .get<TaskDetail>(`/api/tasks/${encodeURIComponent(taskId)}`)
      .then((loaded) => {
        if (cancelled) return;
        setDetail(loaded);
        setDetailError(null);
      })
      .catch((error: unknown) => {
        if (!cancelled) setDetailError(errorText(error));
      });
    return () => {
      cancelled = true;
    };
  }, [api, taskId, detailVersion]);

  // ---- 执行者工具事件订阅（Changes/Files 的合并刷新铃，主脑复核修正） --------
  // 工具事件不挂 taskId（agents/events.ts:toKernelEventInput 只挂 agentId 等），
  // 主订阅收不到 agent.tool.result；改派换人时 assignee 变化，effect 先关再开
  const assignee = detail?.assigneeAgentId ?? null;
  useEffect(() => {
    if (assignee === null) return;
    hub.open(inspectorToolsOpenInput(taskId, assignee));
    return () => hub.close(inspectorToolsSubscriptionId(taskId));
  }, [hub, taskId, assignee]);

  const toolEvents = state.subscriptions[inspectorToolsSubscriptionId(taskId)]?.events ?? NO_EVENTS;
  const toolsVersion = useMemo(
    () => refreshVersion(toolEvents, isChangesRefreshEvent),
    [toolEvents],
  );
  const changesVersion = taskChangesVersion + toolsVersion;
  const filesVersion = taskFilesVersion + toolsVersion;

  // ---- 参与者区：线程空间成员 + Agent 画像（名字/角色） ---------------------
  const [members, setMembers] = useState<SpaceDetailResponse | null>(null);
  const [membersError, setMembersError] = useState<string | null>(null);
  const [agents, setAgents] = useState<Map<string, AgentListItem> | null>(null);

  useEffect(() => {
    let cancelled = false;
    void api
      .get<SpaceDetailResponse>(taskSpaceDetailPath(taskId))
      .then((loaded) => {
        if (cancelled) return;
        setMembers(loaded);
        setMembersError(null);
      })
      .catch((error: unknown) => {
        if (!cancelled) setMembersError(errorText(error));
      });
    return () => {
      cancelled = true;
    };
  }, [api, taskId, membersVersion]);

  useEffect(() => {
    let cancelled = false;
    void api
      .get<{ agents: AgentListItem[] }>('/api/agents')
      .then((response) => {
        if (cancelled) return;
        setAgents(new Map(response.agents.map((agent) => [agent.id, agent])));
      })
      .catch(() => {
        // Agent 画像只是名字/角色的补充展示；拉不到时成员行退回显示原始 id，不报错打断
        if (!cancelled) setAgents(new Map());
      });
    return () => {
      cancelled = true;
    };
  }, [api, taskId, membersVersion]);

  // ---- 任务目录清单（3A）：Context 与 Files 两区共用同一份请求 -------------
  const [filesEntries, setFilesEntries] = useState<TaskFileEntry[] | null>(null);
  const [filesError, setFilesError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    void api
      .get<{ taskId: string; entries: TaskFileEntry[] }>(taskFilesPath(taskId))
      .then((response) => {
        if (cancelled) return;
        setFilesEntries(response.entries);
        setFilesError(null);
      })
      .catch((error: unknown) => {
        if (!cancelled) setFilesError(errorText(error));
      });
    return () => {
      cancelled = true;
    };
  }, [api, taskId, filesVersion]);

  // ---- 厂商池区 -----------------------------------------------------------
  const [pools, setPools] = useState<QuotaPool[] | null>(null);
  const [poolsError, setPoolsError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    void api
      .get<{ pools: QuotaPool[] }>('/api/quota/pools')
      .then((response) => {
        if (cancelled) return;
        setPools(response.pools);
        setPoolsError(null);
      })
      .catch((error: unknown) => {
        if (!cancelled) setPoolsError(errorText(error));
      });
    return () => {
      cancelled = true;
    };
  }, [api, quotaVersion]);

  // ---- 渲染 ---------------------------------------------------------------
  const status = detail !== null ? asTaskStatus(detail.status) : null;

  function memberName(member: SpaceMemberItem): string {
    if (member.type === 'human') return t('inspector.members.human');
    if (member.type === 'agent') return agents?.get(member.id)?.name ?? member.id;
    return member.id;
  }

  /** 角色：Agent 成员取画像里的 role（manager/leader/worker 原样），其余用成员单位标签。 */
  function memberRole(member: SpaceMemberItem): string {
    if (member.type === 'agent') {
      const role = agents?.get(member.id)?.role;
      if (role !== undefined) return role;
      return t('inspector.members.type.agent');
    }
    return t(`inspector.members.type.${member.type}`);
  }

  function memberSourceText(addedBy: string): string {
    const source = memberSource(addedBy);
    switch (source.kind) {
      case 'kernel':
        return t('inspector.members.addedBy.kernel');
      case 'human':
        return t('inspector.members.addedBy.human');
      case 'agent':
        return t('inspector.members.addedBy.agent', {
          name: agents?.get(source.agentId)?.name ?? source.agentId,
        });
      case 'unknown':
        return t('inspector.members.addedBy.unknown', { raw: source.raw });
    }
  }

  return (
    <div className={styles.inspector}>
      {/* ---- 状态区 ---- */}
      <section className={styles.section} aria-label={t('inspector.status.title')}>
        <h2 className={styles.sectionTitle}>{t('inspector.status.title')}</h2>
        {detailError !== null ? (
          <p className={styles.error}>{t('inspector.status.loadError', { message: detailError })}</p>
        ) : detail === null ? (
          <p className={styles.loading}>{t('inspector.status.loading')}</p>
        ) : (
          <>
            <dl className={styles.detailList}>
              <div className={styles.detailRow}>
                <dt>{t('inspector.status.statusLabel')}</dt>
                <dd>
                  <span
                    className={`${styles.badge} ${TONE_BADGE_CLASS[taskStatusTone(status ?? 'unassigned')]}`}
                  >
                    {/* 状态认不出时原样直显（内核文本按原样展示，不猜标签） */}
                    {status !== null ? t(taskStatusMessageKey(status)) : detail.status}
                  </span>
                </dd>
              </div>
              <div className={styles.detailRow}>
                <dt>{t('inspector.status.revisionCount')}</dt>
                <dd>{formatNumber(detail.revisionCount)}</dd>
              </div>
              <div className={styles.detailRow}>
                <dt>{t('inspector.status.chainDepth')}</dt>
                <dd>{formatNumber(detail.chainDepth)}</dd>
              </div>
              <div className={styles.detailRow}>
                <dt>{t('inspector.status.createdAt')}</dt>
                <dd>{formatDateTime(new Date(detail.createdAt))}</dd>
              </div>
              <div className={styles.detailRow}>
                <dt>{t('inspector.status.updatedAt')}</dt>
                <dd>{formatDateTime(new Date(detail.updatedAt))}</dd>
              </div>
            </dl>
            {detail.lastNote !== null && detail.lastNote !== '' ? (
              <p className={styles.noteText}>{detail.lastNote}</p>
            ) : (
              <p className={styles.note}>
                {t('inspector.status.lastNote')} {t('inspector.status.noNote')}
              </p>
            )}
          </>
        )}
      </section>

      {/* ---- 参与者区（只读；derived——不放任何增删入口） ---- */}
      <section className={styles.section} aria-label={t('inspector.members.title')}>
        <h2 className={styles.sectionTitle}>
          {t('inspector.members.title')}
          {members !== null ? (
            <span className={styles.count}>{formatNumber(members.memberCount)}</span>
          ) : null}
        </h2>
        {membersError !== null ? (
          <p className={styles.error}>{t('inspector.members.loadError', { message: membersError })}</p>
        ) : members === null ? (
          <p className={styles.loading}>{t('inspector.members.loading')}</p>
        ) : members.members.length === 0 ? (
          <p className={styles.empty}>{t('inspector.members.empty')}</p>
        ) : (
          <div className={styles.memberList}>
            {members.members.map((member) => (
              <div key={`${member.type}:${member.id}`} className={styles.memberRow}>
                <span className={styles.memberName}>{memberName(member)}</span>
                <span className={styles.memberMeta}>{memberRole(member)}</span>
                <span className={`${styles.badge} ${styles.memberSource}`}>
                  {memberSourceText(member.addedBy)}
                </span>
              </div>
            ))}
            {members.nextCursor !== null && members.nextCursor !== undefined ? (
              <p className={styles.note}>
                {t('inspector.members.more', { count: members.memberCount })}
              </p>
            ) : null}
          </div>
        )}
        <p className={styles.note}>{t('inspector.members.derivedNote')}</p>
      </section>

      {/* ---- 执行现场区（Worktrees：事件还原台账，列表设计不写死单仓） ---- */}
      <section className={styles.section} aria-label={t('inspector.worktrees.title')}>
        <h2 className={styles.sectionTitle}>
          {t('inspector.worktrees.title')}
          {ledger.length > 0 ? (
            <span className={styles.count}>{formatNumber(ledger.length)}</span>
          ) : null}
        </h2>
        {ledger.length === 0 ? (
          <p className={styles.empty}>{t('inspector.worktrees.empty')}</p>
        ) : (
          <div className={styles.worktreeList}>
            {ledger.map((row) => (
              <div key={`${row.taskId}/${row.repoName}`} className={styles.worktreeBox}>
                <div className={styles.worktreeHead}>
                  {/* 台账布局 <taskId>/<repo>：一任务多仓时逐仓一盒 */}
                  <span className={styles.worktreeName}>
                    {row.taskId}/{row.repoName}
                  </span>
                  <span className={`${styles.badge} ${styles[WORKTREE_STATE_TONE[row.state]] ?? ''}`}>
                    {t(WORKTREE_STATE_LABEL[row.state])}
                  </span>
                  {row.reused ? (
                    <span className={styles.badge}>{t('inspector.worktrees.reused')}</span>
                  ) : null}
                </div>
                {row.branch !== null ? (
                  <p className={styles.worktreeLine}>
                    {t('inspector.worktrees.branch', { branch: row.branch })}
                  </p>
                ) : null}
                {row.worktreePath !== null ? <p className={styles.mono}>{row.worktreePath}</p> : null}
                {row.policy !== null ? (
                  <p className={styles.worktreeLine}>
                    {t('inspector.worktrees.policy', { policy: row.policy })}
                  </p>
                ) : null}
                {row.downgradeReason !== null ? (
                  <p className={styles.worktreeWarn}>
                    {t('inspector.worktrees.downgradeReason', { reason: row.downgradeReason })}
                  </p>
                ) : null}
                {row.archivePath !== null ? (
                  <p className={styles.worktreeLine}>
                    {t('inspector.worktrees.archivePath', { path: row.archivePath })}
                  </p>
                ) : null}
                {row.cleanupError !== null ? (
                  <p className={styles.worktreeError}>
                    {t('inspector.worktrees.cleanupError', { error: row.cleanupError })}
                  </p>
                ) : null}
                {row.problems.length > 0 ? (
                  <>
                    <p className={styles.worktreeWarn}>{t('inspector.worktrees.problemsTitle')}</p>
                    {/* 问题清单是内核文本，按原样逐条展示 */}
                    {row.problems.map((problem) => (
                      <p key={problem} className={styles.worktreeWarn}>
                        {problem}
                      </p>
                    ))}
                  </>
                ) : null}
              </div>
            ))}
          </div>
        )}
        <p className={styles.note}>{t('inspector.worktrees.derivedNote')}</p>
      </section>

      {/* ---- Context 区（3A：四行只读键值，数据复用详情 + 目录清单请求） ---- */}
      <ContextSection
        detail={detail}
        detailError={detailError}
        files={filesEntries}
        filesError={filesError}
      />

      {/* ---- Changes 区（3A：diff 清单即 diff 视图的文件切换器，条目可点） ---- */}
      <ChangesSection
        taskId={taskId}
        api={api}
        version={changesVersion}
        selected={props.selected}
        onSelect={props.onSelect}
      />

      {/* ---- Files 区（3A：任务目录八项协议，文件可点进 task-file 预览） ---- */}
      <FilesSection
        taskId={taskId}
        files={filesEntries}
        filesError={filesError}
        selected={props.selected}
        onSelect={props.onSelect}
      />

      {/* ---- 厂商池区（frozen 醒目；解冻入口在 CLI，检查器零控制按钮） ---- */}
      <section className={styles.section} aria-label={t('inspector.quota.title')}>
        <h2 className={styles.sectionTitle}>{t('inspector.quota.title')}</h2>
        {poolsError !== null ? (
          <p className={styles.error}>{t('inspector.quota.loadError', { message: poolsError })}</p>
        ) : pools === null ? (
          <p className={styles.loading}>{t('inspector.quota.loading')}</p>
        ) : pools.length === 0 ? (
          <p className={styles.empty}>{t('inspector.quota.empty')}</p>
        ) : (
          <div className={styles.poolList}>
            {pools.map((pool) => (
              <div
                key={pool.vendor}
                className={
                  pool.frozen ? `${styles.poolRow} ${styles.poolRowFrozen}` : styles.poolRow
                }
              >
                <span className={styles.poolVendor}>{pool.vendor}</span>
                <span className={pool.frozen ? `${styles.badge} ${styles.badgeDanger}` : `${styles.badge} ${styles.badgeOk}`}>
                  {pool.frozen ? t('inspector.quota.frozen') : t('inspector.quota.normal')}
                </span>
                <span className={styles.poolMeta}>
                  {t('inspector.quota.inFlight', {
                    inFlight: formatNumber(pool.inFlight),
                    max: formatNumber(pool.maxConcurrent),
                  })}
                </span>
                <span className={styles.poolMeta}>
                  {t('inspector.quota.pending', { pending: formatNumber(pool.pending) })}
                </span>
                {pool.frozen ? (
                  <p className={styles.poolFrozenNote}>
                    {pool.resetAtEpochSec !== null
                      ? t('inspector.quota.resetAt', {
                          time: formatDateTime(pool.resetAtEpochSec * 1000),
                        })
                      : t('inspector.quota.resetUnknown')}
                  </p>
                ) : null}
              </div>
            ))}
          </div>
        )}
      </section>
    </div>
  );
}
