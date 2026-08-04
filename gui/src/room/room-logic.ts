import { t } from '../i18n/index.js';
import type { KernelEvent } from '../../../src/kernel/events/types.js';
import type { RoomTarget } from '../api/contract.js';
import type { TimelineFilter } from '../store/timeline.js';
import { classifyEvent } from '../store/event-shapes.js';
import type {
  ApprovalShape,
  InterventionShape,
  SupervisionShape,
  WorktreeShape,
} from '../store/event-shapes.js';

/**
 * 任务房间的纯逻辑层：订阅装配、composer 档位与请求体、事件→卡片变体、
 * 验收/审批/介入动作到端点的映射。
 *
 * 全部是 `(输入) -> 输出` 的纯函数，React 无关——16 号票测试策略要求这些
 * 规则可以在 node:test 里穷举成判决表（test/unit/gui-room-*.test.ts），
 * 组件只消费，不复制任何一行规则。
 */

// ---------------------------------------------------------------------------
// 订阅装配
// ---------------------------------------------------------------------------

/** 房间订阅 id：一个房间一条订阅，id 按目标唯一（hub.open 撞 id 会抛）。 */
export function roomSubscriptionId(target: RoomTarget): string {
  switch (target.kind) {
    case 'task':
      return `room:task:${target.id}`;
    case 'conversation':
      return `room:conversation:${target.id}`;
    case 'team':
      return `room:team:${target.name}`;
  }
}

/** 订阅过滤器：与 EventLog.query 严格同义（给定字段精确相等）。 */
export function roomFilter(target: RoomTarget): TimelineFilter {
  switch (target.kind) {
    case 'task':
      return { taskId: target.id };
    case 'conversation':
      return { conversationId: target.id };
    case 'team':
      // team.channel.message 等事件顶层 teamId=团队名（26 号票 §2.8）
      return { teamId: target.name };
  }
}

/** hub.open 的入参：since=0 从头补收全部历史（排他游标语义）。 */
export function roomOpenInput(target: RoomTarget): {
  id: string;
  filter: TimelineFilter;
  since: number;
} {
  return { id: roomSubscriptionId(target), filter: roomFilter(target), since: 0 };
}

// ---------------------------------------------------------------------------
// composer 三形态（票面：task 排队/打断；conversation 无 interrupt；team 三档）
// ---------------------------------------------------------------------------

export type ChannelMode = 'publish' | 'mention' | 'coordinator';

/** 26 号票裁决的三档，顺序即 UI 展示顺序；默认档必须是 publish。 */
export const CHANNEL_MODES: readonly ChannelMode[] = ['publish', 'mention', 'coordinator'];

export interface ComposerSpec {
  form: RoomTarget['kind'];
  /** 只有 task 有：conversation 刻意没有 interrupt，team 频道没有"当前回合"可打断 */
  hasInterrupt: boolean;
  /** 只有 team 有：三档互斥；其余目标为 null */
  channelModes: readonly ChannelMode[] | null;
}

/** target → composer 形态判决（判决表测试的对象）。 */
export function composerSpec(target: RoomTarget): ComposerSpec {
  switch (target.kind) {
    case 'task':
      return { form: 'task', hasInterrupt: true, channelModes: null };
    case 'conversation':
      return { form: 'conversation', hasInterrupt: false, channelModes: null };
    case 'team':
      return { form: 'team', hasInterrupt: false, channelModes: CHANNEL_MODES };
  }
}

/** 一次发送的完整意图：非法组合（如 conversation+interrupt）在类型上不可表达。 */
export type ComposerSend =
  | { kind: 'task'; taskId: string; text: string; interrupt: boolean }
  | { kind: 'conversation'; conversationId: string; text: string }
  | { kind: 'team'; team: string; text: string; mode: 'publish' }
  | { kind: 'team'; team: string; text: string; mode: 'mention'; mention: string }
  | { kind: 'team'; team: string; text: string; mode: 'coordinator' };

/** REST 请求计划：api.post(path, body) 的直接入参。 */
export interface ApiRequestPlan {
  path: string;
  body: Record<string, unknown>;
}

