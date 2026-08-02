import type { Queryable } from '../db/queryable.js';
import { CoagentError } from '../../shared/errors.js';
import type { ResultStatus } from './result-document.js';
import { toTaskStatus, type TaskStatus } from './state-machine.js';
import type { ListTasksFilter, TaskRecord } from './types.js';

/**
 * tasks 表的读写。
 *
 * ## 这里没有"直接设置状态"的方法，这是故意的
 *
 * 唯一的写状态入口是 {@link TaskStore.transition}，它要求调用方给出
 * **期望的当前状态**并做条件更新。于是：
 *   - 合法性由状态机纯函数判定（调用方在算 `to` 时已经过了）；
 *   - 并发下的丢失更新由 `WHERE status = $expected` 挡住（两个并发的 accept
 *     只有一个能改到行，另一个拿到 0 行并报 conflict）。
 * 想绕过状态机改 status，得先在这个文件里加一个新方法——评审时一眼可见。
 */

interface TaskRow {
  id: string;
  title: string;
  status: string;
  dir: string;
  delegated_by: string;
  assignee_agent_id: string | null;
  team_id: string | null;
  project_id: string | null;
  plan_node_id: string | null;
  requires_human_acceptance: boolean;
  result_status: string | null;
  result_summary: string | null;
  revision_count: number | string;
  last_note: string | null;
  chain_depth: number | string;
  no_progress_count: number | string;
  created_at: Date | string;
  updated_at: Date | string;
}

interface TaskSnapshotRow extends TaskRow {
  chain_peer_key: string | null;
}

const COLUMNS = `id, title, status, dir, delegated_by, assignee_agent_id, team_id, project_id,
       plan_node_id, requires_human_acceptance, result_status, result_summary, revision_count, last_note,
       chain_depth, no_progress_count, created_at, updated_at`;

const toIso = (value: Date | string): string =>
  value instanceof Date ? value.toISOString() : new Date(value).toISOString();

function toRecord(row: TaskRow): TaskRecord {
  return {
    id: row.id,
    title: row.title,
    status: toTaskStatus(row.status),
    dir: row.dir,
    delegatedBy: row.delegated_by,
    assigneeAgentId: row.assignee_agent_id,
    teamId: row.team_id,
    projectId: row.project_id,
    planNodeId: row.plan_node_id,
    requiresHumanAcceptance: row.requires_human_acceptance === true,
    resultStatus: row.result_status as ResultStatus | null,
    resultSummary: row.result_summary,
    revisionCount: Number(row.revision_count),
    lastNote: row.last_note,
    chainDepth: Number(row.chain_depth),
    noProgressCount: Number(row.no_progress_count),
    createdAt: toIso(row.created_at),
    updatedAt: toIso(row.updated_at),
  };
}

export interface CreateTaskInput {
  id: string;
  title: string;
  status: TaskStatus;
  dir: string;
  delegatedBy: string;
  assigneeAgentId: string | null;
  teamId?: string | null;
  projectId?: string | null;
  /** plan.md 里的节点 id（09 号票对账）。无 DAG 的项目与散单都为 null */
  planNodeId?: string | null;
  requiresHumanAcceptance: boolean;
}

/** 迁移时可一并写入的字段。状态本身由 transition 的 `to` 参数给出。 */
export interface TransitionPatch {
  resultStatus?: ResultStatus | null;
  resultSummary?: string | null;
  note?: string | null;
  /** true 时 revision_count += 1 */
  bumpRevision?: boolean;
  assigneeAgentId?: string | null;
}

/**
 * 状态迁移跨越“任务行 + 事件日志”两个写点时使用的补偿快照。
 *
 * `chainPeerKey` 没有暴露在 TaskRecord 上，却会被每次 transition 清空；若事件写入
 * 失败，只恢复公开字段仍会悄悄截断因果链，所以它也必须进快照。
 */
export interface TaskCompensationSnapshot {
  record: TaskRecord;
  chainPeerKey: string | null;
}

export class TaskStore {
  constructor(private readonly db: Queryable) {}

  async create(input: CreateTaskInput): Promise<TaskRecord> {
    const { rows } = await this.db.query<TaskRow>(
      `INSERT INTO tasks
         (id, title, status, dir, delegated_by, assignee_agent_id, team_id, project_id,
          plan_node_id, requires_human_acceptance)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
       RETURNING ${COLUMNS}`,
      [
        input.id,
        input.title,
        input.status,
        input.dir,
        input.delegatedBy,
        input.assigneeAgentId,
        input.teamId ?? null,
        input.projectId ?? null,
        input.planNodeId ?? null,
        input.requiresHumanAcceptance,
      ],
    );
    return toRecord(rows[0]!);
  }

