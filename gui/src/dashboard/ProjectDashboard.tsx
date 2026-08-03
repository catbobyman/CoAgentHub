/**
 * B 执行驾驶舱（Project 选中；SPEC §12.2——非 Jira 看板）。
 *
 * 五标签 `总览｜任务｜团队｜仓库｜活动`：
 * - 总览：当前目标 / 任务状态计数（SQL 聚合的 taskCountByStatus，不数清单）/
 *   正在工作的 Agents / 待你处理（收件箱按 projectId 投影）/ 任务执行图（/dag）/
 *   最近活动（detail.activity）/ 预算（厂商并发池）；
 * - 任务：GET /api/tasks?projectId（keyset，nextCursor 非空要如实说"没列全"）；
 * - 团队：项目 Agents 按 teamId 分组，可进团队频道时间流；
 * - 仓库：Workspace 注册表清单（brokenTeams 不省略）；
 * - 活动：GET /api/projects/:ref/events = 事件按 project_id 的投影。
 *
 * 实时性：一条 dashboard:project:<id> 订阅（filter {projectId}，since:null），
 * 事件按判据分路触发对应 REST 快照重拉；plan.md 重写 → observer.plan.parsed →
 * 重拉 /dag（events.ts 写明这条事件的用途）。
 */
import { useState } from 'react';
import type { KernelEvent } from '../../../src/kernel/events/types.js';
import type { SelectedObject } from '../shell/routing.js';
import { useT, formatDateTime, formatNumber, type MessageKey } from '../i18n/index.js';
import { asTaskStatus, taskStatusMessageKey, taskStatusTone } from '../store/task-status.js';
import {
  agentStateMessageKey,
  agentStateTone,
  asAgentState,
  asProjectStatus,
  eventCount,
  CHANNEL_ACTIVITY_TYPES,
  channelActivityVersion,
  groupAgentsByTeam,
  isAgentsRefreshEvent,
  isDagRefreshEvent,
  isInboxRefreshEvent,
  isLimitReached,
  isProjectDetailRefreshEvent,
  isQuotaRefreshEvent,
  projectActivityVersion,
  projectInboxItems,
  projectOpenInput,
  projectQuotaOpenInput,
  projectStatusMessageKey,
  projectStatusTone,
  sortAgentsForWork,
  type InboxItemLite,
} from './dashboard-logic.js';
import { useApiGet, useLiveEvents } from './hooks.js';
import {
  EventRows,
  InboxItemRows,
  QuotaPoolRows,
  SectionStatus,
  ToneBadge,
  type QuotaPool,
} from './bits.js';
import { ProjectDag } from './ProjectDag.js';
import { RepoListView } from './RepoPages.js';
import type { DashboardMountProps } from './types.js';
import styles from './dashboard.module.css';

// ---------------------------------------------------------------------------
// 响应形状（只声明用到的字段；线上字段一律小驼峰）
// ---------------------------------------------------------------------------

interface ProjectDetailResponse {
  id: string;
  name: string;
  goal: string | null;
  status: string;
  leaderAgentId: string | null;
  strict: boolean;
  planPath: string | null;
  updatedAt: string;
  tasks: TaskItem[];
  taskCountByStatus: Record<string, number>;
  conversationIds: string[];
  // 响应里还有 activity[]，但本页不消费：活动区独立走 /api/projects/:ref/events
  // （详情快照跟着窄判据刷新，活动跟着"任何本项目事件"刷新，两者节奏不同）
}

interface TaskItem {
  id: string;
  title: string;
  status: string;
  assigneeAgentId: string | null;
  updatedAt: string;
}

interface AgentItem {
  id: string;
  name: string;
  role: string;
  vendor: string;
  state: string;
  teamId: string | null;
  lastError: string | null;
}

const TABS = ['overview', 'tasks', 'team', 'repos', 'activity'] as const;
type TabId = (typeof TABS)[number];

const TAB_LABEL_KEY: Record<TabId, MessageKey> = {
  overview: 'dashboard.project.tab.overview',
  tasks: 'dashboard.project.tab.tasks',
  team: 'dashboard.project.tab.team',
  repos: 'dashboard.project.tab.repos',
  activity: 'dashboard.project.tab.activity',
};

