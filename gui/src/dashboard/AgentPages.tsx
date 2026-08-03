/**
 * Agent 资源页（17 号票）：资源库 Agents 清单（详情页入口）+ 普通资源详情页。
 *
 * 数据面：
 * - 清单：GET /api/agents（{agents, count}；四态 active/sleeping/disabled/error）
 * - 详情：GET /api/agents/:ref（{...AgentRecord, pid}；:ref 认 id 或名称）
 * - 事件：GET /api/agents/:ref/logs（事件按 agentId 投影）
 *
 * 详情页实时：先解析出规范 agentId（:ref 可能是名称，WS filter 只认 id），
 * 再挂 dashboard:agent:<id> 订阅（filter {agentId}，since:null 只要新事件），
 * agent.* 事件到达即重拉详情与日志。lastError 如实展示，不吞。
 */
import type { KernelEvent } from '../../../src/kernel/events/types.js';
import type { SelectedObject } from '../shell/routing.js';
import { useT, formatDateTime, formatNumber } from '../i18n/index.js';
import {
  agentOpenInput,
  agentStateMessageKey,
  agentStateTone,
  asAgentState,
  eventCount,
  isAgentsRefreshEvent,
  sortAgentsForWork,
} from './dashboard-logic.js';
import { useApiGet, useLiveEvents } from './hooks.js';
import { EventRows, SectionStatus, ToneBadge } from './bits.js';
import type { DashboardMountProps } from './types.js';
import styles from './dashboard.module.css';

interface AgentListItem {
  id: string;
  name: string;
  role: string;
  vendor: string;
  state: string;
  teamId: string | null;
  projectId: string | null;
  lastError: string | null;
}

interface AgentDetailResponse extends AgentListItem {
  cwd: string;
  model: string | null;
  sessionId: string | null;
  resumeAttempts: number;
  lastActiveAt: string;
  createdAt: string;
  pid: number | null;
}

/** 状态徽章：四态经 logic 层唯一映射；认不出原样直显，不猜标签。 */
function AgentStateBadge(props: { state: string }) {
  const t = useT();
  const state = asAgentState(props.state);
  return (
    <ToneBadge
      tone={state !== null ? agentStateTone(state) : 'neutral'}
      label={state !== null ? t(agentStateMessageKey(state)) : props.state}
    />
  );
}

/** 资源库 Agents 清单（Agent 详情页的入口）。 */
export function AgentsLibrary(props: DashboardMountProps) {
  const t = useT();
  const list = useApiGet<{ agents: AgentListItem[]; count: number }>(props.api, '/api/agents');
  const agents = list.data !== null ? sortAgentsForWork(list.data.agents) : null;
  return (
    <div className={styles.page}>
      <header className={styles.pageHeader}>
        <h2 className={styles.pageTitle}>{t('shell.library.agents')}</h2>
        {list.data !== null ? (
          <span className={styles.count}>{formatNumber(list.data.count)}</span>
        ) : null}
      </header>
      <p className={styles.pageSubtitle}>{t('dashboard.agents.hint')}</p>
      <section className={styles.section} aria-label={t('shell.library.agents')}>
        <SectionStatus
          loading={list.loading}
          errorMessage={list.error?.message ?? null}
          empty={agents !== null && agents.length === 0}
          emptyKey="dashboard.agents.empty"
        />
        {agents !== null && agents.length > 0 ? (
          <div className={styles.list}>
            {agents.map((agent) => (
              <button
                key={agent.id}
                type="button"
                className={styles.rowButton}
                onClick={() => props.onSelect({ kind: 'agent', id: agent.id })}
              >
                <span className={styles.rowMain}>{agent.name}</span>
                <AgentStateBadge state={agent.state} />
                {/* role/vendor 是产品名词，原样展示 */}
                <span className={styles.rowMeta}>{agent.role}</span>
                <span className={styles.rowMeta}>{agent.vendor}</span>
                {agent.teamId !== null ? <span className={styles.rowMeta}>{agent.teamId}</span> : null}
                {agent.lastError !== null ? (
                  <span className={styles.rowDanger}>
                    {t('dashboard.agent.lastError', { message: agent.lastError })}
                  </span>
                ) : null}
              </button>
            ))}
          </div>
        ) : null}
      </section>
    </div>
  );
}