/**
 * 发送意图 → 请求计划。
 *
 * 后端全部 strictObject：多一个字段就是 400，所以 publish 档**不带**
 * mention/coordinator 键，mention 档不带 coordinator，反之亦然。
 */
export function composerRequest(send: ComposerSend): ApiRequestPlan {
  if (send.text.trim() === '') {
    throw new Error(t('room.composer.textRequired'));
  }
  switch (send.kind) {
    case 'task':
      return {
        path: `/api/tasks/${encodeURIComponent(send.taskId)}/messages`,
        body: { text: send.text, interrupt: send.interrupt },
      };
    case 'conversation':
      return {
        path: `/api/conversations/${encodeURIComponent(send.conversationId)}/messages`,
        body: { text: send.text },
      };
    case 'team': {
      const path = `/api/teams/${encodeURIComponent(send.team)}/messages`;
      switch (send.mode) {
        case 'publish':
          return { path, body: { text: send.text } };
        case 'mention': {
          if (send.mention.trim() === '') {
            throw new Error(t('room.composer.mentionRequired'));
          }
          return { path, body: { text: send.text, mention: send.mention } };
        }
        case 'coordinator':
          return { path, body: { text: send.text, coordinator: true } };
      }
    }
  }
}

// ---------------------------------------------------------------------------
// @成员 的候选（26 号票的 mention 档）
// ---------------------------------------------------------------------------

/** 团队详情里的活实例投影（team-routes.ts agentView 的子集）。 */
export interface TeamInstance {
  id: string;
  name: string;
}

/** `GET /api/teams/:name` 里 composer 用得着的那部分。 */
export interface TeamView {
  members: Array<{
    /** **成员位**的名字（团队资产里的槽位），不是 Agent 的名字 */
    name: string;
    instances?: TeamInstance[];
  }>;
  /** 对不上任何成员位、但确实挂在这个团队下的 Agent——它们同样 @ 得到 */
  unmatchedInstances?: TeamInstance[];
}

/** @ 下拉的一个候选：value 是发给内核的 mention，其余字段供渲染文案。 */
export interface MentionOption {
  value: string;
  agent: string;
  /** 它占的成员位；对不上成员位的实例为 null */
  slot: string | null;
}

/**
 * 候选只能是**活实例**，不能是成员位。
 *
 * 内核按 `agent.id === mention || agent.name === mention` 在这个团队的活 Agent 里
 * 找人（teams/service.ts），而成员位 `dev` 实例化出来的 Agent 叫 `frontend-dev`——
 * 两个命名空间。拿成员位名去 @，内核一个人也找不到，消息只落库、回执里是
 * undelivered，26 号票的 @成员 唤醒档在 GUI 上就成了一个恒不生效的按钮。
 *
 * value 取 agent.id 而不是名字：名字可改，id 不会。
 */
export function mentionOptionsOf(team: TeamView): MentionOption[] {
  const options: MentionOption[] = [];
  for (const member of team.members) {
    for (const instance of member.instances ?? []) {
      options.push({ value: instance.id, agent: instance.name, slot: member.name });
    }
  }
  for (const instance of team.unmatchedInstances ?? []) {
    options.push({ value: instance.id, agent: instance.name, slot: null });
  }
  return options;
}

// ---------------------------------------------------------------------------
// TaskMetaBar 介入动作 → 端点（design/16-api-surface.md §1.4 / §1.6）
// ---------------------------------------------------------------------------

export type MetaBarAction =
  | { action: 'pause' | 'resume' | 'retry'; taskId: string; note?: string }
  | { action: 'reassign'; taskId: string; assignee: string }
  | { action: 'cancel'; taskId: string; reason: string }
  | { action: 'emergency_stop'; taskId: string };

