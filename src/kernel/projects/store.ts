import { CoagentError } from '../../shared/errors.js';
import { ID_PREFIX } from '../../shared/ids.js';
import type { Queryable } from '../db/queryable.js';
import { toProjectStatus, type ProjectStatus } from './state-machine.js';
import type { ListProjectsFilter, ProjectRecord } from './types.js';

/**
 * projects 表的读写。
 *
 * ## 这里没有"直接设置状态"的方法，这是故意的
 *
 * 与 TaskStore 完全同款（见 tasks/store.ts 的同名说明）：唯一的写状态入口是
 * {@link ProjectStore.transition}，它要求调用方给出**期望的当前状态**并做条件更新。
 * 于是合法性由状态机纯函数判定，并发下的丢失更新由 `WHERE status = $expected` 挡住。
 * 想绕过状态机改 status，得先在这个文件里加一个新方法——评审时一眼可见。
 *
 * {@link ProjectStore.updateAttributes} 是改属性的入口，它**碰不到 status 列**。
 */

interface ProjectRow {
  id: string;
  name: string;
  goal: string | null;
  status: string;
  created_by: string;
  leader_agent_id: string | null;
  strict: boolean;
  plan_path: string | null;
  created_at: Date | string;
  updated_at: Date | string;
}

const COLUMNS = `id, name, goal, status, created_by, leader_agent_id, strict, plan_path,
       created_at, updated_at`;

const toIso = (value: Date | string): string =>
  value instanceof Date ? value.toISOString() : new Date(value).toISOString();

function toRecord(row: ProjectRow): ProjectRecord {
  return {
    id: row.id,
    name: row.name,
    goal: row.goal,
    status: toProjectStatus(row.status),
    createdBy: row.created_by,
    leaderAgentId: row.leader_agent_id,
    strict: row.strict === true,
    planPath: row.plan_path,
    createdAt: toIso(row.created_at),
    updatedAt: toIso(row.updated_at),
  };
}

export interface CreateProjectInput {
  id: string;
  name: string;
  goal?: string | null;
  status: ProjectStatus;
  createdBy: string;
  leaderAgentId?: string | null;
  strict?: boolean;
  planPath?: string | null;
}

/** 属性变更。给 undefined 表示"这次不改"，给 null 表示"清空"。 */
export interface ProjectAttributePatch {
  goal?: string | null;
  leaderAgentId?: string | null;
  strict?: boolean;
  planPath?: string | null;
}

/** Postgres 唯一约束冲突。 */
const isUniqueViolation = (error: unknown): boolean =>
  typeof (error as { code?: unknown })?.code === 'string' &&
  (error as { code: string }).code === '23505';

export class ProjectStore {
  constructor(private readonly db: Queryable) {}

  async create(input: CreateProjectInput): Promise<ProjectRecord> {
    try {
      const { rows } = await this.db.query<ProjectRow>(
        `INSERT INTO projects
           (id, name, goal, status, created_by, leader_agent_id, strict, plan_path)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
         RETURNING ${COLUMNS}`,
        [
          input.id,
          input.name,
          input.goal ?? null,
          input.status,
          input.createdBy,
          input.leaderAgentId ?? null,
          input.strict ?? false,
          input.planPath ?? null,
        ],
      );
      return toRecord(rows[0]!);
    } catch (error) {
      // 名称唯一是 DB 约束而不是"先查再建"：后者在并发下必然有窗口，
      // 而两个同名项目在 GUI 左树上根本分不出来。
      if (isUniqueViolation(error)) {
        throw new CoagentError(
          'conflict',
          `已经有一个叫「${input.name}」的项目了。项目名是 \`project:<名称>\` 的便利别名，必须唯一——换个名字，或用 \`coagent project list\` 看看那个是不是你要找的。`,
          { details: { name: input.name }, cause: error },
        );
      }
      throw error;
    }
  }

  async findById(id: string): Promise<ProjectRecord | null> {
    const { rows } = await this.db.query<ProjectRow>(
      `SELECT ${COLUMNS} FROM projects WHERE id = $1`,
      [id],
    );
    return rows.length > 0 ? toRecord(rows[0]!) : null;
  }

  async findByName(name: string): Promise<ProjectRecord | null> {
    const { rows } = await this.db.query<ProjectRow>(
      `SELECT ${COLUMNS} FROM projects WHERE name = $1`,
      [name],
    );
    return rows.length > 0 ? toRecord(rows[0]!) : null;
  }

