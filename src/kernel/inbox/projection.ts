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
  conversationId: string | null;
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
    conversationId: event.conversationId,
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

  /**
   * 已被处理的通知 id 集合。
   *
   * **必须分页取全，不能只取最近一批。** 早先这里是 `limit: 1000, order: 'desc'`：
   * 一旦历史上的处理标记超过 1000 条，更早处理掉的那些通知就不在集合里，于是
   * 在收件箱里**复活成待办**——人已经处理过的条目重新冒出来，而且再点一次
   * "处理"只是又追加一条标记，下次照样复活。这类失效没有任何报错，只表现为
   * 收件箱越用越脏。
   *
   * 分页游标用 seq（事件日志的严格递增序），比按 id 更贴合它自己的语义。
   */
  private async resolvedIds(): Promise<Set<string>> {
    const ids = new Set<string>();
    const PAGE = 1000;
    let since = 0;
    for (;;) {
      const marks = await this.eventLog.query({
        types: [INBOX_RESOLVED_EVENT_TYPE],
        limit: PAGE,
        order: 'asc',
        since,
      });
      for (const mark of marks) {
        const target = mark.payload.targetEventId;
        if (typeof target === 'string') ids.add(target);
      }
      if (marks.length < PAGE) break;
      since = marks[marks.length - 1]!.seq;
    }
    return ids;
  }

  async list(options: ListInboxOptions = {}): Promise<InboxItem[]> {
    // REST 入口没有 cursor，因此默认列表不能是“最近 200 条原始事件”的不可继续窗口：
    // 更老的待办会从人的唯一入口永久消失，而且其中夹着 resolved 标记时还会少于 200。
    // 按事件日志的严格递增 seq 取全，最后再统一反转为最新优先。
    const events: KernelEvent[] = [];
    const PAGE = 1000;
    let since = 0;
    for (;;) {
      const page = await this.eventLog.query({
        typePrefix: NOTIFICATION_TYPE_PREFIX,
        limit: PAGE,
        order: 'asc',
        since,
      });
      events.push(...page);
      if (page.length < PAGE) break;
      since = page[page.length - 1]!.seq;
    }
    const resolved = options.includeResolved === true ? new Set<string>() : await this.resolvedIds();
    const items = events
      // 处理标记本身也以 notification. 开头（它是这一族的一员），但它不是待办
      .filter((e) => e.type !== INBOX_RESOLVED_EVENT_TYPE && !resolved.has(e.id))
      .map(toInboxItem)
      .reverse();
    return options.limit === undefined ? items : items.slice(0, options.limit);
  }

  /**
   * 待处理条目**总数**（`coagent status` 的工作台摘要用）。
   *
   * 不能用 `list({ limit: N }).length` 代替：那个 limit 是展示用的窗口，
   * 拿它当计数会让条目多于 N 时数字停在 N 不动——而摘要的全部意义就是
   * 告诉人"还剩多少没处理"。这里分页走完，数的是真数。
   */
  async count(): Promise<number> {
    const resolved = await this.resolvedIds();
    const PAGE = 1000;
    let since = 0;
    let total = 0;
    for (;;) {
      const events = await this.eventLog.query({
        typePrefix: NOTIFICATION_TYPE_PREFIX,
        limit: PAGE,
        order: 'asc',
        since,
      });
      for (const event of events) {
        if (event.type === INBOX_RESOLVED_EVENT_TYPE) continue;
        if (!resolved.has(event.id)) total += 1;
      }
      if (events.length < PAGE) break;
      since = events[events.length - 1]!.seq;
    }
    return total;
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
    const events: KernelEvent[] = [];
    const PAGE = 200;
    let since = 0;
    for (;;) {
      const page = await this.eventLog.query({
        typePrefix: NOTIFICATION_TYPE_PREFIX,
        taskId,
        limit: PAGE,
        order: 'asc',
        since,
      });
      events.push(...page);
      if (page.length < PAGE) break;
      since = page[page.length - 1]!.seq;
    }
    const resolved = await this.resolvedIds();
    return events
      .filter((e) => e.type !== INBOX_RESOLVED_EVENT_TYPE && !resolved.has(e.id))
      .map(toInboxItem)
      .reverse();
  }

  /**
   * 某个通知类型下尚未处理的待办（最新优先）。
   *
   * 给"发通知的那一方后来自己把它了结了"用：厂商池解冻时要回头把自己那条
   * `notification.quota.frozen` 标成已处理，否则冻结告警在收件箱里永久留存，
   * 人清不掉——正是 projects/events.ts 顶部点破的"发了没人能 resolve"那种坑。
   *
   * 走 eventLog 的 types 过滤 + 与 {@link list} 同一份 {@link resolvedIds}：
   * "什么算已处理"只有一处判据，调用方不该自己再扫一遍库。
   */
  async pendingOfType(type: string): Promise<InboxItem[]> {
    if (type === INBOX_RESOLVED_EVENT_TYPE) return [];
    const events: KernelEvent[] = [];
    const PAGE = 200;
    let since = 0;
    for (;;) {
      const page = await this.eventLog.query({ types: [type], limit: PAGE, order: 'asc', since });
      events.push(...page);
      if (page.length < PAGE) break;
      since = page[page.length - 1]!.seq;
    }
    const resolved = await this.resolvedIds();
    return events
      .filter((e) => !resolved.has(e.id))
      .map(toInboxItem)
      .reverse();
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
