import type { Queryable } from '../db/queryable.js';
import { newId } from '../../shared/ids.js';
import { CoagentError } from '../../shared/errors.js';
import {
  EVENT_QUERY_DEFAULT_LIMIT,
  EVENT_QUERY_MAX_LIMIT,
  type AppendEventInput,
  type EventQuery,
  type KernelEvent,
} from './types.js';

interface EventRow {
  seq: string | number | bigint;
  id: string;
  ts: Date | string;
  type: string;
  actor: string;
  team_id: string | null;
  project_id: string | null;
  task_id: string | null;
  conversation_id: string | null;
  agent_id: string | null;
  payload: Record<string, unknown> | string;
  idempotency_key: string | null;
}

const SELECT_COLUMNS = `seq, id, ts, type, actor, team_id, project_id, task_id,
       conversation_id, agent_id, payload, idempotency_key`;

function toEvent(row: EventRow): KernelEvent {
  return {
    // BIGSERIAL 在 pg 驱动里回来是字符串，在 PGlite 里是 number —— 两边都收敛为 number。
    // 单机单用户平台不可能逼近 2^53 条事件，精度安全。
    seq: Number(row.seq),
    id: row.id,
    ts: row.ts instanceof Date ? row.ts.toISOString() : new Date(row.ts).toISOString(),
    type: row.type,
    actor: row.actor,
    teamId: row.team_id,
    projectId: row.project_id,
    taskId: row.task_id,
    conversationId: row.conversation_id,
    agentId: row.agent_id,
    payload: typeof row.payload === 'string' ? JSON.parse(row.payload) : (row.payload ?? {}),
    idempotencyKey: row.idempotency_key,
  };
}

/** 转义 LIKE 前缀里的元字符（`%` `_` `\`），让它只按字面匹配。 */
export function escapeLikePrefix(prefix: string): string {
  return prefix.replace(/[\\%_]/g, (ch) => `\\${ch}`);
}

export type EventListener = (event: KernelEvent) => void;

/**
 * 中心持久事件日志（SPEC §7 单点真相）。
 *
 * 真相在 PostgreSQL：内核重启后 new 一个新实例即可读回全部历史，进程内不缓存事件。
 * subscribe 只是"刚写入的事件"的进程内扇出，供 WS 实时推送用；订阅者要拿历史必须
 * 走 query + since 游标（这也正是 WS 断线补收的做法）。
 */
export class EventLog {
  private readonly listeners = new Set<EventListener>();

  constructor(
    private readonly db: Queryable,
    private readonly onListenerError: (error: unknown) => void = () => undefined,
  ) {}

  /**
   * 追加事件。带 idempotencyKey 时同键重复调用返回原事件且不重复广播。
   */
  async append(input: AppendEventInput): Promise<KernelEvent> {
    return (await this.appendDetailed(input)).event;
  }

  /**
   * 同 append，但额外告知本次是新建还是幂等命中。
   *
   * REST 层据此区分 201 / 200；MCP 工具层（03 票起）据此决定要不要重复触发副作用
   * （建目录、唤醒 Agent）——幂等命中时这些副作用必须跳过。
   */
  async appendDetailed(input: AppendEventInput): Promise<{ event: KernelEvent; created: boolean }> {
    const id = input.id ?? newId('event');
    const params = [
      id,
      input.ts === undefined ? null : input.ts instanceof Date ? input.ts.toISOString() : input.ts,
      input.type,
      input.actor ?? 'kernel',
      input.teamId ?? null,
      input.projectId ?? null,
      input.taskId ?? null,
      input.conversationId ?? null,
      input.agentId ?? null,
      JSON.stringify(input.payload ?? {}),
      input.idempotencyKey ?? null,
    ];

    const { rows } = await this.db.query<EventRow>(
      `INSERT INTO events
         (id, ts, type, actor, team_id, project_id, task_id, conversation_id, agent_id,
          payload, idempotency_key)
       VALUES ($1, COALESCE($2::timestamptz, now()), $3, $4, $5, $6, $7, $8, $9, $10::jsonb, $11)
       ON CONFLICT (idempotency_key) WHERE idempotency_key IS NOT NULL DO NOTHING
       RETURNING ${SELECT_COLUMNS}`,
      params,
    );

    if (rows.length === 0) {
      // 幂等命中：取回既有事件，不广播（否则订阅者会看到重复消息）
      const existing = await this.findByIdempotencyKey(input.idempotencyKey!);
      if (existing) return { event: existing, created: false };
      throw new CoagentError('internal', `幂等冲突但找不到既有事件：${input.idempotencyKey}`);
    }

    const event = toEvent(rows[0]!);
    this.emit(event);
    return { event, created: true };
  }

