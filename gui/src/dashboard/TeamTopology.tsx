/**
 * 项目驾驶舱「团队」标签页的组织拓扑（28 号票三档 3C）。
 *
 * 三层：Manager（`GET /api/manager`，Workspace 单例）/ Leader / Worker
 * （后两层从 `GET /api/agents?projectId=` 已有的 role 字段分，不开新端点）。
 *
 * 三条不许含糊的事实：
 * - `/api/manager` 的 **404 是正常分支**（Manager 还没创建），不是取数故障——
 *   判据 isManagerMissing，显示 dashboard.topology.managerMissing；
 * - Manager 与下面各层之间**内核没有归属外键**（Manager 是 Workspace 单例，
 *   不挂 team/project），那条边是编排约定。dashboard.topology.managerNote 必须
 *   显示，否则这张图会被读成"查出来的从属关系"；
 * - role 认不出的成员按 role 值单列一层、标题原样直显，不塞进 Worker 层。
 *
 * 连接线用 CSS 边框画（不是 SVG）：拓扑是纵向层级列表，SVG 会带来一套自己的
 * 坐标系与缩放问题，而这里要的只是"谁在谁下面"。
 */
import { useT, formatNumber } from '../i18n/index.js';
import type { SelectedObject } from '../shell/routing.js';
import {
  agentStateMessageKey,
  agentStateTone,
  asAgentState,
  isManagerMissing,
  teamTopology,
} from './dashboard-logic.js';
import { useApiGet } from './hooks.js';
import { SectionStatus, ToneDot } from './bits.js';
import type { DashboardMountProps } from './types.js';
import styles from './dashboard.module.css';

/** 拓扑节点要的字段（AgentRecord 的结构投影；Manager 记录没有 teamId/lastError）。 */
export interface TopologyAgent {
  id: string;
  name: string;
  role: string;
  vendor: string;
  state: string;
  teamId: string | null;
  lastError: string | null;
}

interface ManagerRecord {
  id: string;
  name: string;
  vendor: string;
  state: string;
  lastError: string | null;
}

/** 拓扑节点：名字 + 状态点（色调复用 agentStateTone）+ 厂商；点击进 Agent 详情。 */
function TopologyNode(props: {
  agent: { id: string; name: string; vendor: string; state: string; lastError: string | null };
  onSelect: (selected: SelectedObject) => void;
}) {
  const t = useT();
  const { agent } = props;
  const state = asAgentState(agent.state);
  return (
    <button
      type="button"
      className={styles.topoNode}
      aria-label={t('dashboard.topology.openAgent', { name: agent.name })}
      onClick={() => props.onSelect({ kind: 'agent', id: agent.id })}
    >
      <ToneDot
        tone={state !== null ? agentStateTone(state) : 'neutral'}
        label={state !== null ? t(agentStateMessageKey(state)) : agent.state}
      />
      <span className={styles.topoNodeName}>{agent.name}</span>
      <span className={styles.rowMeta}>{agent.vendor}</span>
      {agent.lastError !== null ? (
        <span className={styles.rowDanger}>
          {t('dashboard.agent.lastError', { message: agent.lastError })}
        </span>
      ) : null}
    </button>
  );
}

/** 一层（标签 + 若干节点）；节点为空时由调用方决定是否还要渲染这一层。 */
function TopologyLayer(props: {
  label: string;
  agents: readonly TopologyAgent[];
  emptyText: string | null;
  onSelect: (selected: SelectedObject) => void;
}) {
  return (
    <div className={styles.topoLayer}>
      <span className={styles.topoLayerLabel}>{props.label}</span>
      {props.agents.map((agent) => (
        <TopologyNode key={agent.id} agent={agent} onSelect={props.onSelect} />
      ))}
      {props.agents.length === 0 && props.emptyText !== null ? (
        <span className={styles.empty}>{props.emptyText}</span>
      ) : null}
    </div>
  );
}

