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
 *
 * ## participants 与 agent_session_ids 自 24 号票起是**派生投影**
 *
 * 成员关系的权威是 `collaboration_space_members`（协作空间）。这两列是它向下同步
 * 出来的底层 allowlist 与运行时会话，唯一的写者是
 * {@link import('../spaces/service.js').CollaborationSpaceService} 的同步链。
 *
 * 所以本文件里**没有**"设置 participants"的公开入口，`create()` 也不再收
 * participants 参数——{@link ConversationStore.replaceParticipants} 的刺眼命名与
 * 这段注释是这条边界的全部执法手段。留一个反向编辑入口会立刻造出第二个权威，
 * 正是 AgentTeams allowlist 漂移的根因（文档说一套、代码执行另一套，且不报错）。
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
  /**
   * 这条线程上有谁：`human` / `agent:<id>`（SPEC §4）。
   *
   * **派生投影，不是权威**（24 号票）：权威是这条会话的协作空间的成员表。
   * 读它是正当的（投递路径就读它），写它只有同步链一处。
   */
  participants: string[];
  /**
   * Agent id → 它在 CLI 侧对应的会话存档 id（SPEC §2 约束 4 的续接依据）。
   *
   * 同为派生投影：一个已经不在空间里的 Agent 不该还留着"这条线程用哪个会话"的指针。
   */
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

  /**
   * 建一条会话。**唯一合法调用方是 `CollaborationSpaceService.createConversationSpace`**，
   * 名字刻意起得刺眼——与 `hardDeleteForRollback` 同一套执法手段：想绕过空间服务
   * 直建会话，得先在调用处写下这个名字，评审时一眼可见。
   *
   * 为什么必须经空间服务：会话（线程）与空间（成员表）必须一起诞生，否则
   * "建了会话忘了开空间"就是一种可能状态，而它的症状是那条会话上谁都收不到消息。
   *
   * **刻意不收 participants**（24 号票）：成员由协作空间写，写完由同步链投影到
   * 这一列。收下这个参数就等于开了第二个权威——一个建会话时定的名单与一张成员表
   * 并存，两者迟早不一致且不报错。
   */
  async createForSpaceService(input: {
    id: string;
    title: string;
    createdBy: string;
  }): Promise<ConversationRecord> {
    const { rows } = await this.db.query<ConversationRow>(
      `INSERT INTO conversations (id, title, created_by, participants)
       VALUES ($1,$2,$3,'[]'::jsonb) RETURNING ${COLUMNS}`,
      [input.id, input.title, input.createdBy],
    );
    return toRecord(rows[0]!);
  }

  /**
   * 用权威成员表覆盖派生的参与者名单。**唯一的写者是协作空间的同步链。**
   *
   * 整份覆盖而不是增删单个：投影就该是权威的镜像，做成"加一个/减一个"会让
   * 投影与权威各自演化，而那正是要根除的漂移形态。
   */
  async replaceParticipants(conversationId: string, participants: readonly string[]): Promise<void> {
    await this.db.query(
      `UPDATE conversations SET participants = $2::jsonb, updated_at = now() WHERE id = $1`,
      [conversationId, JSON.stringify([...participants])],
    );
  }

  /**
   * 把已经不是成员的 Agent 的会话存档指针删掉，返回被删掉的 Agent id。
   *
   * 返回值不是可有可无的调试信息：它会进 `space.projection.synced` 事件——
   * 一个 Agent 被移出空间之后失去了续接这条线程的能力，那是一件事后必然会被
   * 问到的事（"它为什么不记得上次聊到哪了"）。
   */
  async pruneAgentSessions(
    conversationId: string,
    keepAgentIds: readonly string[],
  ): Promise<string[]> {
    const current = await this.findById(conversationId);
    if (current === null) return [];
    const keep = new Set(keepAgentIds);
    const pruned = Object.keys(current.agentSessionIds).filter((agentId) => !keep.has(agentId));
    if (pruned.length === 0) return [];
    const remaining: Record<string, string> = {};
    for (const [agentId, sessionId] of Object.entries(current.agentSessionIds)) {
      if (keep.has(agentId)) remaining[agentId] = sessionId;
    }
    await this.db.query(
      `UPDATE conversations SET agent_session_ids = $2::jsonb, updated_at = now() WHERE id = $1`,
      [conversationId, JSON.stringify(remaining)],
    );
    return pruned;
  }

  /**
   * 物理删除。**仅供创建链条失败时回滚**——正常业务里会话只关闭、不消失。
   * 起这个刺眼的名字就是为了让别处不敢随手调它。
   */
  async hardDeleteForRollback(id: string): Promise<void> {
    await this.db.query('DELETE FROM conversation_links WHERE conversation_id = $1', [id]);
    await this.db.query('DELETE FROM conversations WHERE id = $1', [id]);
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
