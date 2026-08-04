/**
 * B 工作台（Workspace 根选中；SPEC §12.2）：跨项目状态、异常、预算、待审批的聚合。
 *
 * 数据面：
 * - /api/status：tasks/projects 的 SQL 聚合摘要（08 号票注释点名"Workspace 工作台
 *   看的就是它"）——计数一律用聚合，不数带 limit 的清单；
 * - /api/projects：跨项目状态行（点击进驾驶舱）；
 * - /api/inbox：待审批/待验收（decision 类）与异常（severity warn/error）分流，
 *   count 是投影总数；
 * - /api/agents?state=error：起不来的 Agent（lastError 如实展示）；
 * - /api/quota/pools：预算显示（frozen 醒目）。
 *
 * 实时性：dashboard:workspace 无过滤 tail 订阅（与外壳 shell:tail 并存，
 * 一条 WS 连接多路复用），事件按判据分路触发对应快照重拉（尾沿去抖）。
 */
import { useT, formatNumber } from '../i18n/index.js';
import { asTaskStatus, taskStatusMessageKey } from '../store/task-status.js';
import {
  WORKSPACE_OPEN_INPUT,
  asProjectStatus,
  eventCount,
  exceptionsAreaEmpty,
  firstErrorMessage,
  isAgentsRefreshEvent,
  isInboxRefreshEvent,
  isLimitReached,
  isQuotaRefreshEvent,
  isWindowTruncated,
  isWorkspaceStatusRefreshEvent,
  projectStatusMessageKey,
  projectStatusTone,
  sortProjectsForWorkspace,
  splitInboxItems,
  type InboxItemLite,
} from './dashboard-logic.js';
import { useApiGet, useLiveEvents } from './hooks.js';
import {
  InboxItemRows,
  QuotaPoolRows,
  SectionStatus,
  ToneBadge,
  type QuotaPool,
} from './bits.js';
import { RunningLane } from './RunningLane.js';
import type { DashboardMountProps } from './types.js';
import styles from './dashboard.module.css';

interface StatusResponse {
  tasks?: { total: number; byStatus: Record<string, number>; inbox: number };
  projects?: { total: number; byStatus: Record<string, number> };
}

interface ProjectRow {
  id: string;
  name: string;
  status: string;
  updatedAt: string;
}

interface ErrorAgentRow {
  id: string;
  name: string;
  lastError: string | null;
}

/** 项目清单的展示窗口。顶到它就说明可能没列全（响应的 count 是截断后的条数）。 */
const PROJECTS_LIMIT = 200;

/** byStatus 聚合 → 筹码行（认得出的状态走标签映射，认不出原样直显）。 */
function CountChips(props: {
  byStatus: Record<string, number>;
  labelOf: (status: string) => string;
}) {
  const entries = Object.entries(props.byStatus).filter(([, count]) => count > 0);
  if (entries.length === 0) return null;
  return (
    <div className={styles.chipRow}>
      {entries.map(([status, count]) => (
        <span key={status} className={styles.chip}>
          {props.labelOf(status)}
          <span className={styles.chipCount}>{formatNumber(count)}</span>
        </span>
      ))}
    </div>
  );
}

