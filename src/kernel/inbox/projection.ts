import type { EventLog } from '../events/event-log.js';
import type { KernelEvent } from '../events/types.js';
import { ACTOR_HUMAN } from '../events/types.js';
import { CoagentError } from '../../shared/errors.js';

/**
 * Inbox 投影（SPEC §4：**Inbox 是投影，不是真相源**）。
 *
 * 收件箱不是一张表，而是"`notification.*` 这一族事件里尚未被处理的那些"。
 * 处理后**原始记录保留**，只是多一条 `notification.item.resolved` 指回它。
 *
 * 这么做的好处是新增待办类型零成本：任何票只要发一条 `notification.<域>.<动作>`
 * 事件，它就自动出现在收件箱里，不需要改这个文件、也不需要建表。
 * 代价是"已处理"要靠一次反向查询排除——单机单用户的数据量下完全够用。
 */

export const NOTIFICATION_TYPE_PREFIX = 'notification.';
/** 处理标记事件；payload.targetEventId 指向被处理的那条通知。 */
export const INBOX_RESOLVED_EVENT_TYPE = 'notification.item.resolved';

export type InboxSeverity = 'info' | 'warn' | 'error';

export interface InboxItem {
  /** 就是那条通知事件的 id（evt_…）。收件箱条目没有独立身份。 */
  id: string;
  seq: number;
  ts: string;
  type: string;
  severity: InboxSeverity;
  /** 一行标题 */
  title: string;
  /** 详情正文 */
  detail: string;
  /** 建议动作的中文提示 */
  hint: string | null;
  taskId: string | null;
  agentId: string | null;
  teamId: string | null;
  projectId: string | null;
  /** 原始 payload，供 GUI/CLI 展示更多细节 */
  payload: Record<string, unknown>;
}

const str = (value: unknown): string | null =>
  typeof value === 'string' && value !== '' ? value : null;

function toSeverity(value: unknown): InboxSeverity {
  return value === 'error' || value === 'warn' || value === 'info' ? value : 'info';
}

/**
 * 事件 → 收件箱条目。
 *
 * 标题优先取 payload.title，其次 payload.message，最后退回事件类型——
 * **绝不返回空标题**：一条看不出是什么的待办等于没有。
 */
export function toInboxItem(event: KernelEvent): InboxItem {
  const payload = event.payload;
  return {
    id: event.id,
    seq: event.seq,
    ts: event.ts,
    type: event.type,
    severity: toSeverity(payload.severity),
    title: str(payload.title) ?? str(payload.message) ?? event.type,
    detail: str(payload.detail) ?? str(payload.message) ?? '',
    hint: str(payload.hint),
    taskId: event.taskId,
    agentId: event.agentId,
    teamId: event.teamId,
    projectId: event.projectId,
    payload,
  };
}

export interface ListInboxOptions {
  /** true 则连已处理的一并返回（`coagent inbox list --all`） */
  includeResolved?: boolean;
  limit?: number;
}

export class InboxProjection {
  constructor(private readonly eventLog: EventLog) {}

  /** 已被处理的通知 id 集合。 */
  private async resolvedIds(): Promise<Set<string>> {
    const marks = await this.eventLog.query({
      types: [INBOX_RESOLVED_EVENT_TYPE],
      limit: 1000,
      order: 'desc',
    });
    return new Set(
      marks
        .map((m) => (typeof m.payload.targetEventId === 'string' ? m.payload.targetEventId : null))
        .filter((id): id is string => id !== null),
    );
  }

  async list(options: ListInboxOptions = {}): Promise<InboxItem[]> {
    const events = await this.eventLog.query({
      typePrefix: NOTIFICATION_TYPE_PREFIX,
      limit: options.limit ?? 200,
      order: 'desc',
    });
    const resolved = options.includeResolved === true ? new Set<string>() : await this.resolvedIds();
    return events
      // 处理标记本身也以 notification. 开头（它是这一族的一员），但它不是待办
      .filter((e) => e.type !== INBOX_RESOLVED_EVENT_TYPE && !resolved.has(e.id))
      .map(toInboxItem);
  }

  /** 按条目 id 取；不是通知事件也报 not_found，避免把任意事件当收件箱条目展示。 */
  async get(id: string): Promise<InboxItem> {
    const event = await this.eventLog.getById(id);
    if (
      event === null ||
      !event.type.startsWith(NOTIFICATION_TYPE_PREFIX) ||
      event.type === INBOX_RESOLVED_EVENT_TYPE
    ) {
      throw new CoagentError('not_found', `找不到收件箱条目 "${id}"`, { details: { id } });
    }
    return toInboxItem(event);
  }

  /** 某个任务上尚未处理的待办。任务被验收/打回时要一并处理掉它们。 */
  async pendingForTask(taskId: string): Promise<InboxItem[]> {
    const events = await this.eventLog.query({
      typePrefix: NOTIFICATION_TYPE_PREFIX,
      taskId,
      limit: 200,
      order: 'desc',
    });
    const resolved = await this.resolvedIds();
    return events
      .filter((e) => e.type !== INBOX_RESOLVED_EVENT_TYPE && !resolved.has(e.id))
      .map(toInboxItem);
  }

  /**
   * 标记处理完毕。**原始通知事件原样保留**（SPEC §4），只追加一条指回它的标记。
   *
   * 幂等：同一条目重复 resolve 只留一条标记（靠 idempotency_key 唯一索引）。
   */
  async resolve(input: {
    item: InboxItem;
    action: string;
    actor?: string;
    note?: string | null;
  }): Promise<void> {
    await this.eventLog.append({
      type: INBOX_RESOLVED_EVENT_TYPE,
      actor: input.actor ?? ACTOR_HUMAN,
      taskId: input.item.taskId,
      agentId: input.item.agentId,
      teamId: input.item.teamId,
      projectId: input.item.projectId,
      idempotencyKey: `inbox-resolve:${input.item.id}`,
      payload: {
        targetEventId: input.item.id,
        targetType: input.item.type,
        action: input.action,
        note: input.note ?? null,
      },
    });
  }
}