const TASKS_LIMIT = 200;
const ACTIVITY_LIMIT = 100;
/** 总览「最近活动」的窗口（活动标签页看全量窗口，总览只要最近几条）。 */
const OVERVIEW_ACTIVITY_LIMIT = 20;
/**
 * 详情快照里的 activity 字段本页不再消费（活动区独立取数，见 ProjectActivityList）。
 * activityLimit 的合法区间是 1-200（schemas.ts:555），所以取最小值 1 少搬点数据。
 */
const DETAIL_ACTIVITY_LIMIT = 1;

function ProjectStatusBadge(props: { status: string }) {
  const t = useT();
  const status = asProjectStatus(props.status);
  return (
    <ToneBadge
      tone={status !== null ? projectStatusTone(status) : 'neutral'}
      label={status !== null ? t(projectStatusMessageKey(status)) : props.status}
    />
  );
}

function TaskStatusBadge(props: { status: string }) {
  const t = useT();
  const status = asTaskStatus(props.status);
  return (
    <ToneBadge
      tone={status !== null ? taskStatusTone(status) : 'neutral'}
      label={status !== null ? t(taskStatusMessageKey(status)) : props.status}
    />
  );
}

function AgentRows(props: {
  agents: readonly AgentItem[];
  onSelect: (selected: SelectedObject) => void;
}) {
  const t = useT();
  return (
    <div className={styles.list}>
      {props.agents.map((agent) => (
        <button
          key={agent.id}
          type="button"
          className={styles.rowButton}
          onClick={() => props.onSelect({ kind: 'agent', id: agent.id })}
        >
          <span className={styles.rowMain}>{agent.name}</span>
          <AgentStateInline state={agent.state} />
          <span className={styles.rowMeta}>{agent.role}</span>
          <span className={styles.rowMeta}>{agent.vendor}</span>
          {agent.lastError !== null ? (
            <span className={styles.rowDanger}>
              {t('dashboard.agent.lastError', { message: agent.lastError })}
            </span>
          ) : null}
        </button>
      ))}
    </div>
  );
}

// Agent 状态徽章的本地薄封装（映射在 dashboard-logic；不 import AgentPages，避免环状依赖）
function AgentStateInline(props: { state: string }) {
  const t = useT();
  const state = asAgentState(props.state);
  return (
    <ToneBadge
      tone={state !== null ? agentStateTone(state) : 'neutral'}
      label={state !== null ? t(agentStateMessageKey(state)) : props.state}
    />
  );
}

// ---------------------------------------------------------------------------
// 驾驶舱主体（规范项目 id 已解析）
// ---------------------------------------------------------------------------

