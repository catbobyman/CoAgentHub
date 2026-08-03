/**
 * B 形态（工作台 / 项目驾驶舱 / 资源页）的纯逻辑层（17 号票）。
 *
 * 与 room-logic / inspector-logic 同款纪律：全部 `(输入) -> 输出` 纯函数，
 * React 无关，node:test 直测（test/unit/gui-dashboard-logic.test.ts）。
 * 组件只消费，不复制任何一行规则。
 *
 * 内核 import 全部来自浏览器安全纯模块（16-api-surface.md §5 白名单精神）：
 * - projects/state-machine：只依赖 shared/errors；
 * - agents/types：只依赖 shared/errors（VendorId 是 type-only import）；
 * - observers/plan：零运行时依赖（TaskStatus 是 type-only import），
 *   PlanNodeMark / PLAN_NODE_MARKS 的唯一真相在它那里，这里不抄。
 * plan-observer.ts 顶层 import node:fs，**不可** import——DAG 视图形状在下面
 * 按结构投影重新声明（与 inspector 声明 TaskDetail 的既有做法一致）。
 */
import {
  PROJECT_STATUSES,
  type ProjectStatus,
} from '../../../src/kernel/projects/state-machine.js';
import { AGENT_STATES, type AgentState } from '../../../src/kernel/agents/types.js';
import { PLAN_NODE_MARKS, type PlanNodeMark } from '../../../src/kernel/observers/plan.js';
import { domainOf } from '../store/event-shapes.js';
import type { TaskStatusTone } from '../store/task-status.js';
import type { TimelineFilter } from '../store/timeline.js';
import type { MessageKey } from '../i18n/index.js';

// ---------------------------------------------------------------------------
// 订阅装配（id 自命名空间 dashboard:*；卸载 close 由组件层配对）
// ---------------------------------------------------------------------------

export interface OpenInput {
  id: string;
  filter: TimelineFilter;
  /** null = 只要新事件（快照来自 REST，事件只当刷新铃） */
  since: number | null;
}

/** 项目驾驶舱订阅：按 projectId 过滤（task.* 事件带 projectId 关联，看得到）。 */
export function projectOpenInput(projectId: string): OpenInput {
  return { id: `dashboard:project:${projectId}`, filter: { projectId }, since: null };
}

/** 工作台订阅：无过滤 tail（与外壳的 shell:tail 并存，同一条 WS 多路复用）。 */
export const WORKSPACE_OPEN_INPUT: OpenInput = { id: 'dashboard:workspace', filter: {}, since: null };

/** Agent 详情页订阅：按 agentId 过滤。 */
export function agentOpenInput(agentId: string): OpenInput {
  return { id: `dashboard:agent:${agentId}`, filter: { agentId }, since: null };
}

// ---------------------------------------------------------------------------
// 刷新判据（事件 → 哪个 REST 快照该重拉）
// ---------------------------------------------------------------------------

/**
 * DAG 重拉判据。核心是 `observer.plan.parsed`（plan.md 变了、内核重解析了——
 * events.ts 写明这条事件存在的理由就是 GUI 知道何时重拉 /dag）；其余 observer.plan.*
 * （环/坏依赖/漂移）与任务派单/状态迁移同样会改变图上节点的对账信息。
 */
export function isDagRefreshEvent(type: string): boolean {
  return (
    type.startsWith('observer.plan.') ||
    type === 'task.status.changed' ||
    type.startsWith('task.lifecycle.')
  );
}

/** 项目详情（目标/状态/任务计数/最近活动）重拉判据。 */
export function isProjectDetailRefreshEvent(type: string): boolean {
  return type.startsWith('project.') || type.startsWith('task.') || type.startsWith('conversation.');
}

/** 项目 Agents 区重拉判据（生命周期与进程事件；高频的 message/tool 流不触发）。 */
export function isAgentsRefreshEvent(type: string): boolean {
  return type.startsWith('agent.lifecycle.') || type.startsWith('agent.process.');
}

/** 收件箱投影重拉判据（Inbox 的唯一来源是 notification.*）。 */
export function isInboxRefreshEvent(type: string): boolean {
  return type.startsWith('notification.');
}