  /** 按投影条件查询事件。这是所有视图（团队频道、项目活动、任务线程）的唯一读取入口。 */
  async query(filter: EventQuery = {}): Promise<KernelEvent[]> {
    const where: string[] = [];
    const params: unknown[] = [];
    const bind = (value: unknown): string => {
      params.push(value);
      return `$${params.length}`;
    };

    if (filter.since !== undefined) where.push(`seq > ${bind(filter.since)}`);
    if (filter.until !== undefined) where.push(`seq < ${bind(filter.until)}`);
    if (filter.teamId !== undefined) where.push(`team_id = ${bind(filter.teamId)}`);
    if (filter.projectId !== undefined) where.push(`project_id = ${bind(filter.projectId)}`);
    if (filter.taskId !== undefined) where.push(`task_id = ${bind(filter.taskId)}`);
    if (filter.conversationId !== undefined)
      where.push(`conversation_id = ${bind(filter.conversationId)}`);
    if (filter.agentId !== undefined) where.push(`agent_id = ${bind(filter.agentId)}`);
    if (filter.types !== undefined && filter.types.length > 0)
      where.push(`type = ANY(${bind(filter.types)})`);
    // LIKE 的元字符必须转义，否则 `notification._` 会当成通配而多捞一批事件
    if (filter.typePrefix !== undefined && filter.typePrefix !== '')
      where.push(`type LIKE ${bind(`${escapeLikePrefix(filter.typePrefix)}%`)} ESCAPE '\\'`);

    const limit = Math.min(
      Math.max(1, filter.limit ?? EVENT_QUERY_DEFAULT_LIMIT),
      EVENT_QUERY_MAX_LIMIT,
    );
    const order = filter.order === 'desc' ? 'DESC' : 'ASC';

    const { rows } = await this.db.query<EventRow>(
      `SELECT ${SELECT_COLUMNS} FROM events
       ${where.length > 0 ? `WHERE ${where.join(' AND ')}` : ''}
       ORDER BY seq ${order}
       LIMIT ${bind(limit)}`,
      params,
    );
    return rows.map(toEvent);
  }

  async getById(id: string): Promise<KernelEvent | null> {
    const { rows } = await this.db.query<EventRow>(
      `SELECT ${SELECT_COLUMNS} FROM events WHERE id = $1`,
      [id],
    );
    return rows.length > 0 ? toEvent(rows[0]!) : null;
  }

  /**
   * 按幂等键取回事件。
   *
   * 公开出来是给 MCP 工具面用的（SPEC §10：全员幂等）——工具把上一次的返回值
   * 存在事件 payload 里，重复调用直接原样回放，副作用一次都不会重做。
   */
  async findByIdempotencyKey(key: string): Promise<KernelEvent | null> {
    const { rows } = await this.db.query<EventRow>(
      `SELECT ${SELECT_COLUMNS} FROM events WHERE idempotency_key = $1`,
      [key],
    );
    return rows.length > 0 ? toEvent(rows[0]!) : null;
  }

  /** 当前最大 seq，空库为 0。WS 客户端用它作为"只要新事件"的起点。 */
  async latestSeq(): Promise<number> {
    const { rows } = await this.db.query<{ seq: string | number | null }>(
      'SELECT MAX(seq) AS seq FROM events',
    );
    const value = rows[0]?.seq;
    return value === null || value === undefined ? 0 : Number(value);
  }

  /** 订阅新写入的事件。返回退订函数。 */
  subscribe(listener: EventListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emit(event: KernelEvent): void {
    for (const listener of this.listeners) {
      // 一个订阅者炸了不能拖垮写入路径或其他订阅者
      try {
        listener(event);
      } catch (error) {
        this.onListenerError(error);
      }
    }
  }
}
