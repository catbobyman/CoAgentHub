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
import { AGENT_STATES, type AgentRole, type AgentState } from '../../../src/kernel/agents/types.js';
// tasks/state-machine：只依赖 shared/errors，浏览器安全（store/task-status 已在用同一条链）
import type { TaskStatus } from '../../../src/kernel/tasks/state-machine.js';
import { PLAN_NODE_MARKS, type PlanNodeMark } from '../../../src/kernel/observers/plan.js';
// teams/events：零 import 的常量表，浏览器安全
import { TEAM_EVENT_TYPES } from '../../../src/kernel/teams/events.js';
import { domainOf } from '../store/event-shapes.js';
import type { TaskStatusTone } from '../store/task-status.js';
import type { TimelineFilter } from '../store/timeline.js';
import {
  QUOTA_EVENT_TYPES,
  isInboxRefreshEvent,
  isQuotaRefreshEvent,
  quotaOpenInput,
  refreshVersion,
} from '../store/event-refresh.js';
import {
  isDecisionNotification,
  severityTone,
  type SeverityTone,
} from '../store/notification-kinds.js';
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

/**
 * 驾驶舱的厂商池订阅。**必须与 projectOpenInput 分开**：quota 事件在内核里
 * 不挂 projectId（quota/pool.ts 的 eventLog.append 只给 type/actor/payload），
 * 从 {projectId} 过滤的那条订阅里数它们永远数出 0——人盯着驾驶舱时厂商池
 * 被冻结，面板会一直显示「正常」。判据与过滤条件在 store/event-refresh 同源，
 * 检查器（inspector:quota）用的是同一份。
 */