/** 厂商池重拉判据（quota 事件不挂 taskId/projectId，靠无过滤订阅看到）。 */
export function isQuotaRefreshEvent(type: string): boolean {
  return type.startsWith('notification.quota.');
}

/** 工作台跨项目状态（/api/status 与项目列表）重拉判据。 */
const WORKSPACE_STATUS_DOMAINS = new Set(['task', 'project', 'emergency', 'kernel']);
export function isWorkspaceStatusRefreshEvent(type: string): boolean {
  return WORKSPACE_STATUS_DOMAINS.has(domainOf(type));
}

/**
 * 事件流 → 刷新版本号：符合判据的事件计数（inspector-logic.refreshVersion 的
 * 同构副本；两个并行面各持己份，与 room/inspector 的既有分界一致）。
 */
export function eventCount(
  events: readonly { type: string }[],
  predicate: (type: string) => boolean,
): number {
  let version = 0;
  for (const event of events) {
    if (predicate(event.type)) version += 1;
  }
  return version;
}

// ---------------------------------------------------------------------------
// DAG 视图（GET /api/projects/:ref/dag 的结构投影 + 分层布局）
// ---------------------------------------------------------------------------

/** plan-observer.ts DagNodeView 的结构投影（taskStatus 保持 string，认不出原样直显）。 */
export interface DagNode {
  id: string;
  mark: PlanNodeMark;
  title: string;
  dependsOn: string[];
  assignedTo: string | null;
  line: number;
  taskId: string | null;
  taskStatus: string | null;
  /** 标记与任务状态不符——必须可见，不许吞 */
  drift: boolean;
  /** 还没就绪的依赖（只有标记为 done 的依赖算就绪） */
  unreadyDependsOn: string[];
}

export interface DagProblem {
  kind: string;
  nodeId: string;
  message: string;
  cycle?: string[];
}

/** plan-observer.ts ProjectDagView 的结构投影。 */
export interface DagView {
  projectId: string;
  projectName: string;
  strict: boolean;
  planPath: string | null;
  readState: 'ok' | 'no_plan' | 'unreadable';
  readError: string | null;
  hash: string | null;
  nodes: DagNode[];
  problems: DagProblem[];
  unparsed: Array<{ line: number; text: string }>;
  /** 计划里已删但任务还活着的单——必须可见 */
  orphanTasks: Array<{ taskId: string; planNodeId: string; status: string }>;
}

/**
 * 拓扑分层：node 的层号 = 图内依赖的最大层号 + 1（无图内依赖 = 第 0 层）。
 *
 * 边界规则（每条都有测试钉着）：
 * - 未知依赖（指向图外）与自依赖不参与分层——它们已在 problems /
 *   unreadyDependsOn 里如实呈现，分层只回答"先后顺序怎么排"；
 * - 环依赖：沿访问路径遇到回边即断开该边（环成员会被排进相邻层），
 *   **绝不悬挂**，且每个节点恰好出现一次；
 * - 显式栈实现，不吃递归深度（与内核 detectCycles 同款理由：深链是合法计划）。
 */
export function dagLayers<T extends { id: string; dependsOn: readonly string[] }>(
  nodes: readonly T[],
): T[][] {
  const byId = new Map(nodes.map((node) => [node.id, node] as const));
  const depth = new Map<string, number>();
  const onPath = new Set<string>();

  for (const root of nodes) {
    if (depth.has(root.id)) continue;
    const frames: Array<{ node: T; at: number; best: number }> = [{ node: root, at: 0, best: 0 }];
    onPath.add(root.id);
    while (frames.length > 0) {
      const frame = frames[frames.length - 1]!;
      if (frame.at < frame.node.dependsOn.length) {
        const depId = frame.node.dependsOn[frame.at]!;
        frame.at += 1;
        if (depId === frame.node.id) continue; // 自依赖不参与分层
        const dep = byId.get(depId);
        if (dep === undefined) continue; // 未知依赖不参与分层
        const known = depth.get(depId);
        if (known !== undefined) {
          frame.best = Math.max(frame.best, known + 1);
          continue;
        }
        if (onPath.has(depId)) continue; // 环：断开这条回边
        frames.push({ node: dep, at: 0, best: 0 });
        onPath.add(depId);
        continue;
      }
      frames.pop();
      onPath.delete(frame.node.id);
      depth.set(frame.node.id, frame.best);
      const parent = frames[frames.length - 1];
      if (parent !== undefined) parent.best = Math.max(parent.best, frame.best + 1);
    }
  }

  const layers: T[][] = [];
  for (const node of nodes) {
    const d = depth.get(node.id) ?? 0;
    (layers[d] ??= []).push(node);
  }
  // 层号自 0 起必然连续（层 d>0 意味着有依赖在 d-1），filter 只是防御
  return layers.filter((layer) => layer !== undefined);
}