  async findById(id: string): Promise<TaskRecord | null> {
    const { rows } = await this.db.query<TaskRow>(`SELECT ${COLUMNS} FROM tasks WHERE id = $1`, [id]);
    return rows.length > 0 ? toRecord(rows[0]!) : null;
  }

  /** 找不到抛 `task_not_found`（SPEC §10 登记的专用码，CLI 得退出码 3）。 */
  async require(id: string): Promise<TaskRecord> {
    const found = await this.findById(id);
    if (found === null) {
      throw new CoagentError('task_not_found', `找不到任务 "${id}"`, { details: { taskId: id } });
    }
    return found;
  }

  async list(filter: ListTasksFilter = {}): Promise<TaskRecord[]> {
    const where: string[] = [];
    const params: unknown[] = [];
    const bind = (value: unknown): string => {
      params.push(value);
      return `$${params.length}`;
    };
    if (filter.status !== undefined) where.push(`status = ${bind(filter.status)}`);
    // 多状态过滤（内核监控要一次捞出"还在办的"那几种）。与 status 是与关系，
    // 两个都给时取交集——这不是常见用法，但静默忽略其中一个更糟。
    if (filter.statuses !== undefined && filter.statuses.length > 0)
      where.push(`status = ANY(${bind([...filter.statuses])})`);
    if (filter.assigneeAgentId !== undefined)
      where.push(`assignee_agent_id = ${bind(filter.assigneeAgentId)}`);
    if (filter.delegatedBy !== undefined) where.push(`delegated_by = ${bind(filter.delegatedBy)}`);
    if (filter.teamId !== undefined) where.push(`team_id = ${bind(filter.teamId)}`);
    if (filter.projectId !== undefined) where.push(`project_id = ${bind(filter.projectId)}`);

    const order = filter.order === 'asc' ? 'ASC' : 'DESC';
    // keyset 游标：asc 取更大的 id，desc 取更小的。两者都排除游标自身，
    // 所以调用方拿上一页最后一行的 id 接着传即可，不会重复也不会漏。
    if (filter.afterId !== undefined) {
      where.push(`id ${order === 'ASC' ? '>' : '<'} ${bind(filter.afterId)}`);
    }

    const limit = Math.min(Math.max(1, filter.limit ?? 200), 1000);
    const { rows } = await this.db.query<TaskRow>(
      `SELECT ${COLUMNS} FROM tasks
       ${where.length > 0 ? `WHERE ${where.join(' AND ')}` : ''}
       ORDER BY id ${order}
       LIMIT ${bind(limit)}`,
      params,
    );
    return rows.map(toRecord);
  }

  /**
   * 条件迁移：只有当前状态确实等于 `expected` 时才改。
   *
   * 返回 null 表示"行还在，但状态已经不是期望的那个了"——调用方据此报 conflict。
   * 这是并发下唯一可靠的做法：先 SELECT 判断再 UPDATE 之间总有窗口。
   *
   * **顺带把防循环三段式的两个计数清零**（21 号票）：`transition` 就是"状态推进"
   * 的唯一实现，票上"因果链 TTL 与无进展预算均被任何状态推进重置"落在这一处即可，
   * 不必在每个调用点各记一次——那样迟早会漏一个触发器忘记清零。`chain_peer_key`
   * 一并清空：状态真的推进了，无论上一次链深是跟谁积累的都该整体清零。
   */
  async transition(
    id: string,
    expected: TaskStatus,
    to: TaskStatus,
    patch: TransitionPatch = {},
  ): Promise<TaskRecord | null> {
    const sets: string[] = [
      'status = $3',
      'updated_at = now()',
      'chain_depth = 0',
      'no_progress_count = 0',
      'chain_peer_key = NULL',
    ];
    const params: unknown[] = [id, expected, to];
    const bind = (value: unknown): string => {
      params.push(value);
      return `$${params.length}`;
    };

    if (patch.resultStatus !== undefined) sets.push(`result_status = ${bind(patch.resultStatus)}`);
    if (patch.resultSummary !== undefined) sets.push(`result_summary = ${bind(patch.resultSummary)}`);
    if (patch.note !== undefined) sets.push(`last_note = ${bind(patch.note)}`);
    if (patch.assigneeAgentId !== undefined)
      sets.push(`assignee_agent_id = ${bind(patch.assigneeAgentId)}`);
    if (patch.bumpRevision === true) sets.push('revision_count = revision_count + 1');

    const { rows } = await this.db.query<TaskRow>(
      `UPDATE tasks SET ${sets.join(', ')} WHERE id = $1 AND status = $2 RETURNING ${COLUMNS}`,
      params,
    );
    return rows.length > 0 ? toRecord(rows[0]!) : null;
  }