export function projectQuotaOpenInput(projectId: string): OpenInput {
  return quotaOpenInput(`dashboard:project:${projectId}:quota`);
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

/**
 * 项目详情（目标 / 状态 / 任务计数）重拉判据。
 *
 * **刻意窄**：项目详情是聚合快照，没必要被高频的 agent.message/tool 流拉着重取。
 * 「最近活动」曾经跟着这条判据走（活动随详情一起拉），于是 observer.* / space.* /
 * team.channel.message / approval.* / notification.* 到达时活动区陈旧——主脑实机
 * 坐实过：内核已有 4 条项目事件，总览仍显示 3 条。现在活动区独立取数、
 * 走 projectActivityVersion，详情这条判据保持窄。
 */
export function isProjectDetailRefreshEvent(type: string): boolean {
  return type.startsWith('project.') || type.startsWith('task.') || type.startsWith('conversation.');
}

/**
 * 项目活动区的刷新版本号。
 *
 * 活动清单本身就是「事件按 project_id 的投影」（GET /api/projects/:ref/events），
 * 而驾驶舱订阅已按 projectId 过滤——**落进来的每一条都属本项目，因此每一条都算活动**。
 * 总览的「最近活动」与「活动」标签页共用这一个判据：两处对"什么算活动"只能有
 * 一个说法，否则同一份数据在两个位置显示出不同的新旧程度。
 */
export function projectActivityVersion(events: readonly { type: string }[]): number {
  return events.length;
}

/**
 * 「活动」标签页的类型过滤：**团队频道按 project_id 的投影**（SPEC §12.2 原文）。
 *
 * 与总览的「最近活动」刻意不同源：那里要的是"这个项目最近发生了什么"（全部
 * 事件），这里要的是"人和 Agent 在这个项目上说过什么"（频道对话）。把频道消息
 * 混在几十条 task.status.changed / agent.tool.invoked 里，等于没有频道视图。
 */
export const CHANNEL_ACTIVITY_TYPES: readonly string[] = [TEAM_EVENT_TYPES.channelMessage];

export function isChannelActivityEvent(type: string): boolean {
  return CHANNEL_ACTIVITY_TYPES.includes(type);
}

/** 「活动」标签页的刷新版本号：只有频道消息到达才重拉。 */
export function channelActivityVersion(events: readonly { type: string }[]): number {
  return refreshVersion(events, isChannelActivityEvent);
}

/** 项目 Agents 区重拉判据（生命周期与进程事件；高频的 message/tool 流不触发）。 */
export function isAgentsRefreshEvent(type: string): boolean {
  return type.startsWith('agent.lifecycle.') || type.startsWith('agent.process.');
}

// 收件箱与厂商池的刷新判据已上移共享：store/event-refresh.ts。
// 收口前这里的 isInboxRefreshEvent 硬编码 'notification.'（inbox-logic 用的是
// 内核导出的 NOTIFICATION_TYPE_PREFIX），isQuotaRefreshEvent 按前缀而检查器按
// 两元素白名单——同一条事件两个面给不同答案。现在各留调用点，规则一份。
export {
  QUOTA_EVENT_TYPES,
  isInboxRefreshEvent,
  isQuotaRefreshEvent,
};

/** 工作台跨项目状态（/api/status 与项目列表）重拉判据。 */
const WORKSPACE_STATUS_DOMAINS = new Set(['task', 'project', 'emergency', 'kernel']);
export function isWorkspaceStatusRefreshEvent(type: string): boolean {
  return WORKSPACE_STATUS_DOMAINS.has(domainOf(type));
}

/**
 * 事件流 → 刷新版本号。实现已上移共享（store/event-refresh.ts 的 refreshVersion）；
 * 驾驶舱这边的既有调用点与测试仍用 eventCount 这个名字，行为不变。
 */
export const eventCount = refreshVersion;

/**
 * useApiGet 上一轮排过的这一发是冲着哪个 (path, version) 去的。
 * 记的是"排程"而非"已发出"：突发里被 cleanup 取消的那几发也记，
 * 这样窗口内每次 version 跳都判定为重拉、继续压窗口（尾沿去抖不被破坏）。
 */
export interface FetchKey {
  path: string;
  version: number;
}

/**
 * 该不该压去抖窗口：只有"同一路径、version 真的跳了"才压。
 *
 * - `version === 0` 或 `prev === null`：首挂，立刻发；
 * - `prev.path !== path`：换了对象，用户在等新页面，立刻发；
 * - `prev.version === version`：同一 (path, version) 重入。这是 StrictMode 的
 *   mount→cleanup→mount（version 单调递增，正常重拉不会撞出相同值），不是
 *   事件突发，不该白等一个窗口；
 * - 其余（同 path、version 跳了）＝事件驱动重拉，压窗口合并突发。
 */
export function shouldDebounceFetch(prev: FetchKey | null, path: string, version: number): boolean {
  if (version === 0 || prev === null) return false;
  return prev.path === path && prev.version !== version;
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

/**
 * 「这个项目已归档」的唯一判据（28 号票三档 3C 的只读横幅）。
 *
 * 归档在内核里是终态：`allowedProjectTriggers('archived')` 返回空数组（零出边），
 * `isProjectOpenForWork('archived')` 为 false（不能往里派新活）。GUI 不抄这两条
 * 规则，只把状态归一后与终态比对——`'archived'` 是 ProjectStatus 的成员，
 * 状态机哪天改名，这行直接编译不过。
 */
export function isProjectArchived(status: string): boolean {
  return asProjectStatus(status) === 'archived';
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

// 「要人拍板」的判据已上移共享：store/notification-kinds.ts 的 isDecisionNotification
// （审批走**前缀**匹配，验收走全等）。收口前这里抄了一份类型字符串数组、
// inbox-logic 又全等硬判一次——内核作者在 task-routes.ts:414-419 点名警告过这形态。
export { isDecisionNotification };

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
    if (isDecisionNotification(item.type)) decisions.push(item);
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

// severity → 色调已上移共享（store/notification-kinds.ts）；SeverityTone 是
// TaskStatusTone 的子集，ToneBadge 直接吃得下。文案键**不**上移：i18n 分片有
// 所有权（dashboard.* 与 inbox.* 各自登记），跨分片共用键会让两片互相踩。
export { severityTone };
export type { SeverityTone };

const SEVERITY_MESSAGE_KEY: Record<string, MessageKey> = {
  info: 'dashboard.severity.info',
  warn: 'dashboard.severity.warn',
  error: 'dashboard.severity.error',
};

/**
 * severity → 文案键；**认不出返回 null，调用侧原样直显**。
 *
 * 与同文件 asTaskStatus/asAgentState/asProjectStatus/asDagMark 同一条纪律：
 * 收口前这里认不出就落回「提示」——把一个内核新加的 severity（比如 fatal）
 * 显示成最轻的那一档，是猜错了还装作没猜。
 */
export function severityMessageKey(severity: string): MessageKey | null {
  return SEVERITY_MESSAGE_KEY[severity] ?? null;
}

// ---------------------------------------------------------------------------
// 「取数失败」与「没列全」的判定（把沉默的谎话变成显式的话）
// ---------------------------------------------------------------------------

/** 多个取数来源的错误合并：第一条非空即展示（一条都没有返回 null）。 */
export function firstErrorMessage(
  errors: readonly (string | null | undefined)[],
): string | null {
  for (const message of errors) {
    if (message !== null && message !== undefined && message !== '') return message;
  }
  return null;
}

/**
 * 工作台「异常」区的空态判定。
 *
 * 每一路的入参语义是 **null = 还没拿到（加载中或拉失败）**、数字 = 已拿到的条数。
 * 只有四路**全部**拿到且全部为 0，才敢说"一切正常"。收口前的写法把
 * `split === null` 同时当成"加载中"和"拉失败"，于是 /api/inbox 返回 500 时
 * 这一区会打出「一切正常，暂无异常」——取数失败显示成一切正常是本仓明令要抓
 * 的一类缺陷，比报错难看得多。
 */
export function exceptionsAreaEmpty(counts: {
  inboxExceptions: number | null;
  errorAgents: number | null;
  frozenPools: number | null;
  blockedTasks: number | null;
}): boolean {
  const lanes = [
    counts.inboxExceptions,
    counts.errorAgents,
    counts.frozenPools,
    counts.blockedTasks,
  ];
  return lanes.every((lane) => lane === 0);
}

/**
 * 「这个清单没列全」的判定。
 *
 * 两种线上形态各一条：
 * - 响应带投影总数（/api/inbox 的 count 是**截窗口前**的总数）→ 窗口条数 < 总数即没列全；
 * - 响应不带总数、只有 limit（/api/projects 的 count 是 projects.length，即
 *   **截断之后**的条数，拿它当总数就是在说谎）→ 拿到的条数顶到 limit 即可能没列全。
 */
export function isWindowTruncated(shown: number, total: number): boolean {
  return shown < total;
}

export function isLimitReached(shown: number, limit: number): boolean {
  return shown >= limit;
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
// 3C：工作台「执行中」泳道（两态合并 + 执行者 join）
// ---------------------------------------------------------------------------

/**
 * 泳道要看的两个任务状态。
 *
 * **元组不是数组**：`GET /api/tasks` 的 `status` 只收单值（listTasksQuerySchema:369），
 * 所以泳道是两次请求前端合并，视图层按 [0]/[1] 各挂一个 hook——hook 不能进循环，
 * 而定长元组让"哪天加进第三个状态"变成编译错误而不是静默漏掉一态。
 */
export const RUNNING_TASK_STATUSES: readonly [TaskStatus, TaskStatus] = ['in_progress', 'assigned'];

/** 单态清单的取数路径（keyset，desc = 最近活动在前）。 */
export function runningTasksPath(status: TaskStatus, limit: number): string {
  return `/api/tasks?status=${encodeURIComponent(status)}&order=desc&limit=${limit}`;
}

/**
 * 两条单值 status 请求的结果合并。
 *
 * 去重按 id（一个任务同一时刻只可能在一个状态里，但两次请求之间任务可能从
 * assigned 迁到 in_progress，于是同一条会在两份结果里各出现一次——去重不做的话
 * 泳道会把它显示成两行）。排序按 updatedAt 降序；同一毫秒按 id 降序保证稳定。
 */
export function mergeRunningTasks<T extends { id: string; updatedAt: string }>(
  ...lists: ReadonlyArray<readonly T[]>
): T[] {
  const byId = new Map<string, T>();
  for (const list of lists) {
    for (const task of list) {
      if (!byId.has(task.id)) byId.set(task.id, task);
    }
  }
  return [...byId.values()].sort((a, b) => {
    const diff = ts(b.updatedAt) - ts(a.updatedAt);
    return diff !== 0 ? diff : b.id.localeCompare(a.id);
  });
}

/** id → 记录的索引（join 的既有先例：inspector/TaskInspector 的 agents Map）。 */
export function agentIndex<T extends { id: string }>(agents: readonly T[]): Map<string, T> {
  return new Map(agents.map((agent) => [agent.id, agent] as const));
}

/** 执行者的展示投影（vendor 为 null = join 不到，只能显示 id）。 */
export interface AgentBrief {
  name: string;
  vendor: string | null;
}

/**
 * TaskRecord 只有 assigneeAgentId，名字与厂商必须 join `/api/agents`。
 *
 * 两条边界各有说法：**没指派**返回 null（调用侧显示「未指派」）；
 * **join 不到**（Agent 已删、或 agents 快照这一轮拉失败）显示 id 兜底——
 * 显示空会让人以为这活没人接，而它其实正在跑。
 */
export function resolveAssignee<T extends { id: string; name: string; vendor: string }>(
  index: ReadonlyMap<string, T>,
  assigneeAgentId: string | null,
): AgentBrief | null {
  if (assigneeAgentId === null) return null;
  const found = index.get(assigneeAgentId);
  if (found === undefined) return { name: assigneeAgentId, vendor: null };
  return { name: found.name, vendor: found.vendor };
}

// ---------------------------------------------------------------------------
// 3C：Agent Teams 组织拓扑（Manager / Leader / Worker 三层）
// ---------------------------------------------------------------------------

/** `GET /api/manager` 在 Manager 不在位时返 404（agent-routes.ts:52-56）——预期分支，不是故障。 */
export function isManagerMissing(error: { code: string } | null | undefined): boolean {
  return error !== undefined && error !== null && error.code === 'not_found';
}

const LEADER_ROLE: AgentRole = 'leader';
const WORKER_ROLE: AgentRole = 'worker';

export interface TeamTopologyGroup<T> {
  /** null = 未归队 */
  teamId: string | null;
  leaders: T[];
  workers: T[];
  /**
   * role 既不是 leader 也不是 worker 的成员，按 role 值分桶。
   * 标题原样直显线上值——同 asTaskStatus 一族的纪律：认不出不猜，更不塞进
   * Worker 层假装它是个 Worker。
   */
  otherRoles: Array<{ role: string; agents: T[] }>;
}

/**
 * 项目 Agents → 团队内的两层拓扑（分组沿用 groupAgentsByTeam，不另起一套）。
 *
 * Manager 层**不在这里**：Manager 是 Workspace 单例（`GET /api/manager`），
 * 内核里与团队/Leader 之间没有归属外键，那条边是编排约定而不是查出来的数据。
 * 视图层必须把这句话显示出来（dashboard.topology.managerNote）。
 */
export function teamTopology<
  T extends { teamId: string | null; role: string; state: string; name: string },
>(agents: readonly T[]): Array<TeamTopologyGroup<T>> {
  return groupAgentsByTeam(agents).map((group) => {
    const leaders: T[] = [];
    const workers: T[] = [];
    const others = new Map<string, T[]>();
    for (const agent of group.agents) {
      if (agent.role === LEADER_ROLE) leaders.push(agent);
      else if (agent.role === WORKER_ROLE) workers.push(agent);
      else {
        const bucket = others.get(agent.role);
        if (bucket === undefined) others.set(agent.role, [agent]);
        else bucket.push(agent);
      }
    }
    return {
      teamId: group.teamId,
      leaders: sortAgentsForWork(leaders),
      workers: sortAgentsForWork(workers),
      otherRoles: [...others.entries()]
        .sort((a, b) => a[0].localeCompare(b[0]))
        .map(([role, members]) => ({ role, agents: sortAgentsForWork(members) })),
    };
  });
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