/** 线上任意字符串 → 计划标记归一；认不出返回 null（调用侧原样直显）。 */
export function asDagMark(value: string): PlanNodeMark | null {
  return (PLAN_NODE_MARKS as readonly string[]).includes(value) ? (value as PlanNodeMark) : null;
}

const DAG_MARK_TONE: Record<PlanNodeMark, TaskStatusTone> = {
  todo: 'neutral',
  doing: 'accent',
  done: 'ok',
  blocked: 'danger',
};

export function dagMarkTone(mark: PlanNodeMark): TaskStatusTone {
  return DAG_MARK_TONE[mark];
}

export function dagMarkMessageKey(mark: PlanNodeMark): MessageKey {
  return `dashboard.dag.mark.${mark}`;
}

// ---------------------------------------------------------------------------
// 项目 / Agent 状态的展示映射（状态全集 import 内核，不抄字符串数组）
// ---------------------------------------------------------------------------

export function asProjectStatus(value: string): ProjectStatus | null {
  return (PROJECT_STATUSES as readonly string[]).includes(value) ? (value as ProjectStatus) : null;
}

const PROJECT_STATUS_TONE: Record<ProjectStatus, TaskStatusTone> = {
  draft: 'neutral',
  active: 'accent',
  paused: 'warn',
  completed: 'ok',
  archived: 'neutral',
};

export function projectStatusTone(status: ProjectStatus): TaskStatusTone {
  return PROJECT_STATUS_TONE[status];
}

export function projectStatusMessageKey(status: ProjectStatus): MessageKey {
  return `dashboard.projectStatus.${status}`;
}

export function asAgentState(value: string): AgentState | null {
  return (AGENT_STATES as readonly string[]).includes(value) ? (value as AgentState) : null;
}

const AGENT_STATE_TONE: Record<AgentState, TaskStatusTone> = {
  active: 'accent',
  sleeping: 'neutral',
  disabled: 'neutral',
  error: 'danger',
};

export function agentStateTone(state: AgentState): TaskStatusTone {
  return AGENT_STATE_TONE[state];
}

export function agentStateMessageKey(state: AgentState): MessageKey {
  return `dashboard.agentState.${state}`;
}

// ---------------------------------------------------------------------------
// 收件箱条目的工作台/驾驶舱投影（InboxItem 的结构投影）
// ---------------------------------------------------------------------------

export interface InboxItemLite {
  id: string;
  seq: number;
  ts: string;
  type: string;
  severity: string;
  title: string;
  detail: string;
  hint: string | null;
  taskId: string | null;
  conversationId: string | null;
  agentId: string | null;
  teamId: string | null;
  projectId: string | null;
}

/** 要人拍板的两类：审批请求与验收请求（api-surface §2.2 notification 族）。 */
export const DECISION_ITEM_TYPES: readonly string[] = [
  'notification.approval.requested',
  'notification.task.review_required',
];

export interface InboxSplit<T> {
  /** 待你拍板（审批/验收） */
  decisions: T[];
  /** 异常（severity warn/error 且不是拍板类） */
  exceptions: T[];
  /** 其余提示 */
  rest: T[];
}

/** 收件箱条目 → 工作台三分：拍板类优先归 decisions（即便 severity 是 warn）。 */
export function splitInboxItems<T extends { type: string; severity: string }>(
  items: readonly T[],
): InboxSplit<T> {
  const decisions: T[] = [];
  const exceptions: T[] = [];
  const rest: T[] = [];
  for (const item of items) {
    if (DECISION_ITEM_TYPES.includes(item.type)) decisions.push(item);
    else if (item.severity === 'warn' || item.severity === 'error') exceptions.push(item);
    else rest.push(item);
  }
  return { decisions, exceptions, rest };
}