/** 详情主体：规范 agentId 已解析，订阅与事件驱动刷新在这一层。 */
function AgentBody(props: {
  agentId: string;
  api: DashboardMountProps['api'];
  hub: DashboardMountProps['hub'];
  onSelect: (selected: SelectedObject) => void;
}) {
  const t = useT();
  const events = useLiveEvents(props.hub, agentOpenInput(props.agentId));
  const detailVersion = eventCount(events, isAgentsRefreshEvent);
  // 日志清单对任何 agent.* / 关联事件都刷新（清单本身就是事件投影）
  const logsVersion = events.length;

  const detail = useApiGet<AgentDetailResponse>(
    props.api,
    `/api/agents/${encodeURIComponent(props.agentId)}`,
    detailVersion,
  );
  const logs = useApiGet<{ agentId: string; events: KernelEvent[]; count: number }>(
    props.api,
    `/api/agents/${encodeURIComponent(props.agentId)}/logs?order=desc&limit=100`,
    logsVersion,
  );

  const agent = detail.data;
  return (
    <>
      <section className={styles.section} aria-label={agent?.name ?? props.agentId}>
        <SectionStatus
          loading={detail.loading}
          errorMessage={detail.error?.message ?? null}
          empty={false}
          emptyKey="dashboard.empty"
        />
        {agent !== null ? (
          <>
            <dl className={styles.detailList}>
              <div className={styles.detailRow}>
                <dt>{t('dashboard.agent.field.state')}</dt>
                <dd>
                  <AgentStateBadge state={agent.state} />
                </dd>
              </div>
              <div className={styles.detailRow}>
                <dt>{t('dashboard.agent.field.role')}</dt>
                <dd>{agent.role}</dd>
              </div>
              <div className={styles.detailRow}>
                <dt>{t('dashboard.agent.field.vendor')}</dt>
                <dd>{agent.vendor}</dd>
              </div>
              <div className={styles.detailRow}>
                <dt>{t('dashboard.agent.field.model')}</dt>
                <dd>{agent.model ?? t('dashboard.none')}</dd>
              </div>
              <div className={styles.detailRow}>
                <dt>{t('dashboard.agent.field.cwd')}</dt>
                <dd className={styles.mono}>{agent.cwd}</dd>
              </div>
              <div className={styles.detailRow}>
                <dt>{t('dashboard.agent.field.team')}</dt>
                <dd>
                  {agent.teamId !== null ? (
                    <button
                      type="button"
                      className={styles.inlineButton}
                      onClick={() => props.onSelect({ kind: 'team', name: agent.teamId! })}
                    >
                      {agent.teamId}
                    </button>
                  ) : (
                    t('dashboard.none')
                  )}
                </dd>
              </div>
              <div className={styles.detailRow}>
                <dt>{t('dashboard.agent.field.project')}</dt>
                <dd>
                  {agent.projectId !== null ? (
                    <button
                      type="button"
                      className={styles.inlineButton}
                      onClick={() => props.onSelect({ kind: 'project', id: agent.projectId! })}
                    >
                      {agent.projectId}
                    </button>
                  ) : (
                    t('dashboard.none')
                  )}
                </dd>
              </div>
              <div className={styles.detailRow}>
                <dt>{t('dashboard.agent.field.pid')}</dt>
                <dd>{agent.pid !== null ? formatNumber(agent.pid) : t('dashboard.agent.noProcess')}</dd>
              </div>
              <div className={styles.detailRow}>
                <dt>{t('dashboard.agent.field.session')}</dt>
                <dd className={styles.mono}>{agent.sessionId ?? t('dashboard.none')}</dd>
              </div>
              <div className={styles.detailRow}>
                <dt>{t('dashboard.agent.field.resumeAttempts')}</dt>
                <dd>{formatNumber(agent.resumeAttempts)}</dd>
              </div>
              <div className={styles.detailRow}>
                <dt>{t('dashboard.agent.field.lastActiveAt')}</dt>
                <dd>{formatDateTime(new Date(agent.lastActiveAt))}</dd>
              </div>
              <div className={styles.detailRow}>
                <dt>{t('dashboard.agent.field.createdAt')}</dt>
                <dd>{formatDateTime(new Date(agent.createdAt))}</dd>
              </div>
            </dl>
            {agent.lastError !== null ? (
              // 最近错误如实展示（内核文本原样直显）
              <p className={styles.error}>
                {t('dashboard.agent.lastError', { message: agent.lastError })}
              </p>
            ) : null}
          </>
        ) : null}
      </section>
      <section className={styles.section} aria-label={t('dashboard.agent.logs.title')}>
        <h3 className={styles.sectionTitle}>
          {t('dashboard.agent.logs.title')}
          {logs.data !== null ? (
            <span className={styles.count}>{formatNumber(logs.data.count)}</span>
          ) : null}
        </h3>
        <SectionStatus
          loading={logs.loading}
          errorMessage={logs.error?.message ?? null}
          empty={logs.data !== null && logs.data.events.length === 0}
          emptyKey="dashboard.agent.logs.empty"
        />
        {logs.data !== null && logs.data.events.length > 0 ? (
          <EventRows events={logs.data.events} />
        ) : null}
      </section>
    </>
  );
}

/** Agent 资源详情页。agentRef 是 agent id 或名称（REST :ref 两者都认）。 */
export function AgentDetail(props: DashboardMountProps & { agentRef: string }) {
  // 先解析规范 id（:ref 可能是名称，WS filter 只认 agentId），解析成功后交给 AgentBody
  const resolve = useApiGet<AgentDetailResponse>(
    props.api,
    `/api/agents/${encodeURIComponent(props.agentRef)}`,
  );
  return (
    <div className={styles.page}>
      <header className={styles.pageHeader}>
        <h2 className={styles.pageTitle}>{resolve.data?.name ?? props.agentRef}</h2>
        {resolve.data !== null ? <span className={styles.mono}>{resolve.data.id}</span> : null}
      </header>
      {resolve.data === null ? (
        <section className={styles.section} aria-label={props.agentRef}>
          <SectionStatus
            loading={resolve.loading}
            errorMessage={resolve.error?.message ?? null}
            empty={false}
            emptyKey="dashboard.empty"
          />
        </section>
      ) : (
        <AgentBody
          agentId={resolve.data.id}
          api={props.api}
          hub={props.hub}
          onSelect={props.onSelect}
        />
      )}
    </div>
  );
}
