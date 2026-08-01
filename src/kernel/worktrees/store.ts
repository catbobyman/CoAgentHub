import type { Queryable } from '../db/queryable.js';
import { CoagentError } from '../../shared/errors.js';
import type {
  TaskWorktreeRecord,
  TaskWorktreeState,
  WorktreeCleanupPolicy,
} from './types.js';

/**
 * task_worktrees 表（worktree 台账）的读写。
 *
 * 台账是 worktree 状态的**真相源**（设计 07 §七）：幂等复用、清理、启动对账
 * 都先查它，不数目录、不猜路径。没有 delete 方法——行本身就是历史，
 * 清理完成只是把 state 推到 removed / archived，与"空间没有删除"同款纪律。
 */

interface TaskWorktreeRow {
  task_id: string;
  repo_name: string;
  repo_path: string;
  worktree_path: string;
  branch: string;
  base_commit: string;
  head_commit: string | null;
  state: string;
  cleanup_policy: string;
  cleanup_note: string | null;
  last_error: string | null;
  created_at: Date | string;
  updated_at: Date | string;
}

const COLUMNS = `task_id, repo_name, repo_path, worktree_path, branch, base_commit, head_commit,
       state, cleanup_policy, cleanup_note, last_error, created_at, updated_at`;

const toIso = (value: Date | string): string =>
  value instanceof Date ? value.toISOString() : new Date(value).toISOString();

/** Postgres 唯一约束冲突（23505）。pg 与 PGlite 都把它放在 error.code 上。 */
function isUniqueViolation(error: unknown): boolean {
  return (error as { code?: string } | null)?.code === '23505';
}

function toRecord(row: TaskWorktreeRow): TaskWorktreeRecord {
  return {
    taskId: row.task_id,
    repoName: row.repo_name,
    repoPath: row.repo_path,
    worktreePath: row.worktree_path,
    branch: row.branch,
    baseCommit: row.base_commit,
    headCommit: row.head_commit,
    state: row.state as TaskWorktreeState,
    cleanupPolicy: row.cleanup_policy as WorktreeCleanupPolicy,
    cleanupNote: row.cleanup_note,
    lastError: row.last_error,
    createdAt: toIso(row.created_at),
    updatedAt: toIso(row.updated_at),
  };
}

export interface CreateTaskWorktreeInput {
  taskId: string;
  repoName: string;
  repoPath: string;
  worktreePath: string;
  branch: string;
  baseCommit: string;
  cleanupPolicy: WorktreeCleanupPolicy;
}

/** 清理路径的写集。全部可选，给了才写；state 给了才推进。 */
export interface UpdateTaskWorktreeInput {
  state?: TaskWorktreeState;
  headCommit?: string | null;
  cleanupPolicy?: WorktreeCleanupPolicy;
  cleanupNote?: string | null;
  lastError?: string | null;
}

export class TaskWorktreeStore {
  constructor(private readonly db: Queryable) {}

  async create(input: CreateTaskWorktreeInput): Promise<TaskWorktreeRecord> {
    try {
      const { rows } = await this.db.query<TaskWorktreeRow>(
        `INSERT INTO task_worktrees
           (task_id, repo_name, repo_path, worktree_path, branch, base_commit, cleanup_policy)
         VALUES ($1,$2,$3,$4,$5,$6,$7)
         RETURNING ${COLUMNS}`,
        [
          input.taskId,
          input.repoName,
          input.repoPath,
          input.worktreePath,
          input.branch,
          input.baseCommit,
          input.cleanupPolicy,
        ],
      );
      return toRecord(rows[0]!);
    } catch (error) {
      // 并发下同 (taskId, repoName) 撞主键：包装成 conflict 中文错，不裸抛 DB 原生错
      if (isUniqueViolation(error)) {
        throw new CoagentError(
          'conflict',
          `任务 ${input.taskId} 在仓库 "${input.repoName}" 的 worktree 台账记录已存在。` +
            '同一任务同一仓库只能有一条台账——并发建现场时后到的那个以此为准，请先查台账再决定是否复用。',
          {
            details: { taskId: input.taskId, repoName: input.repoName },
            cause: error,
          },
        );
      }
      throw error;
    }
  }

  /** 查不到返回 null——"这个任务在这个仓库有没有现场"由调用方决定怎么讲。 */
  async get(taskId: string, repoName: string): Promise<TaskWorktreeRecord | null> {
    const { rows } = await this.db.query<TaskWorktreeRow>(
      `SELECT ${COLUMNS} FROM task_worktrees WHERE task_id = $1 AND repo_name = $2`,
      [taskId, repoName],
    );
    return rows.length === 0 ? null : toRecord(rows[0]!);
  }

  /**
   * 一个任务的全部 worktree（跨仓库任务 = 多行）。
   *
   * 这里没有 limit：一个任务挂的仓库数是个位数，而"拿带 limit 的列表去遍历"
   * 是本项目的红线（21 号文档 §4.5）。真要对账全量，请按 state 走索引查。
   */
  async listByTask(taskId: string): Promise<TaskWorktreeRecord[]> {
    const { rows } = await this.db.query<TaskWorktreeRow>(
      `SELECT ${COLUMNS} FROM task_worktrees WHERE task_id = $1 ORDER BY repo_name`,
      [taskId],
    );
    return rows.map(toRecord);
  }

  async update(
    taskId: string,
    repoName: string,
    patch: UpdateTaskWorktreeInput,
  ): Promise<TaskWorktreeRecord> {
    const sets: string[] = ['updated_at = now()'];
    const params: unknown[] = [];
    const push = (column: string, value: unknown): void => {
      params.push(value);
      sets.push(`${column} = $${params.length}`);
    };
    if (patch.state !== undefined) push('state', patch.state);
    if (patch.headCommit !== undefined) push('head_commit', patch.headCommit);
    if (patch.cleanupPolicy !== undefined) push('cleanup_policy', patch.cleanupPolicy);
    if (patch.cleanupNote !== undefined) push('cleanup_note', patch.cleanupNote);
    if (patch.lastError !== undefined) push('last_error', patch.lastError);
    params.push(taskId, repoName);
    const { rows } = await this.db.query<TaskWorktreeRow>(
      `UPDATE task_worktrees SET ${sets.join(', ')}
       WHERE task_id = $${params.length - 1} AND repo_name = $${params.length}
       RETURNING ${COLUMNS}`,
      params,
    );
    if (rows.length === 0) {
      throw new CoagentError(
        'not_found',
        `worktree 台账里没有任务 ${taskId} 在仓库 "${repoName}" 的记录。`,
        { details: { taskId, repoName } },
      );
    }
    return toRecord(rows[0]!);
  }
}