  /** 在跨存储写入前保存任务行的完整旧值；仅供失败补偿。 */
  async snapshotForCompensation(id: string): Promise<TaskCompensationSnapshot> {
    const { rows } = await this.db.query<TaskSnapshotRow>(
      `SELECT ${COLUMNS}, chain_peer_key FROM tasks WHERE id = $1`,
      [id],
    );
    if (rows.length === 0) {
      throw new CoagentError('task_not_found', `找不到任务 "${id}"`, { details: { taskId: id } });
    }
    return {
      record: toRecord(rows[0]!),
      chainPeerKey: rows[0]!.chain_peer_key,
    };
  }

  /**
   * 恢复一次刚完成但事件未落库的迁移。
   *
   * WHERE 不使用 `updated_at` 作并发令牌：PostgreSQL 保留微秒，而 node-postgres
   * 往返 `Date` 只剩毫秒，本来没有第二个写者也会误判为冲突。并发保护改由
   * 迁移后的权威字段承担（下方 WHERE）。
   */
  async restoreCompensationSnapshot(
    snapshot: TaskCompensationSnapshot,
    expectedCurrent: TaskRecord,
  ): Promise<TaskRecord | null> {
    const old = snapshot.record;
    const { rows } = await this.db.query<TaskRow>(
      `UPDATE tasks
          SET title = $2,
              status = $3,
              dir = $4,
              delegated_by = $5,
              assignee_agent_id = $6,
              team_id = $7,
              project_id = $8,
              requires_human_acceptance = $9,
              result_status = $10,
              result_summary = $11,
              revision_count = $12,
              last_note = $13,
              chain_depth = $14,
              no_progress_count = $15,
              chain_peer_key = $16,
              created_at = $17,
              updated_at = $18
        WHERE id = $1
          AND status = $19
          AND title = $20
          AND dir = $21
          AND delegated_by = $22
          AND assignee_agent_id IS NOT DISTINCT FROM $23
          AND team_id IS NOT DISTINCT FROM $24
          AND project_id IS NOT DISTINCT FROM $25
          AND requires_human_acceptance = $26
          AND result_status IS NOT DISTINCT FROM $27
          AND result_summary IS NOT DISTINCT FROM $28
          AND revision_count = $29
          AND last_note IS NOT DISTINCT FROM $30
          AND chain_depth = $31
          AND no_progress_count = $32
          AND chain_peer_key IS NULL
        RETURNING ${COLUMNS}`,
      [
        old.id,
        old.title,
        old.status,
        old.dir,
        old.delegatedBy,
        old.assigneeAgentId,
        old.teamId,
        old.projectId,
        old.requiresHumanAcceptance,
        old.resultStatus,
        old.resultSummary,
        old.revisionCount,
        old.lastNote,
        old.chainDepth,
        old.noProgressCount,
        snapshot.chainPeerKey,
        old.createdAt,
        old.updatedAt,
        expectedCurrent.status,
        expectedCurrent.title,
        expectedCurrent.dir,
        expectedCurrent.delegatedBy,
        expectedCurrent.assigneeAgentId,
        expectedCurrent.teamId,
        expectedCurrent.projectId,
        expectedCurrent.requiresHumanAcceptance,
        expectedCurrent.resultStatus,
        expectedCurrent.resultSummary,
        expectedCurrent.revisionCount,
        expectedCurrent.lastNote,
        expectedCurrent.chainDepth,
        expectedCurrent.noProgressCount,
      ],
    );
    return rows.length > 0 ? toRecord(rows[0]!) : null;
  }