function ProjectCockpit(props: {
  projectId: string;
  api: DashboardMountProps['api'];
  hub: DashboardMountProps['hub'];
  onSelect: (selected: SelectedObject) => void;
}) {
  const t = useT();
  const { projectId, api } = props;
  const [tab, setTab] = useState<TabId>('overview');

  const events = useLiveEvents(props.hub, projectOpenInput(projectId));
  // quota 事件不挂 projectId（内核只给 type/actor/payload），上面那条 {projectId}
  // 过滤的订阅永远收不到它们——厂商池必须从自己这条 types 过滤的订阅上数
  const quotaEvents = useLiveEvents(props.hub, projectQuotaOpenInput(projectId));

  const detailVersion = eventCount(events, isProjectDetailRefreshEvent);
  const dagVersion = eventCount(events, isDagRefreshEvent);
  const agentsVersion = eventCount(events, isAgentsRefreshEvent);
  const inboxVersion = eventCount(events, isInboxRefreshEvent);
  const quotaVersion = eventCount(quotaEvents, isQuotaRefreshEvent);
  // 总览「最近活动」= 这个项目最近发生了什么（全部事件）
  const activityVersion = projectActivityVersion(events);
  // 「活动」标签页 = 团队频道投影（SPEC §12.2），只有频道消息到达才重拉
  const channelVersion = channelActivityVersion(events);

  const detail = useApiGet<ProjectDetailResponse>(
    api,
    `/api/projects/${encodeURIComponent(projectId)}?activityLimit=${DETAIL_ACTIVITY_LIMIT}`,
    detailVersion,
  );
  const agents = useApiGet<{ agents: AgentItem[] }>(
    api,
    `/api/agents?projectId=${encodeURIComponent(projectId)}`,
    agentsVersion,
  );
  // limit 省略 = 全部可达（task-routes.ts:378-385）。带 limit 的话切窗是**跨全部项目**
  // 先切再按 projectId 过滤：本项目的待办排在第 110 位时就会被显示成"暂无待处理事项"
  const inbox = useApiGet<{ items: InboxItemLite[]; count: number }>(
    api,
    '/api/inbox',
    inboxVersion,
  );
  const pools = useApiGet<{ pools: QuotaPool[] }>(api, '/api/quota/pools', quotaVersion);

  const project = detail.data;
  const pending = inbox.data !== null ? projectInboxItems(inbox.data.items, projectId) : null;
  const workingAgents = agents.data !== null ? sortAgentsForWork(agents.data.agents) : null;

  return (
    <div className={styles.page}>
      <header className={styles.pageHeader}>
        <h2 className={styles.pageTitle}>{project?.name ?? projectId}</h2>
        {project !== null ? <ProjectStatusBadge status={project.status} /> : null}
        {project !== null && project.strict ? (
          <span className={`${styles.badge} ${styles.badgeWarn}`}>
            {t('dashboard.project.strictBadge')}
          </span>
        ) : null}
        {project !== null ? (
          <span className={styles.rowMeta}>
            {project.leaderAgentId !== null
              ? t('dashboard.project.leader', { name: project.leaderAgentId })
              : t('dashboard.project.leader.none')}
          </span>
        ) : null}
      </header>
      <SectionStatus
        loading={detail.loading}
        errorMessage={detail.error?.message ?? null}
        empty={false}
        emptyKey="dashboard.empty"
      />

      <div className={styles.tabs} role="tablist" aria-label={t('dashboard.project.tabs.label')}>
        {TABS.map((id) => (
          <button
            key={id}
            type="button"
            role="tab"
            aria-selected={tab === id}
            className={tab === id ? `${styles.tab} ${styles.tabActive}` : styles.tab}
            onClick={() => setTab(id)}
          >
            {t(TAB_LABEL_KEY[id])}
          </button>
        ))}
      </div>

      {/* ---- 总览 ---- */}
      {tab === 'overview' ? (
        <div className={styles.sections}>
          <section className={styles.section} aria-label={t('dashboard.project.goal.title')}>
            <h3 className={styles.sectionTitle}>{t('dashboard.project.goal.title')}</h3>
            {project !== null ? (
              project.goal !== null && project.goal !== '' ? (
                <p className={styles.goalText}>{project.goal}</p>
              ) : (
                <p className={styles.empty}>{t('dashboard.project.goal.empty')}</p>
              )
            ) : null}
            {project !== null ? (
              <div className={`${styles.chipRow} ${styles.dagBlock}`}>
                {Object.entries(project.taskCountByStatus)
                  .filter(([, count]) => count > 0)
                  .map(([status, count]) => {
                    const known = asTaskStatus(status);
                    return (
                      <span key={status} className={styles.chip}>
                        {known !== null ? t(taskStatusMessageKey(known)) : status}
                        <span className={styles.chipCount}>{formatNumber(count)}</span>
                      </span>
                    );
                  })}
              </div>
            ) : null}
          </section>

          <section className={styles.section} aria-label={t('dashboard.project.agents.title')}>
            <h3 className={styles.sectionTitle}>
              {t('dashboard.project.agents.title')}
              {workingAgents !== null ? (
                <span className={styles.count}>{formatNumber(workingAgents.length)}</span>
              ) : null}
            </h3>
            <SectionStatus
              loading={agents.loading}
              errorMessage={agents.error?.message ?? null}
              empty={workingAgents !== null && workingAgents.length === 0}
              emptyKey="dashboard.project.agents.empty"
            />
            {workingAgents !== null && workingAgents.length > 0 ? (
              <AgentRows agents={workingAgents} onSelect={props.onSelect} />
            ) : null}
          </section>

          <section className={styles.section} aria-label={t('dashboard.project.pending.title')}>
            <h3 className={styles.sectionTitle}>
              {t('dashboard.project.pending.title')}
              {pending !== null ? (
                <span className={styles.count}>{formatNumber(pending.length)}</span>
              ) : null}
            </h3>
            <SectionStatus
              loading={inbox.loading}
              errorMessage={inbox.error?.message ?? null}
              empty={pending !== null && pending.length === 0}
              emptyKey="dashboard.project.pending.empty"
            />
            {pending !== null && pending.length > 0 ? (
              <InboxItemRows items={pending} onSelect={props.onSelect} />
            ) : null}
          </section>

          <section className={styles.section} aria-label={t('dashboard.budget.title')}>
            <h3 className={styles.sectionTitle}>{t('dashboard.budget.title')}</h3>
            <SectionStatus
              loading={pools.loading}
              errorMessage={pools.error?.message ?? null}
              empty={pools.data !== null && pools.data.pools.length === 0}
              emptyKey="dashboard.quota.empty"
            />
            {pools.data !== null && pools.data.pools.length > 0 ? (
              <QuotaPoolRows pools={pools.data.pools} />
            ) : null}
          </section>

          <ProjectDag
            api={api}
            projectRef={projectId}
            version={dagVersion}
            onSelect={props.onSelect}
          />

          {/* 最近活动：与「活动」标签页同一条数据路径（/api/projects/:ref/events）
              和同一个刷新判据（activityVersion）。此前它随项目详情一起拉、跟着
              窄判据刷新，于是 observer.plan.parsed 一类事件到达时它就陈旧 */}
          <ProjectActivityList
            projectId={projectId}
            api={api}
            version={activityVersion}
            limit={OVERVIEW_ACTIVITY_LIMIT}
            titleKey="dashboard.project.activity.title"
            emptyKey="dashboard.project.activity.empty"
            wide
          />
        </div>
      ) : null}

      {/* ---- 任务 ---- */}
      {tab === 'tasks' ? <TasksTab projectId={projectId} api={api} version={detailVersion} onSelect={props.onSelect} /> : null}

      {/* ---- 团队 ---- */}
      {tab === 'team' ? (
        <section className={styles.section} aria-label={t('dashboard.project.tab.team')}>
          <SectionStatus
            loading={agents.loading}
            errorMessage={agents.error?.message ?? null}
            empty={workingAgents !== null && workingAgents.length === 0}
            emptyKey="dashboard.team.empty"
          />
          {workingAgents !== null && workingAgents.length > 0
            ? groupAgentsByTeam(workingAgents).map((group) => (
                <div key={group.teamId ?? ''} className={styles.dagBlock}>
                  <h3 className={styles.sectionTitle}>
                    {group.teamId ?? t('dashboard.team.none')}
                    {group.teamId !== null ? (
                      <button
                        type="button"
                        className={styles.inlineButton}
                        onClick={() => props.onSelect({ kind: 'team', name: group.teamId! })}
                      >
                        {t('dashboard.team.openChannel')}
                      </button>
                    ) : null}
                    <span className={styles.count}>{formatNumber(group.agents.length)}</span>
                  </h3>
                  <AgentRows agents={group.agents} onSelect={props.onSelect} />
                </div>
              ))
            : null}
        </section>
      ) : null}

      {/* ---- 仓库 ---- */}
      {tab === 'repos' ? (
        <section className={styles.section} aria-label={t('dashboard.project.tab.repos')}>
          <RepoListView api={api} onSelect={props.onSelect} />
        </section>
      ) : null}

      {/* ---- 活动 = 团队频道按 project_id 投影（SPEC §12.2 原文；2026-08-03 用户
             拍板收窄：此前打的是全部事件流，人话被 task.status.changed 一类淹没） ---- */}
      {tab === 'activity' ? (
        <ProjectActivityList
          projectId={projectId}
          api={api}
          version={channelVersion}
          limit={ACTIVITY_LIMIT}
          titleKey="dashboard.activity.title"
          emptyKey="dashboard.activity.empty"
          types={CHANNEL_ACTIVITY_TYPES}
          showSourceNote
        />
      ) : null}
    </div>
  );
}

