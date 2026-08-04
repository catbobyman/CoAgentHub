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