export function metaBarRequest(input: MetaBarAction): ApiRequestPlan {
  switch (input.action) {
    case 'pause':
    case 'resume':
    case 'retry': {
      const note = input.note?.trim();
      return {
        path: `/api/tasks/${encodeURIComponent(input.taskId)}/${input.action}`,
        body: note !== undefined && note !== '' ? { note } : {},
      };
    }
    case 'reassign': {
      if (input.assignee.trim() === '') {
        throw new Error(t('room.metabar.assigneeRequired'));
      }
      return {
        path: `/api/tasks/${encodeURIComponent(input.taskId)}/reassign`,
        body: { assignee: input.assignee },
      };
    }
    case 'cancel': {
      if (input.reason.trim() === '') {
        throw new Error(t('room.metabar.reasonRequired'));
      }
      return {
        path: `/api/tasks/${encodeURIComponent(input.taskId)}/cancel`,
        body: { reason: input.reason },
      };
    }
    case 'emergency_stop':
      return {
        path: '/api/emergency-stop',
        body: { target: `task:${input.taskId}` },
      };
  }
}

// ---------------------------------------------------------------------------
// 验收 / 审批动作 → inbox 端点（双投影：不存在独立的任务验收端点）
// ---------------------------------------------------------------------------

export type InboxDecision =
  | { action: 'approve'; note?: string; force?: boolean }
  | { action: 'reject'; reason: string };

/**
 * 时间流里的 [通过验收][打回] 与审批卡 [放行][拒绝] 都走这一条：
 * `POST /api/inbox/:id/approve|reject`，id 即 notification 事件的 id。
 * force 只在显式为 true 时上行（人类越权门，UI 只在首次失败后提供）。
 */
export function inboxDecisionRequest(itemRef: string, decision: InboxDecision): ApiRequestPlan {
  const base = `/api/inbox/${encodeURIComponent(itemRef)}`;
  if (decision.action === 'approve') {
    const note = decision.note?.trim();
    return {
      path: `${base}/approve`,
      body: {
        ...(note !== undefined && note !== '' ? { note } : {}),
        ...(decision.force === true ? { force: true } : {}),
      },
    };
  }
  if (decision.reason.trim() === '') {
    throw new Error(t('room.review.reasonRequired'));
  }
  return { path: `${base}/reject`, body: { reason: decision.reason } };
}

// ---------------------------------------------------------------------------
// 事件 → 卡片变体（classifyEvent 之上的房间层细分；只消费不重写分类）
// ---------------------------------------------------------------------------

export type AgentMessageKind = 'inform' | 'request' | 'escalate';

const AGENT_MESSAGE_KINDS: readonly string[] = ['inform', 'request', 'escalate'];

export type CardVariant =
  | `supervision.${SupervisionShape['variant']}`
  | `worktree.${WorktreeShape['variant']}`
  | `intervention.${InterventionShape['variant']}`
  | `approval.${ApprovalShape['outcome']}`
  | 'review_required'
  | 'approval_requested'
  | `agent_message.${AgentMessageKind}`
  | `channel.${ChannelMode}`
  | 'conversation_message'
  | 'agent_text'
  | 'agent_thinking'
  | `generic.${string}`;

/** team.channel.message 的档位判别（26 号票 §2.8 的 payload 形状）。 */
export function channelModeOf(payload: Record<string, unknown>): ChannelMode {
  if (payload['coordinator'] === true) return 'coordinator';
  if (typeof payload['mention'] === 'string' && payload['mention'] !== '') return 'mention';
  return 'publish';
}

/**
 * 事件 → 渲染变体名。四大形态家族直接沿用 classifyEvent 的判别；
 * 落回 generic 的事件在这里做房间层细分（验收卡 / 审批请求卡 / 消息卡 /
 * agent 文本卡），其余按域兜底。任何输入都有变体，绝不抛错。
 */
export function cardVariant(event: KernelEvent): CardVariant {
  const shape = classifyEvent(event);
  switch (shape.kind) {
    case 'supervision':
      return `supervision.${shape.variant}`;
    case 'worktree':
      return `worktree.${shape.variant}`;
    case 'intervention':
      return `intervention.${shape.variant}`;
    case 'approval':
      return `approval.${shape.outcome}`;
    case 'generic':
      break;
  }
  const { type, payload } = event;
  if (type === 'notification.task.review_required') return 'review_required';
  if (type === 'notification.approval.requested') return 'approval_requested';
  if (type === 'task.thread.message') {
    const kind = payload['kind'];
    if (typeof kind === 'string' && AGENT_MESSAGE_KINDS.includes(kind)) {
      return `agent_message.${kind as AgentMessageKind}`;
    }
  }
  if (type === 'team.channel.message') return `channel.${channelModeOf(payload)}`;
  if (type === 'conversation.thread.message') return 'conversation_message';
  if (type === 'agent.message.text') return 'agent_text';
  if (type === 'agent.message.thinking') return 'agent_thinking';
  return `generic.${shape.domain}`;
}

