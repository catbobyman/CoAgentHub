import type { Queryable } from '../db/queryable.js';
import { CoagentError } from '../../shared/errors.js';

/**
 * conversations / conversation_links 的读写（SPEC §4）。
 *
 * Conversation 是**一等线程对象**：可独立存在、可物化为 Task、可升格为 Project。
 * 与别的对象的关系走 conversation_links 关联表，**不用 nullable 外键**——
 * 一段澄清对话完全可能同时牵出两个任务再挂到一个项目上，nullable 外键表达不了。
 *
 * 列名下划线 ↔ 字段名小驼峰的转换只在本文件做一次，与 event-log.ts / agents/store.ts 同款纪律。
 */

/** SPEC §4：target_type: project|task|team|agent。 */
export const CONVERSATION_TARGET_TYPES = ['project', 'task', 'team', 'agent'] as const;
export type ConversationTargetType = (typeof CONVERSATION_TARGET_TYPES)[number];

export interface ConversationRecord {
  id: string;
  title: string;
  /** open / closed */
  status: string;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
}

export interface ConversationLink {
  targetType: ConversationTargetType;
  targetId: string;
}

interface ConversationRow {
  id: string;
  title: string;
  status: string;
  created_by: string;
  created_at: Date | string;
  updated_at: Date | string;
}

const COLUMNS = 'id, title, status, created_by, created_at, updated_at';

const toIso = (value: Date | string): string =>
  value instanceof Date ? value.toISOString() : new Date(value).toISOString();

function toRecord(row: ConversationRow): ConversationRecord {
  return {
    id: row.id,
    title: row.title,
    status: row.status,
    createdBy: row.created_by,
    createdAt: toIso(row.created_at),
    updatedAt: toIso(row.updated_at),
  };
}

export class ConversationStore {
  constructor(private readonly db: Queryable) {}

  async create(input: { id: string; title: string; createdBy: string }): Promise<ConversationRecord> {
    const { rows } = await this.db.query<ConversationRow>(
      `INSERT INTO conversations (id, title, created_by) VALUES ($1,$2,$3) RETURNING ${COLUMNS}`,
      [input.id, input.title, input.createdBy],
    );
    return toRecord(rows[0]!);
  }

  async findById(id: string): Promise<ConversationRecord | null> {
    const { rows } = await this.db.query<ConversationRow>(
      `SELECT ${COLUMNS} FROM conversations WHERE id = $1`,
      [id],
    );
    return rows.length > 0 ? toRecord(rows[0]!) : null;
  }

  async require(id: string): Promise<ConversationRecord> {
    const found = await this.findById(id);
    if (found === null) {
      throw new CoagentError('not_found', `找不到会话 "${id}"`, { details: { conversationId: id } });
    }
    return found;
  }

  async list(limit = 200): Promise<ConversationRecord[]> {
    const { rows } = await this.db.query<ConversationRow>(
      `SELECT ${COLUMNS} FROM conversations ORDER BY id DESC LIMIT $1`,
      [Math.min(Math.max(1, limit), 1000)],
    );
    return rows.map(toRecord);
  }

  /** 幂等：同一 (会话, 类型, 目标) 重复关联不报错。 */
  async link(
    conversationId: string,
    targetType: ConversationTargetType,
    targetId: string,
  ): Promise<void> {
    await this.db.query(
      `INSERT INTO conversation_links (conversation_id, target_type, target_id)
       VALUES ($1,$2,$3) ON CONFLICT DO NOTHING`,
      [conversationId, targetType, targetId],
    );
  }

  async unlink(
    conversationId: string,
    targetType: ConversationTargetType,
    targetId: string,
  ): Promise<void> {
    await this.db.query(
      `DELETE FROM conversation_links
       WHERE conversation_id = $1 AND target_type = $2 AND target_id = $3`,
      [conversationId, targetType, targetId],
    );
  }

  async links(conversationId: string): Promise<ConversationLink[]> {
    const { rows } = await this.db.query<{ target_type: string; target_id: string }>(
      `SELECT target_type, target_id FROM conversation_links
       WHERE conversation_id = $1 ORDER BY created_at ASC, target_id ASC`,
      [conversationId],
    );
    return rows.map((r) => ({
      targetType: r.target_type as ConversationTargetType,
      targetId: r.target_id,
    }));
  }

  /** 反向查询：某个对象被哪些会话关联。GUI 的"相关对话"用。 */
  async conversationsFor(
    targetType: ConversationTargetType,
    targetId: string,
  ): Promise<ConversationRecord[]> {
    const { rows } = await this.db.query<ConversationRow>(
      `SELECT ${COLUMNS.split(', ')
        .map((c) => `c.${c}`)
        .join(', ')}
       FROM conversations c
       JOIN conversation_links l ON l.conversation_id = c.id
       WHERE l.target_type = $1 AND l.target_id = $2
       ORDER BY c.id DESC`,
      [targetType, targetId],
    );
    return rows.map(toRecord);
  }
}
