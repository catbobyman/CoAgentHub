/**
 * ProjectInspector（28 号票三档 3B）：选中对象是项目时的检查器右栏。
 *
 * 两个区，**全只读、零控制按钮**（项目的启停归档在驾驶舱的操作条上，检查器
 * 可被隐藏，不承载介入原语）。Leader 那一行是导航（点进它的 Agent 详情页）：
 *
 * 1. 项目：状态徽章（色调复用 dashboard-logic，与驾驶舱同色）+ 目标 + 编排三行
 *    （Leader / DAG 执法档位 / 计划文件）+ 两个时间。`leaderAgentId` 内核只给 id、
 *    不带 name/state，展示名与状态要补一次 GET /api/agents 自己 join。
 * 2. 任务概况：`taskCountByStatus` 逐状态计数。这是 SQL 聚合的真数但**可能缺键**
 *    （Record 不是全键对象，读它一律 `?? 0`）；总数用它求和，**不能拿
 *    `tasks.length`**——那个数组内核硬编码 limit 500，项目超过 500 单时它会说谎。
 *    区尾一行关联会话计数（conversationIds）。
 *
 * 取数：GET /api/projects/:ref（本体摊平 + tasks/taskCountByStatus/conversationIds/
 * activity），query 只认 activityLimit，检查器不显示活动流故一个参数都不带。
 * 订阅 filter {projectId}，事件只当刷新铃。
 */
import { useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import type { ApiClient, TimelineHub } from '../api/contract.js';
import type { KernelEvent } from '../../../src/kernel/events/types.js';
import type { SelectedObject } from '../shell/routing.js';
import { useT, formatDateTime, formatNumber } from '../i18n/index.js';
import { errorText } from '../api/error-text.js';
import type { TaskStatusTone } from '../store/task-status.js';
import {
  agentStateView,
  isProjectRefreshEvent,
  joinAgent,
  projectDetailPath,
  projectStatusView,
  projectSubscriptionId,
  refreshVersion,
  taskCountRows,
  taskCountTotal,
  type AgentProfile,
} from './inspector-logic.js';
import styles from './inspector.module.css';

const NO_EVENTS: readonly KernelEvent[] = [];

const TONE_BADGE_CLASS: Record<TaskStatusTone, string> = {
  neutral: '',
  accent: styles.badgeAccent ?? '',
  warn: styles.badgeWarn ?? '',
  ok: styles.badgeOk ?? '',
  danger: styles.badgeDanger ?? '',
};

// ---------------------------------------------------------------------------
// 响应形状（只声明用到的字段）
// ---------------------------------------------------------------------------

interface ProjectDetail {
  id: string;
  name: string;
  goal: string | null;
  status: string;
  leaderAgentId: string | null;
  strict: boolean;
  planPath: string | null;
  createdAt: string;
  updatedAt: string;
  /** 状态 → 计数的 SQL 聚合；**某状态无任务时该键根本不存在** */
  taskCountByStatus: Record<string, number>;
  conversationIds: string[];
}

export interface ProjectInspectorProps {
  projectRef: string;
  api: ApiClient;
  hub: TimelineHub;
  onSelect: (selected: SelectedObject) => void;
}

export function ProjectInspector(props: ProjectInspectorProps) {
  const t = useT();
  const { projectRef, api, hub, onSelect } = props;
  const subscriptionId = projectSubscriptionId(projectRef);

  // 订阅按 projectId 过滤：路由给的 ref 可能是项目名（内核允许名字寻址），
  // 详情到手后用它的真 id 重开一条——用名字当过滤键会一条事件都收不到
  const [detail, setDetail] = useState<ProjectDetail | null>(null);
  const [error, setError] = useState<string | null>(null);
  const projectId = detail?.id ?? null;

  useEffect(() => {
    if (projectId === null) return;
    hub.open({ id: subscriptionId, filter: { projectId }, since: null });
    return () => hub.close(subscriptionId);
  }, [hub, projectId, subscriptionId]);

  const state = useSyncExternalStore(hub.subscribe, hub.getState);
  const events = state.subscriptions[subscriptionId]?.events ?? NO_EVENTS;
  const version = useMemo(() => refreshVersion(events, isProjectRefreshEvent), [events]);

  const [agents, setAgents] = useState<Map<string, AgentProfile> | null>(null);

  useEffect(() => {
    let cancelled = false;
    void api
      .get<ProjectDetail>(projectDetailPath(projectRef))
      .then((loaded) => {
        if (cancelled) return;
        setDetail(loaded);
        setError(null);
      })
      .catch((loadError: unknown) => {
        if (!cancelled) setError(errorText(loadError));
      });
    return () => {
      cancelled = true;
    };
  }, [api, projectRef, version]);

  useEffect(() => {
    let cancelled = false;
    void api
      .get<{ agents: AgentProfile[] }>('/api/agents')
      .then((response) => {
        if (cancelled) return;
        setAgents(new Map(response.agents.map((agent) => [agent.id, agent])));
      })
      .catch(() => {
        // 画像只是 Leader 名字/状态的补充：拉不到时退回显示 id，不打断整区
        if (!cancelled) setAgents(new Map());
      });
    return () => {
      cancelled = true;
    };
  }, [api, projectRef, version]);

  const statusView = detail !== null ? projectStatusView(detail.status) : null;
  const leader =
    detail !== null && detail.leaderAgentId !== null
      ? joinAgent(agents, detail.leaderAgentId)
      : null;
  const leaderState = leader !== null && leader.state !== null ? agentStateView(leader.state) : null;
  const countRows = detail !== null ? taskCountRows(detail.taskCountByStatus) : [];
  const total = detail !== null ? taskCountTotal(detail.taskCountByStatus) : 0;
  const visibleRows = countRows.filter((row) => row.count > 0);

  return (
    <div className={styles.inspector}>
      {/* ---- 项目区（状态 + 目标 + 编排三行 + 两个时间） ---- */}
      <section className={styles.section} aria-label={t('inspector.project.title')}>
        <h2 className={styles.sectionTitle}>{t('inspector.project.title')}</h2>
        {error !== null ? (
          <p className={styles.error}>{t('inspector.project.loadError', { message: error })}</p>
        ) : detail === null || statusView === null ? (
          <p className={styles.loading}>{t('inspector.project.loading')}</p>
        ) : (
          <dl className={styles.detailList}>
            <div className={styles.detailRow}>
              <dt>{t('inspector.project.statusLabel')}</dt>
              <dd>
                <span className={`${styles.badge} ${TONE_BADGE_CLASS[statusView.tone]}`}>
                  {/* 认不出的状态原样直显 */}
                  {statusView.labelKey !== null ? t(statusView.labelKey) : statusView.raw}
                </span>
              </dd>
            </div>
            <div className={styles.detailRow}>
              <dt>{t('inspector.project.goal')}</dt>
              <dd>
                {detail.goal !== null && detail.goal !== ''
                  ? detail.goal
                  : t('inspector.project.noGoal')}
              </dd>
            </div>
            <div className={styles.detailRow}>
              <dt>{t('inspector.project.leader')}</dt>
              <dd>
                {leader === null ? (
                  t('inspector.project.noLeader')
                ) : (
                  <button
                    type="button"
                    className={styles.inlineNavButton}
                    onClick={() => onSelect({ kind: 'agent', id: leader.id })}
                  >
                    <span>{leader.name}</span>
                    {leaderState !== null ? (
                      <span className={`${styles.badge} ${TONE_BADGE_CLASS[leaderState.tone]}`}>
                        {leaderState.labelKey !== null
                          ? t(leaderState.labelKey)
                          : leaderState.raw}
                      </span>
                    ) : null}
                  </button>
                )}
              </dd>
            </div>
            <div className={styles.detailRow}>
              <dt>{t('inspector.project.strict')}</dt>
              <dd>
                {detail.strict ? t('inspector.project.strictOn') : t('inspector.project.strictOff')}
              </dd>
            </div>
            <div className={styles.detailRow}>
              <dt>{t('inspector.project.planPath')}</dt>
              <dd>
                {detail.planPath !== null && detail.planPath !== '' ? (
                  <span className={styles.mono}>{detail.planPath}</span>
                ) : (
                  t('inspector.project.noPlan')
                )}
              </dd>
            </div>
            <div className={styles.detailRow}>
              <dt>{t('inspector.project.createdAt')}</dt>
              <dd>{formatDateTime(new Date(detail.createdAt))}</dd>
            </div>
            <div className={styles.detailRow}>
              <dt>{t('inspector.project.updatedAt')}</dt>
              <dd>{formatDateTime(new Date(detail.updatedAt))}</dd>
            </div>
          </dl>
        )}
      </section>

      {/* ---- 任务概况区（计数来自聚合真数；总数不取 tasks.length） ---- */}
      <section className={styles.section} aria-label={t('inspector.project.tasksTitle')}>
        <h2 className={styles.sectionTitle}>
          {t('inspector.project.tasksTitle')}
          {detail !== null ? <span className={styles.count}>{formatNumber(total)}</span> : null}
        </h2>
        {error !== null ? (
          <p className={styles.error}>{t('inspector.project.loadError', { message: error })}</p>
        ) : detail === null ? (
          <p className={styles.loading}>{t('inspector.project.loading')}</p>
        ) : visibleRows.length === 0 ? (
          <p className={styles.empty}>{t('inspector.project.tasksEmpty')}</p>
        ) : (
          <div className={styles.countList}>
            {visibleRows.map((row) => (
              <div key={row.status} className={styles.countRow}>
                <span className={`${styles.badge} ${TONE_BADGE_CLASS[row.tone]}`}>
                  {row.labelKey !== null ? t(row.labelKey) : row.status}
                </span>
                <span className={styles.countValue}>{formatNumber(row.count)}</span>
              </div>
            ))}
          </div>
        )}
        {detail !== null ? (
          <p className={styles.note}>
            {t('inspector.project.conversations', {
              count: formatNumber(detail.conversationIds.length),
            })}
          </p>
        ) : null}
      </section>
    </div>
  );
}