// ---------------------------------------------------------------------------
// 跨事件读法（同一订阅内的收口判定）
// ---------------------------------------------------------------------------

export type ReassignOutcome = 'pending' | 'completed' | 'rolled_back';

/**
 * reassigned 卡的收口判定（tasks/events.ts:93-99 的读取契约）：
 * pending 之后只会二选一收口——completed 或 rolled_back；见到 rolled_back
 * 即判"改派已撤销"，**不得继续等 completed**。多次改派时取该事件之后
 * 最先出现的收口（改派持任务锁串行，收口必先于下一次改派）。
 */
export function reassignOutcome(
  events: readonly KernelEvent[],
  reassigned: KernelEvent,
): ReassignOutcome {
  for (const event of events) {
    if (event.seq <= reassigned.seq) continue;
    if (event.taskId !== reassigned.taskId) continue;
    if (event.type === 'task.lifecycle.reassign_rolled_back') return 'rolled_back';
    if (event.type === 'task.lifecycle.reassign_notifications_completed') return 'completed';
  }
  return reassigned.payload['notificationState'] === 'pending' ? 'pending' : 'completed';
}

/**
 * 这条待办（验收卡/审批卡）是不是已被处理：Inbox 的处理标记是反向事件
 * `notification.item.resolved`，payload.targetEventId 指回原条目。
 */
export function isItemResolved(events: readonly KernelEvent[], targetEventId: string): boolean {
  return events.some(
    (event) =>
      event.type === 'notification.item.resolved' &&
      event.payload['targetEventId'] === targetEventId,
  );
}

// ---------------------------------------------------------------------------
// 时间流导航（28 号票裁决 6：可点的只有物化卡任务 id 与事件卡任务锚点）
// ---------------------------------------------------------------------------

/** 对话物化成任务的那一刻（tasks/events.ts CONVERSATION_EVENT_TYPES.taskMaterialized）。 */
export const TASK_MATERIALIZED_EVENT_TYPE = 'conversation.lifecycle.task_materialized';

/**
 * 事件 → 任务锚点 id。
 *
 * 判据以内核发出点为准（tasks/service.ts）：任务域事件的关联任务写在**顶层**
 * `taskId`（KernelEvent 的关联字段，events/types.ts §7"消息只存一份，按字段
 * 过滤投影"）；conversation.lifecycle.task_materialized / task_completed 两处
 * 还会在 payload.taskId 重复一份。顶层优先，payload 兜底——两处都拿不到
 * （或是异形 payload，如数字/空串）返回 null，卡片就不渲染可点形态。
 */
export function taskAnchorOf(event: KernelEvent): string | null {
  if (typeof event.taskId === 'string' && event.taskId !== '') return event.taskId;
  const payloadTaskId = event.payload['taskId'];
  return typeof payloadTaskId === 'string' && payloadTaskId !== '' ? payloadTaskId : null;
}

/**
 * 物化事件卡的跳转目标任务 id：只认 task_materialized 这一种类型；
 * 旧事件缺 id（顶层与 payload 都没有）返回 null——按票面，不渲染按钮。
 */
export function materializedTaskIdOf(event: KernelEvent): string | null {
  if (event.type !== TASK_MATERIALIZED_EVENT_TYPE) return null;
  return taskAnchorOf(event);
}

/**
 * 哪种房间的时间流上给事件卡挂任务锚点 chip：只有团队频道。
 * 任务房间跳自己没有意义；会话房间的关键时刻由物化卡专属按钮承担（SPEC §5）。
 */
export function showsTaskAnchors(target: RoomTarget): boolean {
  return target.kind === 'team';
}

/**
 * 会话 → 它的协作空间详情页的 ref：`/api/spaces/:ref` 接受
 * `conversation:cnv_…` 作为锚定对象引用（kernel/api/space-routes.ts），
 * 空间详情页原样透传给内核解析，GUI 不需要先查空间 id。
 */
