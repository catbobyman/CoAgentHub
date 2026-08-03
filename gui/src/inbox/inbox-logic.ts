import type { KernelEvent } from '../../../src/kernel/events/types.js';
import {
  INBOX_RESOLVED_EVENT_TYPE,
  NOTIFICATION_TYPE_PREFIX,
  type InboxItem,
  type InboxSeverity,
} from '../../../src/kernel/inbox/projection.js';
import { OBSERVER_NOTIFICATION_PREFIX } from '../../../src/kernel/observers/events.js';
import type { ApiRequestPlan } from '../room/room-logic.js';
import type { SelectedObject } from '../shell/routing.js';
import type { MessageKey } from '../i18n/index.js';

/**
 * Inbox 分屏（18 号票）的纯逻辑层：订阅装配、列表路径、resolved 归并、
 * 键盘导航状态机、动作可用性判定、跳转锚点。全部 `(输入) -> 输出` 纯函数，
 * node:test 直测穷举（test/unit/gui-inbox-*.test.ts），组件只画不判。
 *
 * 真相源纪律（16-api-surface.md §1.2 / §2.2）：
 * - 列表**永远**来自 `GET /api/inbox`（与 CLI inbox 同源同状态，不自造投影）；
 *   WS 订阅只是刷新铃——`notification.*` 事件到达即重拉列表。
 * - `count` 用响应字段（投影总数），不许自己数 items。
 * - "已处理"没有正向字段：默认列表会把 resolved 条目排除掉，本层的归并规则
 *   把"上一轮还在、这一轮不在了"的条目标成 resolved **保留在视图里**
 *   （处理后条目不消失，原始记录可溯）；归档视图（includeResolved）则用
 *   "在全量却不在待处理"反推 resolved。
 */

// ---------------------------------------------------------------------------
// 订阅装配（WS 只当刷新铃，列表真相在 REST）
// ---------------------------------------------------------------------------

/** Inbox 视图的订阅 id（hub.open 撞 id 会抛，自命名空间）。 */
export const INBOX_SUBSCRIPTION_ID = 'inbox:list';

/**
 * since:null 只要新事件：历史通过 REST 列表一次拿全，WS 不承担回放职责。
 * 不带 filter：WS 过滤器只认精确 types 列表，而 notification.* 是开放前缀
 * （observer 族已经在七类之外），用已知类型清单过滤会静默漏掉新类型。
 */
export function inboxOpenInput(): { id: string; since: null } {
  return { id: INBOX_SUBSCRIPTION_ID, since: null };
}

/** 只有 notification.* 事件（含 item.resolved 处理标记）需要触发列表重拉。 */
export function isInboxRefreshEvent(type: string): boolean {
  return type.startsWith(NOTIFICATION_TYPE_PREFIX);
}

/** 订阅事件流 → 刷新版本号：每来一条 notification.* 加一，组件以它为重拉依据。 */
export function inboxRefreshVersion(events: readonly KernelEvent[]): number {
  let version = 0;
  for (const event of events) {
    if (isInboxRefreshEvent(event.type)) version += 1;
  }
  return version;
}

// ---------------------------------------------------------------------------
// REST 路径
// ---------------------------------------------------------------------------

/** 归档语义 = includeResolved（查询参数是字符串 'true'，schemas.ts:441）。 */
export function inboxListPath(includeResolved: boolean): string {
  return includeResolved ? '/api/inbox?includeResolved=true' : '/api/inbox';
}

/** 条目详情（带 task/result 代读）。id 可能是 evt_… 或 task:<id>，路径段必须编码。 */
export function inboxItemPath(id: string): string {
  return `/api/inbox/${encodeURIComponent(id)}`;
}

// ---------------------------------------------------------------------------
// resolved 归并（处理后条目不消失，标 resolved 保留可溯）
// ---------------------------------------------------------------------------

export interface InboxRow {
  readonly item: InboxItem;
  readonly resolved: boolean;
}

/** 统一排序：seq 严格递增（事件日志真相序），最新在前。 */
export function sortRows(rows: readonly InboxRow[]): InboxRow[] {
  return [...rows].sort((a, b) => b.item.seq - a.item.seq);
}

/**
 * 待处理模式的归并：新一轮 `GET /api/inbox`（默认排除 resolved）与上一轮
 * 视图合并——
 * - 上一轮在、这一轮也在 → 仍待处理（取新条目对象）；
 * - 上一轮在、这一轮不在 → **刚被处理**：标 resolved 保留（不消失，可溯）；
 *   一旦标了 resolved 就不再翻回来（同一条目不会复活成待办）；
 * - 这一轮新出现 → 追加为待处理。
 */