/**
 * 项目驾驶舱「待你处理」= 收件箱按 projectId 投影。
 *
 * 注意已知边界：`notification.approval.requested` 刻意不挂顶层 taskId（api-surface
 * §2.6），其 projectId 也可能为空——那类条目只出现在工作台聚合，不冒充某个项目的。
 */
export function projectInboxItems<T extends { projectId: string | null }>(
  items: readonly T[],
  projectId: string,
): T[] {
  return items.filter((item) => item.projectId === projectId);
}

export function severityTone(severity: string): TaskStatusTone {
  if (severity === 'error') return 'danger';
  if (severity === 'warn') return 'warn';
  return 'neutral';
}

export function severityMessageKey(severity: string): MessageKey {
  if (severity === 'error') return 'dashboard.severity.error';
  if (severity === 'warn') return 'dashboard.severity.warn';
  return 'dashboard.severity.info';
}

// ---------------------------------------------------------------------------
// 列表排序 / 分组
// ---------------------------------------------------------------------------

function ts(iso: string): number {
  const parsed = Date.parse(iso);
  return Number.isNaN(parsed) ? 0 : parsed;
}

/** 工作台项目排序：未归档在前（按最近更新降序），已归档垫底（同样降序）。 */
export function sortProjectsForWorkspace<T extends { status: string; updatedAt: string }>(
  projects: readonly T[],
): T[] {
  return [...projects].sort((a, b) => {
    const aArchived = a.status === 'archived' ? 1 : 0;
    const bArchived = b.status === 'archived' ? 1 : 0;
    if (aArchived !== bArchived) return aArchived - bArchived;
    return ts(b.updatedAt) - ts(a.updatedAt);
  });
}

const AGENT_STATE_ORDER: Record<AgentState, number> = { active: 0, sleeping: 1, error: 2, disabled: 3 };

/** 「正在工作的 Agents」排序：active 在前，error 排在 disabled 前（异常要更显眼）。 */
export function sortAgentsForWork<T extends { state: string; name: string }>(
  agents: readonly T[],
): T[] {
  return [...agents].sort((a, b) => {
    const aOrder = AGENT_STATE_ORDER[asAgentState(a.state) ?? 'disabled'];
    const bOrder = AGENT_STATE_ORDER[asAgentState(b.state) ?? 'disabled'];
    if (aOrder !== bOrder) return aOrder - bOrder;
    return a.name.localeCompare(b.name);
  });
}

export interface TeamGroup<T> {
  /** null = 未挂团队 */
  teamId: string | null;
  agents: T[];
}

/** 项目「团队」标签的分组：按团队名排序，未挂团队的一组垫底。 */
export function groupAgentsByTeam<T extends { teamId: string | null }>(
  agents: readonly T[],
): Array<TeamGroup<T>> {
  const byTeam = new Map<string, T[]>();
  const loose: T[] = [];
  for (const agent of agents) {
    if (agent.teamId === null) {
      loose.push(agent);
      continue;
    }
    const bucket = byTeam.get(agent.teamId);
    if (bucket === undefined) byTeam.set(agent.teamId, [agent]);
    else bucket.push(agent);
  }
  const groups: Array<TeamGroup<T>> = [...byTeam.entries()]
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([teamId, members]) => ({ teamId, agents: members }));
  if (loose.length > 0) groups.push({ teamId: null, agents: loose });
  return groups;
}

// ---------------------------------------------------------------------------
// 事件行的展示摘要（内核文本按原样展示，不进 i18n 目录）
// ---------------------------------------------------------------------------

const SUMMARY_KEYS = ['message', 'title', 'text', 'detail', 'summary', 'note'] as const;

/** 事件 payload 里最像"一句话"的字段；一个都没有返回 null（调用侧只显 type）。 */
export function eventSummaryText(event: { payload: Record<string, unknown> }): string | null {
  for (const key of SUMMARY_KEYS) {
    const value = event.payload[key];
    if (typeof value === 'string' && value.trim() !== '') return value;
  }
  return null;
}