/** Workspace 选中 → B 工作台（跨项目、异常、预算、待审批）。 */
export function WorkspaceDashboard(props: DashboardMountProps) {
  const t = useT();
  const { api } = props;

  const events = useLiveEvents(props.hub, WORKSPACE_OPEN_INPUT);
  const statusVersion = eventCount(events, isWorkspaceStatusRefreshEvent);
  const inboxVersion = eventCount(events, isInboxRefreshEvent);
  const agentsVersion = eventCount(events, isAgentsRefreshEvent);
  const quotaVersion = eventCount(events, isQuotaRefreshEvent);

  const status = useApiGet<StatusResponse>(api, '/api/status', statusVersion);
  const projects = useApiGet<{ projects: ProjectRow[]; count: number }>(
    api,
    `/api/projects?limit=${PROJECTS_LIMIT}`,
    statusVersion,
  );
  // limit 省略 = 全部可达（task-routes.ts:378-385）。带 limit 的话 items 是切窗后的，
  // decisions/exceptions 的分流与计数就都只是"窗口里的"，第 101 条起静默消失
  const inbox = useApiGet<{ items: InboxItemLite[]; count: number }>(
    api,
    '/api/inbox',
    inboxVersion,
  );
  const errorAgents = useApiGet<{ agents: ErrorAgentRow[]; count: number }>(
    api,
    '/api/agents?state=error',
    agentsVersion,
  );
  const pools = useApiGet<{ pools: QuotaPool[] }>(api, '/api/quota/pools', quotaVersion);

  const split = inbox.data !== null ? splitInboxItems(inbox.data.items) : null;
  const projectRows = projects.data !== null ? sortProjectsForWorkspace(projects.data.projects) : null;
  const frozenPools = pools.data !== null ? pools.data.pools.filter((pool) => pool.frozen) : null;

  // 异常区汇四路数据：null = 还没拿到（加载中**或拉失败**）。四路全部到齐且
  // 全为 0 才敢说"一切正常"；任一路的错误都要冒出来，不能只透传 errorAgents
  const exceptionsError = firstErrorMessage([
    inbox.error?.message,
    errorAgents.error?.message,
    pools.error?.message,
    status.error?.message,
  ]);
  // 快照没到 = null；到了但没有 tasks 段（没挂任务域）= 0 个阻塞，不是"不知道"
  const blockedCount = status.data === null ? null : (status.data.tasks?.byStatus['blocked'] ?? 0);
  const exceptionsEmpty = exceptionsAreaEmpty({
    inboxExceptions: split?.exceptions.length ?? null,
    errorAgents: errorAgents.data?.agents.length ?? null,
    frozenPools: frozenPools?.length ?? null,
    blockedTasks: blockedCount,
  });

  const taskLabel = (value: string): string => {
    const known = asTaskStatus(value);
    return known !== null ? t(taskStatusMessageKey(known)) : value;
  };
  const projectLabel = (value: string): string => {
    const known = asProjectStatus(value);
    return known !== null ? t(projectStatusMessageKey(known)) : value;
  };

  return (
    <div className={styles.page}>
      <header className={styles.pageHeader}>
        <h2 className={styles.pageTitle}>{t('dashboard.workspace.title')}</h2>
      </header>
      <p className={styles.pageSubtitle}>{t('dashboard.workspace.subtitle')}</p>

      <div className={styles.sections}>
        {/* ---- 执行中（28 号票三档 3C）：in_progress + assigned 两次取数前端合并，
               执行者 join /api/agents；显示「最近活动」而不是"已运行时长"，
               理由与不做进度条的理由都在 RunningLane 的头注释里 ---- */}
        <RunningLane
          api={api}
          tasksVersion={statusVersion}
          agentsVersion={agentsVersion}
          onSelect={props.onSelect}
        />

        {/* ---- 跨项目状态 ---- */}
        <section
          className={`${styles.section} ${styles.sectionWide}`}
          aria-label={t('dashboard.workspace.projects.title')}
        >
          <h3 className={styles.sectionTitle}>
            {t('dashboard.workspace.projects.title')}
            {projects.data !== null ? (
              <span className={styles.count}>{formatNumber(projects.data.count)}</span>
            ) : null}
          </h3>
          {status.data?.projects !== undefined ? (
            <CountChips byStatus={status.data.projects.byStatus} labelOf={projectLabel} />
          ) : null}
          {status.data?.tasks !== undefined ? (
            <>
              <h3 className={styles.sectionTitle}>{t('dashboard.workspace.tasksSummary')}</h3>
              <CountChips byStatus={status.data.tasks.byStatus} labelOf={taskLabel} />
            </>
          ) : null}
          <SectionStatus
            loading={projects.loading}
            errorMessage={projects.error?.message ?? status.error?.message ?? null}
            empty={projectRows !== null && projectRows.length === 0}
            emptyKey="dashboard.workspace.projects.empty"
          />
          {/* /api/projects 的 count 是 projects.length（project-routes.ts:84）——
              **截断之后**的条数，不是总数。顶到 limit 就得如实说没列全，
              写法同 TasksTab 对 nextCursor 的处理 */}
          {projectRows !== null && isLimitReached(projectRows.length, PROJECTS_LIMIT) ? (
            <p className={styles.note}>
              {t('dashboard.workspace.projects.more', { count: PROJECTS_LIMIT })}
            </p>
          ) : null}
          {projectRows !== null && projectRows.length > 0 ? (
            <div className={styles.list}>
              {projectRows.map((project) => {
                const known = asProjectStatus(project.status);
                return (
                  <button
                    key={project.id}
                    type="button"
                    className={styles.rowButton}
                    onClick={() => props.onSelect({ kind: 'project', id: project.id })}
                  >
                    <span className={styles.rowMain}>{project.name}</span>
                    <ToneBadge
                      tone={known !== null ? projectStatusTone(known) : 'neutral'}
                      label={projectLabel(project.status)}
                    />
                  </button>
                );
              })}
            </div>
          ) : null}
        </section>

        {/* ---- 待审批 / 待验收 ---- */}
        <section className={styles.section} aria-label={t('dashboard.workspace.decisions.title')}>
          <h3 className={styles.sectionTitle}>
            {t('dashboard.workspace.decisions.title')}
            {split !== null ? (
              <span className={styles.count}>{formatNumber(split.decisions.length)}</span>
            ) : null}
            <button
              type="button"
              className={styles.inlineButton}
              onClick={() => props.onSelect({ kind: 'inbox' })}
            >
              {t('dashboard.workspace.openInbox')}
            </button>
          </h3>
          <SectionStatus
            loading={inbox.loading}
            errorMessage={inbox.error?.message ?? null}
            empty={split !== null && split.decisions.length === 0}
            emptyKey="dashboard.workspace.decisions.empty"
          />
          {split !== null && split.decisions.length > 0 ? (
            <InboxItemRows items={split.decisions} onSelect={props.onSelect} />
          ) : null}
          {/* count 是投影总数（截窗口**前**）：省了 limit 之后两者必然相等，
              这条提示是"窗口回来了就立刻说话"的守门人，不是装饰 */}
          {inbox.data !== null && isWindowTruncated(inbox.data.items.length, inbox.data.count) ? (
            <p className={styles.note}>
              {t('dashboard.workspace.inbox.more', {
                shown: formatNumber(inbox.data.items.length),
                total: formatNumber(inbox.data.count),
              })}
            </p>
          ) : null}
        </section>

        {/* ---- 异常 ---- */}
        <section className={styles.section} aria-label={t('dashboard.workspace.exceptions.title')}>
          <h3 className={styles.sectionTitle}>{t('dashboard.workspace.exceptions.title')}</h3>
          {blockedCount !== null && blockedCount > 0 ? (
            <div className={styles.chipRow}>
              <span className={`${styles.badge} ${styles.badgeDanger}`}>
                {t('dashboard.workspace.blockedTasks', { count: formatNumber(blockedCount) })}
              </span>
            </div>
          ) : null}
          <SectionStatus
            loading={inbox.loading || errorAgents.loading || pools.loading || status.loading}
            errorMessage={exceptionsError}
            empty={exceptionsEmpty}
            emptyKey="dashboard.workspace.exceptions.empty"
          />
          {errorAgents.data !== null && errorAgents.data.agents.length > 0 ? (
            <div className={styles.list}>
              {errorAgents.data.agents.map((agent) => (
                <button
                  key={agent.id}
                  type="button"
                  className={styles.rowButton}
                  onClick={() => props.onSelect({ kind: 'agent', id: agent.id })}
                >
                  <span className={styles.rowMain}>
                    {t('dashboard.workspace.errorAgent', { name: agent.name })}
                  </span>
                  {agent.lastError !== null ? (
                    <span className={styles.rowDanger}>{agent.lastError}</span>
                  ) : null}
                </button>
              ))}
            </div>
          ) : null}
          {frozenPools !== null && frozenPools.length > 0 ? (
            <div className={`${styles.chipRow} ${styles.dagBlock}`}>
              {frozenPools.map((pool) => (
                <span key={pool.vendor} className={`${styles.badge} ${styles.badgeDanger}`}>
                  {t('dashboard.workspace.frozenPool', { vendor: pool.vendor })}
                </span>
              ))}
            </div>
          ) : null}
          {split !== null && split.exceptions.length > 0 ? (
            <InboxItemRows items={split.exceptions} onSelect={props.onSelect} />
          ) : null}
        </section>

        {/* ---- 预算（厂商并发池） ---- */}
        <section className={styles.section} aria-label={t('dashboard.budget.title')}>
          <h3 className={styles.sectionTitle}>{t('dashboard.budget.title')}</h3>
          <SectionStatus
            loading={pools.loading}
            errorMessage={pools.error?.message ?? null}
            empty={pools.data !== null && pools.data.pools.length === 0}
            emptyKey="dashboard.quota.empty"
          />
          {pools.data !== null && pools.data.pools.length > 0 ? (
            <QuotaPoolRows pools={pools.data.pools} api={api} />
          ) : null}
        </section>
      </div>
    </div>
  );
}