export function mergePendingRows(
  previous: readonly InboxRow[],
  pending: readonly InboxItem[],
): InboxRow[] {
  const pendingById = new Map(pending.map((item) => [item.id, item]));
  const seen = new Set<string>();
  const rows: InboxRow[] = [];
  for (const row of previous) {
    if (seen.has(row.item.id)) continue;
    seen.add(row.item.id);
    if (row.resolved) {
      // 已标 resolved 的绝不翻回待办（内核不会撤销处理标记；若见到"复活"
      // 只可能是取数竞态，按已处理保留才不会引导人重复处理）
      rows.push(row);
      continue;
    }
    const fresh = pendingById.get(row.item.id);
    rows.push(fresh !== undefined ? { item: fresh, resolved: false } : { item: row.item, resolved: true });
  }
  for (const item of pending) {
    if (!seen.has(item.id)) rows.push({ item, resolved: false });
  }
  return sortRows(rows);
}

/**
 * 归档模式：全量列表（includeResolved=true）没有 resolved 标记字段，
 * 用"不在待处理列表里"反推——两份都来自同一个 REST 投影，判据同源。
 */
export function archiveRows(
  all: readonly InboxItem[],
  pending: readonly InboxItem[],
): InboxRow[] {
  const pendingIds = new Set(pending.map((item) => item.id));
  return sortRows(all.map((item) => ({ item, resolved: !pendingIds.has(item.id) })));
}

// ---------------------------------------------------------------------------
// 键盘导航状态机（键盘友好逐条处理的核心）
// ---------------------------------------------------------------------------

/** 移动类意图。 */
export type MoveIntent = 'up' | 'down' | 'home' | 'end';

/** 动作类意图（转发给动作条；可用性由 actionSpecOf 判定，不可用即忽略）。 */
export type ActionIntent = 'approve' | 'reject' | 'dismiss';

export type KeyIntent = MoveIntent | ActionIntent;

/**
 * 按键 → 意图。↑/↓ 与 j/k 换条，Home/End 跳两端，A/R/D 触发动作
 * （Esc 收表单由表单自己处理）。认不出的键返回 null，交还浏览器默认行为。
 */
export function keyIntent(key: string): KeyIntent | null {
  switch (key) {
    case 'ArrowUp':
    case 'k':
    case 'K':
      return 'up';
    case 'ArrowDown':
    case 'j':
    case 'J':
      return 'down';
    case 'Home':
      return 'home';
    case 'End':
      return 'end';
    case 'a':
    case 'A':
      return 'approve';
    case 'r':
    case 'R':
      return 'reject';
    case 'd':
    case 'D':
      return 'dismiss';
    default:
      return null;
  }
}

/**
 * 选中移动：空列表恒 null；未选中时 down/home 落到首条、up/end 落到末条；
 * 两端截停不回绕（批处理场景里回绕会让"按住 ↓ 清到底"冲回顶部）。
 */
export function moveSelection(
  ids: readonly string[],
  selectedId: string | null,
  intent: MoveIntent,
): string | null {
  if (ids.length === 0) return null;
  const index = selectedId === null ? -1 : ids.indexOf(selectedId);
  switch (intent) {
    case 'home':
      return ids[0]!;
    case 'end':
      return ids[ids.length - 1]!;
    case 'down':
      return index < 0 ? ids[0]! : ids[Math.min(index + 1, ids.length - 1)]!;
    case 'up':
      return index < 0 ? ids[ids.length - 1]! : ids[Math.max(index - 1, 0)]!;
  }
}

/**
 * 列表变动后的选中保持：还在就保持（条目处理后标 resolved 仍在列表里，
 * 选中不跳），不在了（或从未选中）落到首条，空列表清空。
 */
export function retainSelection(ids: readonly string[], selectedId: string | null): string | null {
  if (ids.length === 0) return null;
  if (selectedId !== null && ids.includes(selectedId)) return selectedId;
  return ids[0]!;
}

// ---------------------------------------------------------------------------
// 动作可用性判定（判据只在这一处；请求映射复用 room-logic.inboxDecisionRequest）
// ---------------------------------------------------------------------------

/** 逐操作审批请求的事件类型（与 room-logic.cardVariant 的判别串一致）。 */
export const APPROVAL_REQUESTED_TYPE = 'notification.approval.requested';

/** 阻塞告警：reject 在内核侧的语义是"解除阻塞重新派单"（service.rejectInboxItem）。 */
export const TASK_BLOCKED_TYPE = 'notification.task.blocked';

export type InboxActionFlavor =
  /** 任务验收双投影（approve 推 submitted→completed，reject 打回/解除阻塞） */
  | 'review'
  /** 逐操作审批（响应 kind='approval'，含 stale 语义） */
  | 'approval'
  /** 观察者提醒：只能显式划掉（dismiss 只对 notification.observer.* 开放） */
  | 'observer'
  /** 没有收件箱内动作（如 quota.*）：按条目 hint 处理 */
  | 'none';

export interface InboxActionSpec {
  flavor: InboxActionFlavor;
  canApprove: boolean;
  canReject: boolean;
  canDismiss: boolean;
}