export function conversationSpaceRef(conversationId: string): string {
  return `conversation:${conversationId}`;
}

// TaskMetaBar 的任务详情刷新判据与展示层错误还原是房间/检查器共用的规则，
// 分别上移到 store/task-refresh.ts（isTaskDetailRefreshEvent）与
// api/error-text.ts（apiErrorShape / errorText），这里不再持有副本。

// ===========================================================================
// 3C（28 号票三档）：工具调用聚合卡
//
// 内核 3C 起给 agent.tool.invoked / agent.tool.result 挂 taskId
// （src/kernel/agents/events.ts 的 toKernelEventInput），任务房间的时间流里
// 终于有工具事件了。但一个真回合能调几十次工具，逐条一卡会把业务事件淹掉，
// 所以**连续的**工具事件折成一张卡——遇到任何非工具事件就断开，时间顺序不打乱。
// ===========================================================================

export const TOOL_INVOKED_EVENT_TYPE = 'agent.tool.invoked';
export const TOOL_RESULT_EVENT_TYPE = 'agent.tool.result';

export function isToolEvent(event: KernelEvent): boolean {
  return event.type === TOOL_INVOKED_EVENT_TYPE || event.type === TOOL_RESULT_EVENT_TYPE;
}

/** 时间流的一项：一条普通事件，或一段连续工具事件。seq 取组首（渲染 key）。 */
export type TimelineItem =
  | { kind: 'event'; seq: number; event: KernelEvent }
  | { kind: 'tools'; seq: number; events: readonly KernelEvent[] };

/**
 * 事件序列 → 时间流项。
 *
 * **单条工具事件也成组**（不保留裸卡形态）：一次调用天然是 invoked + result 两条，
 * 只剩一条说明另一条落在补收窗口外——那正是最需要聚合卡的孤儿说明的时候。
 * 若单条走裸卡、两条才成卡，同一次调用在补收前后会长成两个样子。
 */
export function groupTimelineItems(events: readonly KernelEvent[]): TimelineItem[] {
  const items: TimelineItem[] = [];
  let run: KernelEvent[] | null = null;
  for (const event of events) {
    if (isToolEvent(event)) {
      if (run === null) run = [];
      run.push(event);
      continue;
    }
    if (run !== null) {
      items.push({ kind: 'tools', seq: run[0]!.seq, events: run });
      run = null;
    }
    items.push({ kind: 'event', seq: event.seq, event });
  }
  if (run !== null) items.push({ kind: 'tools', seq: run[0]!.seq, events: run });
  return items;
}

/** 一次调用的结局：只见 invoked = pending（结果还没到或落在窗口外）。 */
export type ToolCallState = 'pending' | 'ok' | 'error';

export interface ToolCallRow {
  /** 渲染 key = 建这一行的那条事件的 seq */
  seq: number;
  toolUseId: string | null;
  /**
   * 工具名，**原样不翻译**：claude 给真工具名（Read/Bash/Edit）、codex 给条目类型
   * （command_execution/mcp_tool_call…）、kimi 给 function name——三家语义不同，
   * 翻译等于伪造。null = 拿不到（孤儿 result，或 invoked 没带名字）。
   */
  name: string | null;
  /** 关键入参摘要（白名单键优先，都没有就整包 JSON 截断）；拿不到为 null */
  inputSummary: string | null;
  state: ToolCallState;
  /** 结果预览（内核已截到 2000，这里再截一次给卡片用） */
  preview: string | null;
  /** 只有 result 没有 invoked：调用记录不在本次补收窗口内 */
  orphan: boolean;
}

export interface ToolGroupSummary {
  rows: ToolCallRow[];
  /** 调用次数（= 行数），**不是**事件条数：一次调用两条事件 */
  count: number;
  /**
   * 失败次数。**某些厂商上恒为 0 是事实不是缺陷**：kimi 的 stdout 上没有成败位，
   * 适配器 normalize 里 isError 恒 false 且注释明说不许猜；codex 只认
   * status/exit_code。这里如实数 isError===true 的结果，一个也不推断。
   */
  failedCount: number;
  orphanCount: number;
  /** 组首/组尾事件的 ts（ISO 串，视图侧 formatTime 成区间） */
  fromTs: string;
  toTs: string;
}

