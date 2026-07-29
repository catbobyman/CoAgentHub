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
  /** 这条线程上有谁：`human` / `agent:<id>`（SPEC §4） */
  participants: string[];
  /** Agent id → 它在 CLI 侧对应的会话存档 id（SPEC §2 约束 4 的续接依据） */
  agentSessionIds: Record<string, string>;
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
  participants: string[] | string | null;
  agent_session_ids: Record<string, string> | string | null;
  created_at: Date | string;
  updated_at: Date | string;
}

const COLUMNS =
  'id, title, status, created_by, participants, agent_session_ids, created_at, updated_at';

const toIso = (value: Date | string): string =>
  value instanceof Date ? value.toISOString() : new Date(value).toISOString();

/** JSONB 在 pg 驱动里已是对象、在 PGlite 里可能是字符串——两边都收敛。 */
function parseJson<T>(value: unknown, fallback: T): T {
  if (value === null || value === undefined) return fallback;
  if (typeof value === 'string') {
    try {
      return JSON.parse(value) as T;
    } catch {
      return fallback;
    }
  }
  return value as T;
}

function toRecord(row: ConversationRow): ConversationRecord {
  return {
    id: row.id,
    title: row.title,
    status: row.status,
    createdBy: row.created_by,
    participants: parseJson<string[]>(row.participants, []),
    agentSessionIds: parseJson<Record<string, string>>(row.agent_session_ids, {}),
    createdAt: toIso(row.created_at),
    updatedAt: toIso(row.updated_at),
  };
}

export class ConversationStore {
  constructor(private readonly db: Queryable) {}

  async create(input: {
    id: string;
    title: string;
    createdBy: string;
    participants?: string[];
  }): Promise<ConversationRecord> {
    const { rows } = await this.db.query<ConversationRow>(
      `INSERT INTO conversations (id, title, created_by, participants)
       VALUES ($1,$2,$3,$4::jsonb) RETURNING ${COLUMNS}`,
      [
        input.id,
        input.title,
        input.createdBy,
        JSON.stringify(input.participants ?? [input.createdBy]),
      ],
    );
    return toRecord(rows[0]!);
  }

  /**
   * 把一个参与者加进这条线程（幂等）。
   *
   * 用 SQL 侧的去重而不是"读出来改了再写回"：人机频道的参与者会在
   * 「人说话」与「Manager 被拉进来」两条并发路径上被同时写，读改写会丢更新。
   */
  async addParticipant(conversationId: string, actor: string): Promise<ConversationRecord> {
    const { rows } = await this.db.query<ConversationRow>(
      `UPDATE conversations
          SET participants = CASE
                WHEN participants @> $2::jsonb THEN participants
                ELSE participants || $2::jsonb
              END,
              updated_at = now()
        WHERE id = $1
      RETURNING ${COLUMNS}`,
      [conversationId, JSON.stringify([actor])],
    );
    if (rows.length === 0) {
      throw new CoagentError('not_found', `找不到会话 "${conversationId}"`, {
        details: { conversationId },
      });
    }
    return toRecord(rows[0]!);
  }

  /** 记下某个 Agent 在这条线程上用的 CLI 会话存档 id（SPEC §4 的 agent_session_ids）。 */
  async recordAgentSession(
    conversationId: string,
    agentId: string,
    sessionId: string,
  ): Promise<void> {
    await this.db.query(
      `UPDATE conversations
          SET agent_session_ids = agent_session_ids || $2::jsonb, updated_at = now()
        WHERE id = $1`,
      [conversationId, JSON.stringify({ [agentId]: sessionId })],
    );
  }

  /** 某个参与者名下的会话，最近的在前。Manager 解析"我当前在聊哪条线程"用它。 */
  async listForParticipant(actor: string, limit = 50): Promise<ConversationRecord[]> {
    const { rows } = await this.db.query<ConversationRow>(
      `SELECT ${COLUMNS} FROM conversations
        WHERE participants @> $1::jsonb
        ORDER BY id DESC LIMIT $2`,
      [JSON.stringify([actor]), Math.min(Math.max(1, limit), 1000)],
    );
    return rows.map(toRecord);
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

  /**
   * 反向查：这个对象挂在哪些会话上。
   *
   * 任务关单后要往"当初聊出它的那条人机频道"里汇报（SPEC §14），
   * 而 conversation_links 是多对多的，任务身上并没有会话外键可查。
   */
  async linkedConversations(
    targetType: ConversationTargetType,
    targetId: string,
  ): Promise<string[]> {
    const { rows } = await this.db.query<{ conversation_id: string }>(
      `SELECT conversation_id FROM conversation_links
        WHERE target_type = $1 AND target_id = $2
        ORDER BY created_at ASC, conversation_id ASC`,
      [targetType, targetId],
    );
    return rows.map((r) => r.conversation_id);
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
}