function TasksTab(props: {
  projectId: string;
  api: DashboardMountProps['api'];
  version: number;
  onSelect: (selected: SelectedObject) => void;
}) {
  const t = useT();
  const list = useApiGet<{ tasks: TaskItem[]; nextCursor: string | null }>(
    props.api,
    `/api/tasks?projectId=${encodeURIComponent(props.projectId)}&order=desc&limit=${TASKS_LIMIT}`,
    props.version,
  );
  return (
    <section className={styles.section} aria-label={t('dashboard.project.tab.tasks')}>
      <SectionStatus
        loading={list.loading}
        errorMessage={list.error?.message ?? null}
        empty={list.data !== null && list.data.tasks.length === 0}
        emptyKey="dashboard.tasks.empty"
      />
      {list.data !== null && list.data.tasks.length > 0 ? (
        <div className={styles.list}>
          {list.data.tasks.map((task) => (
            <button
              key={task.id}
              type="button"
              className={styles.rowButton}
              onClick={() => props.onSelect({ kind: 'task', id: task.id })}
            >
              <span className={styles.rowMain}>{task.title}</span>
              <TaskStatusBadge status={task.status} />
              <span className={styles.rowMeta}>
                {task.assigneeAgentId !== null
                  ? t('dashboard.tasks.assignee', { name: task.assigneeAgentId })
                  : t('dashboard.tasks.noAssignee')}
              </span>
              <span className={styles.rowTime}>{formatDateTime(new Date(task.updatedAt))}</span>
            </button>
          ))}
        </div>
      ) : null}
      {/* /api/tasks 没有 count 只有 nextCursor（api-surface §6 第 4 条）：没列全要如实说 */}
      {list.data !== null && list.data.nextCursor !== null ? (
        <p className={styles.note}>{t('dashboard.tasks.more', { count: TASKS_LIMIT })}</p>
      ) : null}
    </section>
  );
}