/** codex 的 input 只有白名单键（adapters/codex/normalize.ts actionInput），一并覆盖。 */
const TOOL_INPUT_SUMMARY_KEYS: readonly string[] = [
  'command',
  'file_path',
  'path',
  'pattern',
  'query',
  'url',
  'notebook_path',
  'tool',
  'server',
  'prompt',
  'description',
  'arguments',
  'changes',
  'items',
];

export const TOOL_SUMMARY_LIMIT = 160;
export const TOOL_PREVIEW_LIMIT = 400;
/** 事件 token 名的长度上限：token 是要塞进消息正文的，长了正文就读不成句 */
export const REFERENCE_LABEL_LIMIT = 40;

/** 纯截断（保留换行等原样字符），超长补省略号。 */
export function truncateText(text: string, limit: number): string {
  return text.length <= limit ? text : `${text.slice(0, limit)}…`;
}

/** 压成单行再截断：摘要行/菜单项要的是一句话，不是一段输出。 */
export function condenseText(text: string, limit: number): string {
  return truncateText(text.replace(/\s+/g, ' ').trim(), limit);
}

/** 工具入参 → 一行摘要。认不出形状（非对象/空对象）返回 null，不编。 */
export function toolInputSummary(input: unknown): string | null {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) return null;
  const record = input as Record<string, unknown>;
  for (const key of TOOL_INPUT_SUMMARY_KEYS) {
    const value = record[key];
    if (value === undefined || value === null) continue;
    const text = typeof value === 'string' ? value : JSON.stringify(value);
    if (typeof text !== 'string' || text === '') continue;
    const condensed = condenseText(text, TOOL_SUMMARY_LIMIT);
    if (condensed !== '') return condensed;
  }
  if (Object.keys(record).length === 0) return null;
  return condenseText(JSON.stringify(record), TOOL_SUMMARY_LIMIT);
}

function payloadString(payload: Record<string, unknown>, key: string): string | null {
  const value = payload[key];
  return typeof value === 'string' && value !== '' ? value : null;
}

/**
 * 一组连续工具事件 → 聚合卡模型。
 *
 * 配对按 `toolUseId`：`agent.tool.result` 的 payload **没有 name**
 * （events.ts 的 tool_result 分支只有 toolUseId/isError/preview/parentToolUseId），
 * 工具名只能回查同组的 invoked。查不到就是孤儿——如实计数并标 orphan，
 * 名字留 null 让视图打「工具名未知」，**不按顺序猜**：同一回合里并发调用很常见，
 * 按位置配对会把 Bash 的失败按到 Read 头上。
 */
/**
 * 全流的 `toolUseId → 工具名` 索引。
 *
 * 一次调用的 invoked 与 result 之间常常插着别的事件——最典型的是 MCP 工具本身
 * 引发的状态迁移（`ack_task` 的 invoked → `task.status.changed` → result），
 * 那条业务事件会把这一对拆进相邻的两组。只在组内配对时，后一组里的 result
 * 就成了"孤儿"，工具名显示成未知——**而名字明明就在上一组里**（实机抓的）。
 *
 * 所以名字回查在整个时间流范围内做：组仍按连续段分（业务事件确实该把工具
 * 段断开），只是"这条结果属于哪个工具"不受分组边界限制。
 */
export function toolNameIndex(events: readonly KernelEvent[]): ReadonlyMap<string, string> {
  const index = new Map<string, string>();
  for (const event of events) {
    if (event.type !== TOOL_INVOKED_EVENT_TYPE) continue;
    const toolUseId = payloadString(event.payload, 'toolUseId');
    const name = payloadString(event.payload, 'name');
    if (toolUseId !== null && name !== null) index.set(toolUseId, name);
  }
  return index;
}