export function TeamTopologyView(props: {
  api: DashboardMountProps['api'];
  /** 项目 Agents 快照（null = 还没拿到：加载中或拉失败） */
  agents: readonly TopologyAgent[] | null;
  agentsLoading: boolean;
  agentsError: string | null;
  /** Agent 生命周期事件的刷新版本（Manager 也跟着它重拉） */
  version: number;
  onSelect: (selected: SelectedObject) => void;
}) {
  const t = useT();
  const manager = useApiGet<ManagerRecord>(props.api, '/api/manager', props.version);
  // 404 = Manager 未创建（预期分支）；别的错误才是取数失败，如实展示
  const managerMissing = isManagerMissing(manager.error);
  const managerError = managerMissing ? null : (manager.error?.message ?? null);
  const groups = props.agents !== null ? teamTopology(props.agents) : null;

  return (
    <section
      className={`${styles.section} ${styles.sectionWide}`}
      aria-label={t('dashboard.topology.title')}
    >
      <h3 className={styles.sectionTitle}>{t('dashboard.topology.title')}</h3>

      {/* ---- Manager 层（Workspace 单例；与下面各层的边是编排约定） ---- */}
      <div className={styles.topoLayer}>
        <span className={styles.topoLayerLabel}>{t('dashboard.topology.manager')}</span>
        {manager.data !== null ? (
          <TopologyNode agent={manager.data} onSelect={props.onSelect} />
        ) : null}
        {manager.data === null && managerMissing ? (
          <span className={styles.empty}>{t('dashboard.topology.managerMissing')}</span>
        ) : null}
      </div>
      {managerError !== null ? (
        <p className={styles.error}>{t('dashboard.loadError', { message: managerError })}</p>
      ) : null}
      {manager.loading && manager.data === null && !managerMissing && managerError === null ? (
        <p className={styles.loading}>{t('dashboard.loading')}</p>
      ) : null}
      <p className={styles.note}>{t('dashboard.topology.managerNote')}</p>

      {/* ---- Leader / Worker 层（按团队分组，组内再分层） ---- */}
      <SectionStatus
        loading={props.agentsLoading}
        errorMessage={props.agentsError}
        empty={groups !== null && groups.length === 0}
        emptyKey="dashboard.topology.empty"
      />
      {groups !== null && groups.length > 0 ? (
        <div className={styles.topoTeams}>
          {groups.map((group) => {
            const size =
              group.leaders.length +
              group.workers.length +
              group.otherRoles.reduce((sum, bucket) => sum + bucket.agents.length, 0);
            return (
              <div key={group.teamId ?? ''} className={styles.topoTeam}>
                <h4 className={styles.sectionTitle}>
                  {group.teamId ?? t('dashboard.topology.unteamed')}
                  {group.teamId !== null ? (
                    <button
                      type="button"
                      className={styles.inlineButton}
                      onClick={() => props.onSelect({ kind: 'team', name: group.teamId! })}
                    >
                      {t('dashboard.team.openChannel')}
                    </button>
                  ) : null}
                  <span className={styles.count}>{formatNumber(size)}</span>
                </h4>
                {/* Leader 层空着也要渲染：「这个团队还没有 Leader」是一句要说的话 */}
                <TopologyLayer
                  label={t('dashboard.topology.leaders')}
                  agents={group.leaders}
                  emptyText={t('dashboard.topology.noLeader')}
                  onSelect={props.onSelect}
                />
                {group.workers.length > 0 ? (
                  <TopologyLayer
                    label={t('dashboard.topology.workers')}
                    agents={group.workers}
                    emptyText={null}
                    onSelect={props.onSelect}
                  />
                ) : null}
                {group.otherRoles.map((bucket) => (
                  <TopologyLayer
                    key={bucket.role}
                    label={bucket.role}
                    agents={bucket.agents}
                    emptyText={null}
                    onSelect={props.onSelect}
                  />
                ))}
              </div>
            );
          })}
        </div>
      ) : null}
    </section>
  );
}