  /**
   * 因果链 TTL + 无进展预算，原子自增（21 号票）。
   *
   * **一条 `UPDATE` 就是全部实现**：不读旧值、不在应用层算"+1"，天然免疫并发下
   * 的丢失更新——本项目严禁用带 limit 的列表扫描去数（见类注释），这是它的
   * 正面替代方案。返回值是自增**之后**的计数，调用方（TaskService）拿它去过
   * `evaluateLoopGuard` 纯函数。
   *
   * `pairKey` 是这一跳投递的"对话对象"键（见 loop-guard.ts 的 {@link chainPeerKey}）：
   * 与上一次记的不是同一对时，先把链深重置到 1 再继续，而不是接着累加——
   * 否则同一任务上两条互不相关的对话会共享一个计数，误伤正常的多方协作。
   * `no_progress_count` 不受这条影响，始终按任务整体自增（票面定案：per-任务）。
   */
  async bumpLoopCounters(
    id: string,
    pairKey: string,
  ): Promise<{ chainDepth: number; noProgressCount: number }> {
    const { rows } = await this.db.query<{ chain_depth: number | string; no_progress_count: number | string }>(
      `UPDATE tasks
          SET chain_depth = CASE
                WHEN chain_peer_key IS DISTINCT FROM $2 THEN 1
                ELSE chain_depth + 1
              END,
              no_progress_count = no_progress_count + 1,
              chain_peer_key = $2,
              updated_at = now()
        WHERE id = $1
        RETURNING chain_depth, no_progress_count`,
      [id, pairKey],
    );
    if (rows.length === 0) {
      throw new CoagentError('task_not_found', `找不到任务 "${id}"`, { details: { taskId: id } });
    }
    return {
      chainDepth: Number(rows[0]!.chain_depth),
      noProgressCount: Number(rows[0]!.no_progress_count),
    };
  }

  /**
   * 人发起消息时重开因果链（只清链深与对话对象，**不清无进展预算**）。
   *
   * 两者的重置条件刻意不同（推演 §3.4、§4.6）：无进展预算只应被"任务真的动了"
   * 清零，否则人偶尔插一句无关的话就会连带把预算也免单，预算就形同虚设——
   * 拦不住"每次都靠一次轻量重置反复重开新链，任务却始终不动"的慢速振荡。
   */
  async resetChainDepth(id: string): Promise<void> {
    await this.db.query(
      'UPDATE tasks SET chain_depth = 0, chain_peer_key = NULL, updated_at = now() WHERE id = $1',
      [id],
    );
  }

  /**
   * 改归属项目（08 号票的升格链条）。
   *
   * **这不是状态迁移**，所以刻意不走 {@link TaskStore.transition}：任务从独立任务
   * 变成项目下的任务时，它的执行状态一动不动（正在跑的还在跑）。放进 transition
   * 的 patch 里会让"改归属"变成一次需要凑齐 expected/to 的状态迁移，
   * 而那两个参数在这里根本没有意义。
   */
  async assignProject(id: string, projectId: string | null): Promise<TaskRecord | null> {
    const { rows } = await this.db.query<TaskRow>(
      `UPDATE tasks SET project_id = $2, updated_at = now() WHERE id = $1 RETURNING ${COLUMNS}`,
      [id, projectId],
    );
    return rows.length > 0 ? toRecord(rows[0]!) : null;
  }

  /**
   * 某个项目下按状态计数（08 号票）。
   *
   * 与下面的 {@link TaskStore.countByStatus} 同款理由，只是多一维过滤：
   * `close_project` 要靠"还剩几个任务没收尾"决定放不放行，而 list() 必然带 limit，
   * 任务多起来之后那个数会静静地停住——闸门失灵没有任何症状，只会有一个
   * 明明还在跑活的项目被标成"已完成"。
   */
  async countByStatusForProject(projectId: string): Promise<Record<string, number>> {
    const { rows } = await this.db.query<{ status: string; count: string | number }>(
      'SELECT status, COUNT(*) AS count FROM tasks WHERE project_id = $1 GROUP BY status',
      [projectId],
    );
    const result: Record<string, number> = {};
    for (const row of rows) result[row.status] = Number(row.count);
    return result;
  }

  /**
   * 按状态计数。
   *
   * 存在的理由是"任务总数"必须诚实：靠 list() 拉回来再数的话，一旦任务数超过
   * limit，总数就会静静地停在 limit 上不动，而这种错没有任何症状。
   */
  async countByStatus(): Promise<Record<string, number>> {
    const { rows } = await this.db.query<{ status: string; count: string | number }>(
      'SELECT status, COUNT(*) AS count FROM tasks GROUP BY status',
    );
    const result: Record<string, number> = {};
    for (const row of rows) result[row.status] = Number(row.count);
    return result;
  }

  /**
   * 物理删除。**仅供 delegate 失败回滚**——正常业务里任务只迁移、不消失。
   * 起这个刺眼的名字就是为了让别处不敢随手调它。
   */
  async hardDeleteForRollback(id: string): Promise<void> {
    await this.db.query('DELETE FROM tasks WHERE id = $1', [id]);
  }
}