export function toolGroupSummary(
  events: readonly KernelEvent[],
  /** 全流名字索引（见 {@link toolNameIndex}）；不给时退回纯组内配对 */
  nameIndex?: ReadonlyMap<string, string>,
): ToolGroupSummary {
  const rows: ToolCallRow[] = [];
  const open = new Map<string, ToolCallRow>();
  for (const event of events) {
    const payload = event.payload;
    const toolUseId = payloadString(payload, 'toolUseId');
    if (event.type === TOOL_INVOKED_EVENT_TYPE) {
      const row: ToolCallRow = {
        seq: event.seq,
        toolUseId,
        name: payloadString(payload, 'name'),
        inputSummary: toolInputSummary(payload['input']),
        state: 'pending',
        preview: null,
        orphan: false,
      };
      rows.push(row);
      // 同一 toolUseId 重复 invoked（重放/补收重叠）时后者覆盖：结果只会配到最近那次
      if (toolUseId !== null) open.set(toolUseId, row);
      continue;
    }
    const state: ToolCallState = payload['isError'] === true ? 'error' : 'ok';
    const preview = payloadString(payload, 'preview');
    const matched = toolUseId === null ? undefined : open.get(toolUseId);
    if (matched !== undefined && toolUseId !== null) {
      matched.state = state;
      matched.preview = preview;
      open.delete(toolUseId);
      continue;
    }
    // 名字先查全流索引（invoked 多半在相邻的上一组里）；真查不到才认未知。
    // orphan 仍标 true——这一行确实只有结果没有发起，计数与提示照旧
    const knownName = toolUseId === null ? null : (nameIndex?.get(toolUseId) ?? null);
    rows.push({
      seq: event.seq,
      toolUseId,
      name: knownName,
      inputSummary: null,
      state,
      preview,
      orphan: true,
    });
  }
  let failedCount = 0;
  let orphanCount = 0;
  for (const row of rows) {
    if (row.state === 'error') failedCount += 1;
    if (row.orphan) orphanCount += 1;
  }
  return {
    rows,
    count: rows.length,
    failedCount,
    orphanCount,
    fromTs: events[0]?.ts ?? '',
    toTs: events[events.length - 1]?.ts ?? '',
  };
}

// ===========================================================================
// 3C（28 号票三档）：composer 引用菜单
//
// 插入的是**消息正文里的 token**，不是新的请求字段——composerRequest 的 body
// 是内核 strictObject，多一个键就 400。所以引用只改 text，不改请求形状。
// ===========================================================================

export type ReferenceKind = 'file' | 'change' | 'event' | 'member';

/**
 * 这个房间能引用哪几档。
 *
 * - 文件 / 变更：只有任务房间有数据源（`/api/tasks/:id/files` 与
 *   `/api/tasks/:id/worktrees` 都是任务级端点）。会话/频道房间没有对应端点，
 *   **不发无效请求**，这两档直接不出现；
 * - 事件：任何房间都有时间流，恒可用；
 * - 提及成员：候选来自 `GET /api/teams/:name` 的活实例（mentionOptionsOf），
 *   只有团队频道房间拿得到。任务/会话房间里没有这份名册，给一个恒空的档位
 *   等于给一个坏按钮。
 */
export function referenceKindsFor(target: RoomTarget): readonly ReferenceKind[] {
  switch (target.kind) {
    case 'task':
      return ['file', 'change', 'event'];
    case 'conversation':
      return ['event'];
    case 'team':
      return ['event', 'member'];
  }
}

/**
 * 档位 + 对象名 → 插入正文的 token 文本（结尾自带一个空格）。
 * @成员 用裸 `@名字 `（与内核 mention 的书写习惯一致，不加方括号）。
 * 空名字返回空串——调用侧据此不插入。
 */
export function referenceToken(kind: ReferenceKind, name: string): string {
  const trimmed = name.trim();
  if (trimmed === '') return '';
  switch (kind) {
    case 'file':
      return t('room.reference.tokenFile', { name: trimmed });
    case 'change':
      return t('room.reference.tokenChange', { name: trimmed });
    case 'event':
      return t('room.reference.tokenEvent', { name: trimmed });
    case 'member':
      return `@${trimmed} `;
  }
}

/** 追加 token 到草稿末尾：正文非空且不以空白结尾时补一个空格，避免粘成一个词。 */
export function appendReference(text: string, token: string): string {
  if (token === '') return text;
  if (text === '' || /\s$/.test(text)) return `${text}${token}`;
  return `${text} ${token}`;
}

