/**
 * per-task worktree 的领域类型（07 号票；SPEC §8.4；设计文档 07 §六/§七/§八）。
 *
 * 命名纪律与任务域一致：**这里全是小驼峰**，下划线只出现在 SQL 与 store.ts 的
 * 行类型里，转换只在 store.ts 做一次。
 *
 * ## 配置 vs 状态的分界（设计 §五结论 1）
 *
 * "本机哪个路径是哪个仓库"是配置，在 repos.yaml 文件资产里（kernel/repos/）；
 * "tsk_042 在 core 仓库开了一个 worktree，路径 X、分支 Y、清理档位 Z"是状态，
 * 在本模块的 DB 台账（task_worktrees 表）里。**台账是真相源**——
 * 任务目录里的清单只是它的只读投影（接线阶段的事，不在这里）。
 */

/** 清理档位（裁决点 5）。 */
export const WORKTREE_CLEANUP_POLICIES = ['keep', 'archive', 'delete'] as const;
export type WorktreeCleanupPolicy = (typeof WORKTREE_CLEANUP_POLICIES)[number];

/**
 * 默认档是 delete，但带准入：工作区干净（git status --porcelain 为空）才真删，
 * 脏则自动降级 keep 并如实记录原因（裁决点 5/6，见 service.ts 的 cleanup）。
 */
export const DEFAULT_CLEANUP_POLICY: WorktreeCleanupPolicy = 'delete';

/**
 * 台账状态机。刻意不做成带出边规则的纯函数状态机：
 * 这里的迁移没有"非法"一说——cleanup 幂等，任何状态都允许再清一次
 * （cleanup_failed 就是专门留给"重试"的）。状态只是事实记录。
 */
export const TASK_WORKTREE_STATES = [
  /** worktree 活着，Worker 可能正在里面干活 */
  'active',
  /** 清理走过、结论是留在原地（显式 keep，或 delete/archive 因脏降级） */
  'kept',
  /** 文件树已打包留在任务目录，worktree 本体已移除 */
  'archived',
  /** worktree 本体与源仓库里的登记都已移除 */
  'removed',
  /** 重试耗尽仍没删掉。可见记录，不是终态——下次 cleanup 接着清 */
  'cleanup_failed',
] as const;
export type TaskWorktreeState = (typeof TASK_WORKTREE_STATES)[number];

/** task_worktrees 表的一行（台账 = 真相源）。 */
export interface TaskWorktreeRecord {
  taskId: string;
  /** Workspace 注册表里的仓库名 */
  repoName: string;
  /** 建 worktree 那一刻的仓库绝对路径快照 */
  repoPath: string;
  /** <worktrees根>/<taskId>/<repoName>/ */
  worktreePath: string;
  /** coagent/task/<taskId> */
  branch: string;
  /** 任务分支的起点 commit（裁决点 7：实际用的 base 必须留痕，不许静默） */
  baseCommit: string;
  /** 清理时分支的头；尚未清理为 null */
  headCommit: string | null;
  state: TaskWorktreeState;
  cleanupPolicy: WorktreeCleanupPolicy;
  /** 清理的如实记录：降级原因、归档落点等 */
  cleanupNote: string | null;
  /** cleanup_failed 的原因（重试耗尽的最后一次错误） */
  lastError: string | null;
  createdAt: string;
  updatedAt: string;
}