/**
 * 条目 → 可用动作。判序有讲究：
 * 1. observer 族先判（它们也带 taskId，但内核只许 dismiss——approve/reject
 *    会顺手推动任务状态机，这正是 09 号票明令禁止的）；
 * 2. 审批请求（**刻意不挂顶层 taskId**，§2.6）；
 * 3. 其余任务挂靠条目走验收双投影（approve/reject 的合法性由内核状态机
 *    最终裁决，GUI 不抄迁移表——非法迁移的错误体如实展示）；
 * 4. 都不是（quota 冻结/解冻等）→ 无收件箱内动作。
 */
export function actionSpecOf(item: Pick<InboxItem, 'type' | 'taskId'>): InboxActionSpec {
  if (item.type.startsWith(OBSERVER_NOTIFICATION_PREFIX)) {
    return { flavor: 'observer', canApprove: false, canReject: false, canDismiss: true };
  }
  if (item.type === APPROVAL_REQUESTED_TYPE) {
    return { flavor: 'approval', canApprove: true, canReject: true, canDismiss: false };
  }
  if (item.taskId !== null) {
    return { flavor: 'review', canApprove: true, canReject: true, canDismiss: false };
  }
  return { flavor: 'none', canApprove: false, canReject: false, canDismiss: false };
}

/**
 * 划掉观察者提醒 → `POST /api/inbox/:id/dismiss`。
 *
 * 这不是 inboxDecisionRequest 的复制品：approve/reject 的映射**只有**
 * room-logic 那一份（本目录直接 import 消费）；dismiss 是 room 面上不存在的
 * 第三原语（09 号票），映射在此新立。空白 note 不上行（strictObject）。
 */
export function inboxDismissRequest(itemRef: string, note?: string): ApiRequestPlan {
  const trimmed = note?.trim();
  return {
    path: `/api/inbox/${encodeURIComponent(itemRef)}/dismiss`,
    body: trimmed !== undefined && trimmed !== '' ? { note: trimmed } : {},
  };
}

// ---------------------------------------------------------------------------
// 展示辅助（severity 色调 / 类型标签 / 跳转锚点）
// ---------------------------------------------------------------------------

/** 语义色调名（颜色绑定在 css module 视图层，同 store/task-status 的约定）。 */
export type InboxTone = 'neutral' | 'warn' | 'danger';

export function severityTone(severity: InboxSeverity): InboxTone {
  switch (severity) {
    case 'info':
      return 'neutral';
    case 'warn':
      return 'warn';
    case 'error':
      return 'danger';
  }
}

export function severityMessageKey(severity: InboxSeverity): MessageKey {
  return `inbox.severity.${severity}`;
}

/** 七类已知通知的类型徽章文案键；observer 族统配；认不出返回 null（原样直显类型）。 */
const TYPE_MESSAGE_KEY: Record<string, MessageKey> = {
  'notification.task.review_required': 'inbox.type.review_required',
  'notification.task.blocked': 'inbox.type.task_blocked',
  'notification.task.review_undeliverable': 'inbox.type.review_undeliverable',
  'notification.task.message_escalated': 'inbox.type.message_escalated',
  'notification.agent.failed': 'inbox.type.agent_failed',
  'notification.agent.human_requested': 'inbox.type.human_requested',
  'notification.quota.frozen': 'inbox.type.quota_frozen',
  'notification.quota.unfrozen': 'inbox.type.quota_unfrozen',
  [APPROVAL_REQUESTED_TYPE]: 'inbox.type.approval_requested',
};

export function typeMessageKey(type: string): MessageKey | null {
  if (type.startsWith(OBSERVER_NOTIFICATION_PREFIX)) return 'inbox.type.observer';
  return TYPE_MESSAGE_KEY[type] ?? null;
}

/**
 * 详情区"跳到对象"的锚点（onSelect 的入参），按任务→会话→项目→Agent→团队
 * 定序。条目挂了哪些关联字段就给哪些锚，一个不多一个不少。
 */
export function anchorsOf(
  item: Pick<InboxItem, 'taskId' | 'conversationId' | 'projectId' | 'agentId' | 'teamId'>,
): SelectedObject[] {
  const anchors: SelectedObject[] = [];
  if (item.taskId !== null) anchors.push({ kind: 'task', id: item.taskId });
  if (item.conversationId !== null) anchors.push({ kind: 'conversation', id: item.conversationId });
  if (item.projectId !== null) anchors.push({ kind: 'project', id: item.projectId });
  if (item.agentId !== null) anchors.push({ kind: 'agent', id: item.agentId });
  if (item.teamId !== null) anchors.push({ kind: 'team', name: item.teamId });
  return anchors;
}

export { INBOX_RESOLVED_EVENT_TYPE, NOTIFICATION_TYPE_PREFIX, OBSERVER_NOTIFICATION_PREFIX };
export type { InboxItem, InboxSeverity };