/**
 * 事件 → 引用菜单里显示、也用作 token 名的那一行文本。
 *
 * 取的是**卡片上看得见的标题文本**（内核中文原文，不翻译）：payload 的
 * title/summary/text/detail/message 依次兜底，全没有就退到事件类型。
 * 与 cards.tsx 的兜底链同源（generic 卡就是这么找标题的）。
 */
export function eventReferenceLabel(event: KernelEvent): string {
  for (const key of ['title', 'summary', 'text', 'detail', 'message']) {
    const value = event.payload[key];
    if (typeof value === 'string') {
      const condensed = condenseText(value, REFERENCE_LABEL_LIMIT);
      if (condensed !== '') return condensed;
    }
  }
  return event.type;
}

export interface EventReferenceOption {
  seq: number;
  label: string;
}

/**
 * 时间流 → 可引用的事件候选（最新在前，最多 limit 条）。
 *
 * 工具事件排除在外：它们在时间流上已经折成聚合卡，单条既没有独立标题、
 * 数量又能把别的候选全挤出去。
 */
export function eventReferenceOptions(
  events: readonly KernelEvent[],
  limit = 20,
): EventReferenceOption[] {
  const options: EventReferenceOption[] = [];
  for (let i = events.length - 1; i >= 0 && options.length < limit; i--) {
    const event = events[i]!;
    if (isToolEvent(event)) continue;
    options.push({ seq: event.seq, label: eventReferenceLabel(event) });
  }
  return options;
}

// ---- 任务级只读端点（3A 落的那三条；检查器侧有同名孪生，见下方说明） --------
//
// 这三条路径在 inspector/inspector-logic.ts 里也有一份。房间不 import 检查器的
// 实现文件（跨功能模块的层级耦合），改用"两份 + 一条一致性单测"守住不分叉：
// test/unit/gui-room-tools.test.ts 里把两边的输出逐条 deepEqual。

export function taskFilesPath(taskId: string): string {
  return `/api/tasks/${encodeURIComponent(taskId)}/files`;
}

export function taskWorktreesPath(taskId: string): string {
  return `/api/tasks/${encodeURIComponent(taskId)}/worktrees`;
}

export function taskWorktreeDiffPath(taskId: string, repoName: string): string {
  return `/api/tasks/${encodeURIComponent(taskId)}/worktrees/${encodeURIComponent(repoName)}/diff`;
}

/** `GET /api/tasks/:id/files` 的一条（只声明引用菜单用得着的字段）。 */
export interface TaskFileEntryLike {
  name: string;
  kind: 'file' | 'dir';
  present: boolean;
  childNames: string[] | null;
}

/**
 * 任务目录八项 → 可引用的文件名。
 * 只收**已存在**的：引用一个还没产出的 plan.md，收到消息的 Agent 会去读一个空文件。
 * 目录条目本身不可引用，它的一层子文件按 `目录名/子名` 收（与 Files 区同款路径）。
 */
export function fileReferenceOptions(entries: readonly TaskFileEntryLike[]): string[] {
  const names: string[] = [];
  for (const entry of entries) {
    if (!entry.present) continue;
    if (entry.kind === 'file') {
      names.push(entry.name);
      continue;
    }
    for (const child of entry.childNames ?? []) names.push(`${entry.name}/${child}`);
  }
  return names;
}

/** 一个执行现场的变更清单投影（`/worktrees/:repo/diff` 的 files[].path）。 */
export interface RepoChangeList {
  repoName: string;
  paths: readonly string[];
}

/**
 * 变更清单 → 可引用的名字。多仓时前缀仓名（同名文件在两个仓里都改过是常态，
 * 不带仓名的 token 指不明白是哪一个）；单仓时保持裸路径，正文更短。
 */
export function changeReferenceOptions(repos: readonly RepoChangeList[]): string[] {
  const multiRepo = repos.length > 1;
  const names: string[] = [];
  for (const repo of repos) {
    for (const path of repo.paths) {
      names.push(multiRepo ? `${repo.repoName}/${path}` : path);
    }
  }
  return names;
}