  /**
   * 按 id 或名称解析（SPEC §13：名称仅作便利别名）。
   *
   * 先按 id 再按名称，不反过来：id 是稳定标识，名称随时可能被改成另一个项目的名字。
   */
  async resolve(idOrName: string): Promise<ProjectRecord> {
    const trimmed = idOrName.trim();
    const byId = await this.findById(trimmed);
    if (byId !== null) return byId;
    const byName = await this.findByName(trimmed);
    if (byName !== null) return byName;
    throw new CoagentError(
      'project_not_found',
      trimmed.startsWith(`${ID_PREFIX.project}_`)
        ? `找不到项目 "${trimmed}"`
        : `找不到项目 "${trimmed}"（既不是项目 id 也不是已知的项目名）。用 \`coagent project list\` 看看现有的项目。`,
      { details: { ref: trimmed } },
    );
  }

  async require(id: string): Promise<ProjectRecord> {
    const found = await this.findById(id);
    if (found === null) {
      throw new CoagentError('project_not_found', `找不到项目 "${id}"`, {
        details: { projectId: id },
      });
    }
    return found;
  }

  async list(filter: ListProjectsFilter = {}): Promise<ProjectRecord[]> {
    const where: string[] = [];
    const params: unknown[] = [];
    const bind = (value: unknown): string => {
      params.push(value);
      return `$${params.length}`;
    };
    if (filter.status !== undefined) where.push(`status = ${bind(filter.status)}`);
    if (filter.leaderAgentId !== undefined)
      where.push(`leader_agent_id = ${bind(filter.leaderAgentId)}`);
    // keyset 游标：列表恒按 id 降序，接着上一页的最后一行往下取，不重复也不漏。
    if (filter.afterId !== undefined) where.push(`id < ${bind(filter.afterId)}`);

    const limit = Math.min(Math.max(1, filter.limit ?? 200), 1000);
    const { rows } = await this.db.query<ProjectRow>(
      `SELECT ${COLUMNS} FROM projects
       ${where.length > 0 ? `WHERE ${where.join(' AND ')}` : ''}
       ORDER BY id DESC
       LIMIT ${bind(limit)}`,
      params,
    );
    return rows.map(toRecord);
  }

  /**
   * 条件迁移：只有当前状态确实等于 `expected` 时才改。
   *
   * 返回 null 表示"行还在，但状态已经不是期望的那个了"——调用方据此报 conflict。
   *
   * 与 TaskStore.transition 不同，这里没有 patch 参数：项目表没有"随迁移一起写"的
   * 字段（迁移说明进事件，不进行）。等真有那种字段时再加，先留一个空参数只会
   * 让调用方以为有东西可传。
   */
  async transition(
    id: string,
    expected: ProjectStatus,
    to: ProjectStatus,
  ): Promise<ProjectRecord | null> {
    const { rows } = await this.db.query<ProjectRow>(
      `UPDATE projects SET status = $3, updated_at = now()
        WHERE id = $1 AND status = $2 RETURNING ${COLUMNS}`,
      [id, expected, to],
    );
    return rows.length > 0 ? toRecord(rows[0]!) : null;
  }

  /**
   * 改属性。**碰不到 status 列**——那是 {@link ProjectStore.transition} 的专属。
   *
   * 只更新显式给了的字段：把"没传"当成"清空"会让一次改 goal 的调用顺手把
   * Leader 抹掉，而那不会有任何报错。
   */
  async updateAttributes(id: string, patch: ProjectAttributePatch): Promise<ProjectRecord | null> {
    const sets: string[] = ['updated_at = now()'];
    const params: unknown[] = [id];
    const bind = (value: unknown): string => {
      params.push(value);
      return `$${params.length}`;
    };
    if (patch.goal !== undefined) sets.push(`goal = ${bind(patch.goal)}`);
    if (patch.leaderAgentId !== undefined)
      sets.push(`leader_agent_id = ${bind(patch.leaderAgentId)}`);
    if (patch.strict !== undefined) sets.push(`strict = ${bind(patch.strict)}`);
    if (patch.planPath !== undefined) sets.push(`plan_path = ${bind(patch.planPath)}`);

    const { rows } = await this.db.query<ProjectRow>(
      `UPDATE projects SET ${sets.join(', ')} WHERE id = $1 RETURNING ${COLUMNS}`,
      params,
    );
    return rows.length > 0 ? toRecord(rows[0]!) : null;
  }

  /** 按状态计数。理由同 TaskStore.countByStatus：靠 list() 数会在超过 limit 后静静地停住。 */
  async countByStatus(): Promise<Record<string, number>> {
    const { rows } = await this.db.query<{ status: string; count: string | number }>(
      'SELECT status, COUNT(*) AS count FROM projects GROUP BY status',
    );
    const result: Record<string, number> = {};
    for (const row of rows) result[row.status] = Number(row.count);
    return result;
  }

  /**
   * 物理删除。**仅供创建链条失败时回滚**——正常业务里项目只迁移、不消失
   * （归档才是它的出口）。起这个刺眼的名字就是为了让别处不敢随手调它。
   */
  async hardDeleteForRollback(id: string): Promise<void> {
    await this.db.query('DELETE FROM projects WHERE id = $1', [id]);
  }
}