/**
 * 项目活动区：总览的「最近活动」与「活动」标签页共用这一个组件。
 *
 * 两处同一条数据路径（GET /api/projects/:ref/events = 事件按 project_id 的投影）、
 * 同一个刷新判据（projectActivityVersion）、同一套"没列全"提示。让两处对
 * "什么算活动、什么时候该刷"有两种说法，正是主脑实机撞到的那条缺陷。
 */
function ProjectActivityList(props: {
  projectId: string;
  api: DashboardMountProps['api'];
  version: number;
  limit: number;
  titleKey: MessageKey;
  emptyKey: MessageKey;
  /** 活动标签页显示来源说明；总览里不占篇幅 */
  showSourceNote?: boolean;
  /** 给了就按类型过滤（活动标签页 = 团队频道投影）；不给是全部事件 */
  types?: readonly string[];
  wide?: boolean;
}) {
  const t = useT();
  const typeFilter = props.types === undefined ? '' : `&types=${encodeURIComponent(props.types.join(','))}`;
  const list = useApiGet<{ projectId: string; events: KernelEvent[]; count: number }>(
    props.api,
    `/api/projects/${encodeURIComponent(props.projectId)}/events?order=desc&limit=${props.limit}${typeFilter}`,
    props.version,
  );
  const events = list.data?.events ?? null;
  return (
    <section
      className={props.wide === true ? `${styles.section} ${styles.sectionWide}` : styles.section}
      aria-label={t(props.titleKey)}
    >
      <h3 className={styles.sectionTitle}>
        {t(props.titleKey)}
        {list.data !== null ? (
          <span className={styles.count}>{formatNumber(list.data.count)}</span>
        ) : null}
      </h3>
      {props.showSourceNote === true ? (
        <p className={styles.note}>{t('dashboard.activity.note')}</p>
      ) : null}
      <SectionStatus
        loading={list.loading}
        errorMessage={list.error?.message ?? null}
        empty={events !== null && events.length === 0}
        emptyKey={props.emptyKey}
      />
      {events !== null && events.length > 0 ? (
        <>
          <EventRows events={events} />
          {isLimitReached(events.length, props.limit) ? (
            <p className={styles.note}>
              {t('dashboard.activity.limitNote', { count: props.limit })}
            </p>
          ) : null}
        </>
      ) : null}
    </section>
  );
}

/** Project 选中 → B 执行驾驶舱。projectRef 可能是 id 或名称，先解析规范 id 再挂订阅。 */
export function ProjectDashboard(props: DashboardMountProps & { projectRef: string }) {
  const resolve = useApiGet<ProjectDetailResponse>(
    props.api,
    `/api/projects/${encodeURIComponent(props.projectRef)}?activityLimit=${DETAIL_ACTIVITY_LIMIT}`,
  );
  if (resolve.data === null) {
    return (
      <div className={styles.page}>
        <header className={styles.pageHeader}>
          <h2 className={styles.pageTitle}>{props.projectRef}</h2>
        </header>
        <SectionStatus
          loading={resolve.loading}
          errorMessage={resolve.error?.message ?? null}
          empty={false}
          emptyKey="dashboard.empty"
        />
      </div>
    );
  }
  return (
    <ProjectCockpit
      projectId={resolve.data.id}
      api={props.api}
      hub={props.hub}
      onSelect={props.onSelect}
    />
  );
}
