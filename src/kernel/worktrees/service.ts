import fs from 'node:fs';
import path from 'node:path';
import { CoagentError } from '../../shared/errors.js';
import type { Queryable } from '../db/queryable.js';
import { execCli } from '../adapters/spawn.js';
import {
  checkWorktreeCleanliness,
  checkWorktreeHealth,
  diffWorktreeFile,
  diffWorktreeSummary,
  isWorktreeRegistered,
  preflightRepoForWorktree,
  requireGit,
  resolveBase,
  runGit,
  type GitOptions,
  type WorktreeCleanliness,
  type WorktreeDiffSummary,
} from './git.js';
import { TaskWorktreeStore } from './store.js';
import {
  DEFAULT_CLEANUP_POLICY,
  type TaskWorktreeRecord,
  type WorktreeCleanupPolicy,
} from './types.js';

/**
 * per-task worktree 服务（07 号票核心；SPEC §8.4；设计文档 07 §六/§七/§八）。
 *
 * ## 平台在用户仓库里只做三件事（§十三边界条件 8，不可谈判）
 *
 *   1. `git worktree add`（连带创建 `coagent/task/<taskId>` 分支）；
 *   2. `git worktree remove` / `git worktree prune`；
 *   3. worktree 内的只读状态查询（status --porcelain / rev-parse / worktree list）。
 *
 * 此外一律只读：**绝不 --force**，绝不动用户的 HEAD / 当前分支 / stash / config /
 * 远端，绝不替用户提交或合并（v1 合并回主干是人的动作，裁决点 9）。
 *
 * ## 给下一阶段（delegate 补偿栈接线）的形状
 *
 * - {@link WorktreeService.create} 可单独调用：probe → 预检 → 长度预算 → add → 台账，
 *   任何一步失败都抛中文 CoagentError，不留下"建了没人知道"的现场
 *   （git worktree add 本身失败时，分支可能已残留在用户仓库，错误文案会明说）；
 * - {@link WorktreeService.cleanup} 可单独调用且幂等，适合直接进补偿栈；
 * - 台账（task_worktrees 表）是真相源，事件由调用方写——本服务把"实际用的 base、
 *   是否降级、降级原因"全部放在返回值里，调用方照抄即可，不许静默。
 */

// 干净度检查单独导出（submit_task 阶段要用：检查、如实记、影响清理档、但不阻断提交）
export { checkWorktreeCleanliness } from './git.js';
export type { WorktreeCleanliness } from './git.js';
export type { WorktreeDiffFileChange, WorktreeDiffSummary } from './git.js';

/**
 * 单文件 patch 的上限（28 号票三档，主脑钉的契约）：超了截断并如实标 truncated。
 * 检查器是给人看的面，1MB 之后的内容人不会读，但整份传输会把 GUI 卡死。
 */
export const DIFF_PATCH_MAX_BYTES = 1024 * 1024;

/**
 * taskId / repoName 都会拼进路径与分支名，先掐死一切能跑出数据根的写法
 * （分隔符、点开头、..）。这是"rm 永不出数据根"的第一道；第二道是
 * {@link assertWithinWorktreesRoot}，在真正动手之前再拦一次。
 *
 * 导出给 Workspace 注册表装载（repos/store.ts）共用：**判据一份**——注册表 name
 * 最终会作为 repoName 走到这里，装载期就该用同一条正则拦下中文/空格名，
 * 而不是等 delegate 时才炸（07 评审 P2-1）。
 */
export const SAFE_SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

function assertSafeSegment(kind: string, value: string): void {
  if (!SAFE_SEGMENT.test(value)) {
    throw new CoagentError(
      'invalid_request',
      `${kind} "${value}" 不能用作路径段：只允许字母数字开头、由字母数字与 ._- 组成。` +
        '它会拼进 worktree 路径与分支名，放行特殊字符等于给路径逃逸开门。',
      { details: { [kind]: value } },
    );
  }
}

/**
 * **rm 永不出数据根**（设计 §六落点纪律、§十二被否方案 1）——不可绕过的检查。
 *
 * 本服务里每一处删除/移除操作的目标都先过这里：git worktree remove、
 * 兜底 rmSync、空目录 rmdir。台账被写坏、调用方传错路径、符号链接耍花样，
 * 都拦在这一道。返回归一化后的目标路径。
 */
export function assertWithinWorktreesRoot(worktreesRoot: string, target: string): string {
  const root = path.resolve(worktreesRoot);
  const resolved = path.resolve(target);
  const relative = path.relative(root, resolved);
  if (relative === '' || relative.startsWith('..') || path.isAbsolute(relative)) {
    throw new CoagentError(
      'invalid_request',
      `拒绝操作 worktrees 根之外的路径：${resolved}（允许的根是 ${root}）。` +
        '平台的删除操作永不出数据根——这条检查不可绕过。',
      { details: { worktreesRoot: root, target: resolved } },
    );
  }
  return resolved;
}

/** 分支命名：coagent/task/<taskId>（设计 §六：前缀让用户一眼分辨哪些 ref 是平台造的）。 */
export function worktreeBranchName(taskId: string): string {
  assertSafeSegment('taskId', taskId);
  return `coagent/task/${taskId}`;
}

/** 落点布局：<worktrees根>/<taskId>/<repoName>/（裁决点 8）。 */
export function worktreePathFor(worktreesRoot: string, taskId: string, repoName: string): string {
  assertSafeSegment('taskId', taskId);
  assertSafeSegment('repoName', repoName);
  return path.join(path.resolve(worktreesRoot), taskId, repoName);
}

export interface WorktreeServiceOptions {
  /** worktrees 根（DataPaths.worktrees）——平台的删除操作永不出这个目录 */
  worktreesRoot: string;
  /** 台账库。服务内部建 TaskWorktreeStore，与 TaskService 接 db 同款惯例。 */
  db: Queryable;
  /** git 命令名/路径，默认 'git'（probe 不假设 PATH 里有，见 git.ts） */
  command?: string;
  /** 进程环境（PATH 从这里来），默认 process.env */
  env?: NodeJS.ProcessEnv;
  /** 默认 process.platform；测试注入 */
  platform?: NodeJS.Platform;
  /** 路径长度上限，默认 win32 260 / 其余 4096（§十三边界条件 6）；测试注入 */
  pathLengthLimit?: number;
  /** 仓库内典型深度余量（估算用），默认 150 字符；测试注入 */
  repoDepthAllowance?: number;
  /** `git worktree remove` 的重试次数（Windows 文件占用），默认 10 */
  removeAttempts?: number;
  /** 重试间隔毫秒，默认 100 */
  removeRetryDelayMs?: number;
  /** 睡眠函数；测试注入以加速重试路径 */
  sleep?: (ms: number) => Promise<void>;
}

export interface CreateWorktreeInput {
  taskId: string;
  /** Workspace 注册表里的仓库名（落点末级目录名） */
  repoName: string;
  /** 注册表解析出的仓库绝对路径 */
  repoPath: string;
  /**
   * 任务分支起点（裁决点 7）：显式指定的分支/标签/commit。
   * 不指定则取仓库默认分支（origin/HEAD），解析不出来退回当前 HEAD。
   */
  base?: string;
  /** 清理档位，缺省 delete（带干净度准入，见 cleanup） */
  cleanupPolicy?: WorktreeCleanupPolicy;
}

export interface CreateWorktreeResult {
  record: TaskWorktreeRecord;
  /** true = 幂等复用（§八）：同 (taskId, repoName) 已存在且健康，没有新建第二条分支 */
  reused: boolean;
  /**
   * **实际用的 base**（显式值 / 'origin/xxx' / 'HEAD'）。不许静默——
   * 调用方必须把它写进事件与派单消息，Worker 与验收方都要知道自己站在哪个起点上。
   */
  base: string;
  baseCommit: string;
}

export interface CleanupWorktreeInput {
  taskId: string;
  repoName: string;
  /** 本次指定档位；缺省用台账里登记的那一档 */
  policy?: WorktreeCleanupPolicy;
  /** archive 档必填：打包留在任务目录（deliverables/worktree-archive/<repoName>/） */
  taskDir?: string;
}

export interface CleanupWorktreeResult {
  record: TaskWorktreeRecord;
  /** **实际执行**的档位——可能与请求不同（脏工作区自动降级 keep） */
  policy: WorktreeCleanupPolicy;
  /** true = 降级了；原因在 downgradeReason，事件由调用方照它写 */
  downgraded: boolean;
  downgradeReason: string | null;
  /** worktree 本体是否已移除 */
  removed: boolean;
  /** archive 档的打包落点；其余为 null */
  archivePath: string | null;
}

const defaultSleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

const errorMessage = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

export class WorktreeService {
  private readonly store: TaskWorktreeStore;
  private readonly git: GitOptions;

  constructor(private readonly options: WorktreeServiceOptions) {
    this.store = new TaskWorktreeStore(options.db);
    this.git = {
      ...(options.command !== undefined ? { command: options.command } : {}),
      ...(options.env !== undefined ? { env: options.env } : {}),
    };
  }

  /**
   * 为任务开 worktree（或幂等复用已有的）。
   *
   * 顺序：探 git → 算落点 → 长度预算 → 台账查重（健康则复用）→ 预检仓库五种 →
   * 定 base → `git worktree add` → 落台账。每一步失败都给各自的中文错。
   */
  async create(input: CreateWorktreeInput): Promise<CreateWorktreeResult> {
    assertSafeSegment('taskId', input.taskId);
    assertSafeSegment('repoName', input.repoName);
    await requireGit(this.git);

    const root = path.resolve(this.options.worktreesRoot);
    const worktreePath = worktreePathFor(root, input.taskId, input.repoName);
    assertWithinWorktreesRoot(root, worktreePath);
    this.assertPathBudget(worktreePath);
    const branch = worktreeBranchName(input.taskId);

    // 幂等复用（§八）：同 (taskId, repoName) → 同路径同分支。
    // 已存在**且健康**才复用；不健康不许假装复用，也绝不 --force 重来。
    const existing = await this.store.get(input.taskId, input.repoName);
    if (existing !== null) {
      const samePath =
        this.normalizeForCompare(existing.worktreePath) === this.normalizeForCompare(worktreePath);
      if (!samePath) {
        throw new CoagentError(
          'conflict',
          `台账里任务 ${input.taskId} 在仓库 "${input.repoName}" 的 worktree 路径是 ` +
            `${existing.worktreePath}，与当前数据根推算的 ${worktreePath} 不一致。` +
            '数据根（COAGENTHUB_HOME）搬过家？请先按台账里的旧路径清理，再重试。',
          {
            details: {
              taskId: input.taskId,
              repoName: input.repoName,
              recorded: existing.worktreePath,
              computed: worktreePath,
            },
          },
        );
      }
      const health = await checkWorktreeHealth(input.repoPath, worktreePath, branch, this.git);
      if (health.healthy) {
        return { record: existing, reused: true, base: existing.baseCommit, baseCommit: existing.baseCommit };
      }
      throw new CoagentError(
        'conflict',
        `任务 ${input.taskId} 在仓库 "${input.repoName}" 已有 worktree 台账记录，但现场不健康：` +
          `${health.problems.join('；')}。幂等复用只在现场健康时成立——` +
          '请先对它跑一次 cleanup（清理幂等，会收拾悬挂登记），再重新创建。绝不 --force 覆盖。',
        { details: { taskId: input.taskId, repoName: input.repoName, problems: health.problems } },
      );
    }

    await preflightRepoForWorktree(input.repoPath, this.git);
    const { base, baseCommit } = await resolveBase(input.repoPath, input.base, this.git);

    if (fs.existsSync(worktreePath)) {
      throw new CoagentError(
        'conflict',
        `worktree 目标路径已存在：${worktreePath}，但台账里没有对应记录（孤儿现场）。` +
          '绝不 --force 覆盖——那里面可能是别的东西。请人工确认后删掉它，或查清它属于谁。',
        { details: { worktreePath } },
      );
    }

    fs.mkdirSync(path.dirname(worktreePath), { recursive: true });
    try {
      await runGit(
        ['-C', input.repoPath, 'worktree', 'add', '-b', branch, worktreePath, base],
        {
          ...this.git,
          timeoutMs: 120_000, // 大仓库检出不是毫秒级的事
          action: `为任务 ${input.taskId} 在仓库 "${input.repoName}" 创建 worktree`,
        },
      );
    } catch (error) {
      throw new CoagentError(
        'internal',
        `${errorMessage(error)}\n提示：若仓库里残留了分支 ${branch}（git 在建分支之后、` +
          '挂 worktree 之前失败会有这种半成品），人工 git branch -D 清掉，或修好后重试——' +
          '同 (taskId, repoName) 的重试走幂等复用。',
        { cause: error },
      );
    }

    const record = await this.store.create({
      taskId: input.taskId,
      repoName: input.repoName,
      repoPath: input.repoPath,
      worktreePath,
      branch,
      baseCommit,
      cleanupPolicy: input.cleanupPolicy ?? DEFAULT_CLEANUP_POLICY,
    });
    return { record, reused: false, base, baseCommit };
  }

  /**
   * 清理一个 worktree（§十三边界条件 7、§十二.9）。
   *
   * - 必须走 `git worktree remove`；目录已被外部删掉则补 `git worktree prune`
   *   清悬挂登记；"目录已不存在"不算失败（幂等）；
   * - Windows 文件占用重试（removeAttempts × removeRetryDelayMs，与
   *   tasks/directory.ts 的 `{ force: true, maxRetries: 10 }` 同款纪律）；
   *   重试仍失败 → state 落 cleanup_failed + lastError，然后**抛错**——
   *   留下可见记录，不静默放弃；
   * - delete/archive 带干净度准入（裁决点 5/6）：`git status --porcelain` 不干净
   *   就自动降级 keep，返回值带上"降级了 + 为什么"，事件由调用方写；
   * - 已 removed/archived 的再调用直接返回现状（幂等）。
   */
  async cleanup(input: CleanupWorktreeInput): Promise<CleanupWorktreeResult> {
    assertSafeSegment('taskId', input.taskId);
    assertSafeSegment('repoName', input.repoName);
    await requireGit(this.git);

    const row = await this.store.get(input.taskId, input.repoName);
    if (row === null) {
      throw new CoagentError(
        'not_found',
        `worktree 台账里没有任务 ${input.taskId} 在仓库 "${input.repoName}" 的记录，无可清理。`,
        { details: { taskId: input.taskId, repoName: input.repoName } },
      );
    }
    if (row.state === 'removed' || row.state === 'archived') {
      return {
        record: row,
        policy: row.cleanupPolicy,
        downgraded: false,
        downgradeReason: null,
        removed: true,
        archivePath: null,
      };
    }

    // rm 永不出数据根：不管这次清不清，台账里的路径先过这道不可绕过的检查
    const target = assertWithinWorktreesRoot(this.options.worktreesRoot, row.worktreePath);

    const policy = input.policy ?? row.cleanupPolicy;
    const headCommit = await this.branchHead(row);

    if (policy === 'keep') {
      const record = await this.store.update(input.taskId, input.repoName, {
        state: 'kept',
        headCommit,
        cleanupPolicy: policy,
      });
      return { record, policy: 'keep', downgraded: false, downgradeReason: null, removed: false, archivePath: null };
    }

    // delete / archive 的干净度准入（裁决点 5/6）：脏 → 自动降级 keep 并如实记录。
    // 门槛只在"git 还认这个 worktree"时才有意义：登记已消失（半删/外部破坏）或
    // 目录已不存在的现场，剩下的是收尸而不是验收，直接往下走。
    if (
      fs.existsSync(target) &&
      fs.existsSync(row.repoPath) &&
      (await isWorktreeRegistered(row.repoPath, target, this.git))
    ) {
      const cleanliness = await checkWorktreeCleanliness(target, this.git);
      if (!cleanliness.clean) {
        const reason = `工作区不干净，${policy} 自动降级为 keep：${cleanliness.detail}`;
        const record = await this.store.update(input.taskId, input.repoName, {
          state: 'kept',
          headCommit,
          cleanupPolicy: policy,
          cleanupNote: reason,
        });
        return { record, policy: 'keep', downgraded: true, downgradeReason: reason, removed: false, archivePath: null };
      }
    }

    let archivePath: string | null = null;
    if (policy === 'archive') {
      if (input.taskDir === undefined || input.taskDir.trim() === '') {
        throw new CoagentError(
          'invalid_request',
          'archive 档需要 taskDir（打包留在任务目录）。请给任务的目录路径。',
          { details: { taskId: input.taskId, repoName: input.repoName } },
        );
      }
      // 形态从简（设计 §十四裁决点 5）：不做 zip/tgz，复制 .git 元数据除外的
      // 文件树进 deliverables/。留证不靠 git——要分支历史的话分支还在源仓库里。
      archivePath = path.join(input.taskDir, 'deliverables', 'worktree-archive', input.repoName);
      if (fs.existsSync(archivePath)) {
        throw new CoagentError(
          'conflict',
          `归档落点已存在：${archivePath}。不覆盖旧留证——请先人工处理它。`,
          { details: { archivePath } },
        );
      }
      if (fs.existsSync(target)) {
        fs.cpSync(target, archivePath, {
          recursive: true,
          filter: (source) => path.basename(source) !== '.git',
        });
      }
    }

    try {
      await this.removeWorktree(row, target);
    } catch (error) {
      const message = errorMessage(error);
      const attempts = this.options.removeAttempts ?? 10;
      await this.store.update(input.taskId, input.repoName, {
        state: 'cleanup_failed',
        headCommit,
        cleanupPolicy: policy,
        lastError: message,
      });
      throw new CoagentError(
        'internal',
        `清理 worktree 失败（已重试 ${attempts} 次）：${target}。原因：${message}。` +
          '台账已记录 cleanup_failed——这不是静默放弃；解除占用后重跑 cleanup 会接着清。',
        { details: { worktreePath: target, attempts, lastError: message }, cause: error },
      );
    }

    // 任务级外壳目录（<worktrees根>/<taskId>/）空了就顺手收掉；跨仓库任务里
    // 还有其他现场时 rmdir 会失败，随它去。
    const shell = path.dirname(target);
    if (shell !== path.resolve(this.options.worktreesRoot) && fs.existsSync(shell)) {
      try {
        fs.rmdirSync(shell);
      } catch {
        /* 非空：同任务的别的仓库现场还在 */
      }
    }

    const record = await this.store.update(input.taskId, input.repoName, {
      state: policy === 'archive' ? 'archived' : 'removed',
      headCommit,
      cleanupPolicy: policy,
      cleanupNote:
        policy === 'archive' ? `已打包到 ${archivePath}（不含 .git 元数据），worktree 本体已移除` : null,
      lastError: null,
    });
    return { record, policy, downgraded: false, downgradeReason: null, removed: true, archivePath };
  }

  /**
   * 移除 worktree 本体。
   *
   * 四条路：目录已被外部删掉 → 补 prune 清悬挂登记（"目录已不存在"不算失败）；
   * 源仓库整个没了 → 登记已随仓库消失，直接 rm 自己数据根内的副本（"三件事"
   * 纪律的唯一例外，见 git.ts 头注）；git 侧登记已不在（半删态：上一次 remove
   * 删完登记、删文件途中被 Windows 占用打断——登记是 git 的真相，它说不是
   * worktree 了，剩下的就是一堆文件）→ rm + prune 收尸；其余走
   * `git worktree remove`，失败按 Windows 文件占用重试。
   */
  private async removeWorktree(row: TaskWorktreeRecord, target: string): Promise<void> {
    const prune = async (): Promise<void> => {
      await runGit(['-C', row.repoPath, 'worktree', 'prune'], {
        ...this.git,
        action: '清理源仓库里的悬挂 worktree 登记（prune）',
      });
    };
    const rmLeftover = (): void => {
      assertWithinWorktreesRoot(this.options.worktreesRoot, target);
      fs.rmSync(target, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    };

    if (!fs.existsSync(target)) {
      if (fs.existsSync(row.repoPath)) await prune();
      return;
    }
    if (!fs.existsSync(row.repoPath)) {
      rmLeftover();
      return;
    }
    if (!(await isWorktreeRegistered(row.repoPath, target, this.git))) {
      rmLeftover();
      await prune();
      return;
    }

    const attempts = this.options.removeAttempts ?? 10;
    const delayMs = this.options.removeRetryDelayMs ?? 100;
    const sleep = this.options.sleep ?? defaultSleep;
    let lastError: unknown;
    for (let attempt = 1; attempt <= attempts; attempt++) {
      try {
        await runGit(['-C', row.repoPath, 'worktree', 'remove', target], {
          ...this.git,
          action: '移除 worktree（git worktree remove）',
        });
        return;
      } catch (error) {
        lastError = error;
        if (!fs.existsSync(target)) {
          // 移除成了但收尾报错（少见）：补 prune，不把它当失败
          await prune();
          return;
        }
        if (!(await isWorktreeRegistered(row.repoPath, target, this.git))) {
          // 半删态：登记已被这次 remove 清掉、文件删到一半被占用打断。
          // 再喊 git remove 只会得到 "not a working tree"——剩下的归 rm。
          rmLeftover();
          await prune();
          return;
        }
        await sleep(delayMs);
      }
    }
    throw lastError instanceof Error ? lastError : new Error(errorMessage(lastError));
  }

  /**
   * submit 阶段的干净度检查（设计 §七"提交干净度"），走本服务的 git
   * command/env 注入。任务域不该直调 git.ts 的默认 git——"submit 用默认
   * git、cleanup 用注入 git"这种两半判定迟早分叉。
   */
  async checkCleanliness(worktreePath: string): Promise<WorktreeCleanliness> {
    return checkWorktreeCleanliness(worktreePath, this.git);
  }

  /**
   * 一个任务的全部 worktree 台账记录（28 号票三档：任务检查器只读面）。
   *
   * 只是把内部台账透出去——REST 层要按它答"这个任务有哪些现场"，
   * 而 store 是本服务的私有构件，不该让 API 层自己 new 一个第二实例。
   */
  async listByTask(taskId: string): Promise<TaskWorktreeRecord[]> {
    return this.store.listByTask(taskId);
  }

  /**
   * 差异清单（28 号票三档）。与 {@link WorktreeService.checkCleanliness} 同款形状：
   * 收 worktreePath/baseCommit 而不是自查台账——查台账、判 state 的责任在调用方
   * （API 层要按查询结果给 404/409 各自的话），这里只负责用**注入的 git**现算。
   */
  async diffSummary(input: { worktreePath: string; baseCommit: string }): Promise<WorktreeDiffSummary> {
    await requireGit(this.git);
    return diffWorktreeSummary(input.worktreePath, input.baseCommit, this.git);
  }

  /** 单文件 patch（28 号票三档）。超 {@link DIFF_PATCH_MAX_BYTES} 截断并如实标注。 */
  async diffPatch(input: {
    worktreePath: string;
    baseCommit: string;
    file: string;
  }): Promise<{ patch: string; truncated: boolean }> {
    await requireGit(this.git);
    const patch = await diffWorktreeFile(input.worktreePath, input.baseCommit, input.file, this.git);
    if (Buffer.byteLength(patch, 'utf8') <= DIFF_PATCH_MAX_BYTES) {
      return { patch, truncated: false };
    }
    // 按字节截：截点可能切在多字节字符中间，尾部出一个替换符——truncated:true
    // 本来就是"给你看个头"的语义，完整内容请到现场用 git 看。
    return {
      patch: Buffer.from(patch, 'utf8').subarray(0, DIFF_PATCH_MAX_BYTES).toString('utf8'),
      truncated: true,
    };
  }

  /**
   * 改派移交前的健康复核（设计 §八：换 Worker 要先确认旧 worktree 没被别的
   * 进程占着再移交——的最小如实版本）。复核的是"目录在、源仓库登记在、任务
   * 分支在"三条；进程占用本身在 Windows 上没有可靠只读判据，不在本方法范围
   * （见票文件已知限制）。台账无行 = 不健康，问题里如实说。
   */
  async checkHealth(input: {
    taskId: string;
    repoName: string;
  }): Promise<{ healthy: boolean; problems: string[] }> {
    const row = await this.store.get(input.taskId, input.repoName);
    if (row === null) {
      return {
        healthy: false,
        problems: [`台账里没有任务 ${input.taskId} 在仓库 "${input.repoName}" 的记录`],
      };
    }
    return checkWorktreeHealth(row.repoPath, row.worktreePath, row.branch, this.git);
  }

  /** 任务分支当前的头；分支/仓库没了就 null——清理不该因此失败。 */
  private async branchHead(row: TaskWorktreeRecord): Promise<string | null> {    if (!fs.existsSync(row.repoPath)) return null;
    try {
      const result = await execCli({
        command: this.git.command ?? 'git',
        args: ['-C', row.repoPath, 'rev-parse', '--verify', '--quiet', `refs/heads/${row.branch}`],
        env: (this.git.env ?? process.env) as NodeJS.ProcessEnv,
      });
      return result.code === 0 && result.stdout.trim() !== '' ? result.stdout.trim() : null;
    } catch {
      return null;
    }
  }

  /**
   * Windows 路径长度预算（§六、§十三边界条件 6）。
   *
   * worktree 里躺着整个仓库的工作副本，落点路径 + 仓库内典型深度余量撞 MAX_PATH
   * 的话 git 会在检出到一半时抛一串英文。在建之前算一次，超了给中文错。
   */
  private assertPathBudget(worktreePath: string): void {
    const platform = this.options.platform ?? process.platform;
    const limit = this.options.pathLengthLimit ?? (platform === 'win32' ? 260 : 4096);
    const allowance = this.options.repoDepthAllowance ?? 150;
    const estimate = worktreePath.length + allowance;
    if (estimate <= limit) return;
    throw new CoagentError(
      'precondition_failed',
      `worktree 路径长度预算超支：落点 ${worktreePath} 本身 ${worktreePath.length} 字符，` +
        `加仓库内典型深度余量 ${allowance} 字符，估算 ${estimate}，超过上限 ${limit}` +
        (platform === 'win32' ? '（Windows MAX_PATH）' : '') +
        '。现在拦下是为了不让 git 在检出到一半时抛英文错。' +
        '请缩短仓库名、把数据根（COAGENTHUB_HOME）移到更浅的位置，或启用系统长路径支持。',
      {
        details: {
          worktreePath,
          pathLength: worktreePath.length,
          allowance,
          estimate,
          limit,
          platform,
        },
      },
    );
  }

  private normalizeForCompare(value: string): string {
    const resolved = path.resolve(value);
    return (this.options.platform ?? process.platform) === 'win32' ? resolved.toLowerCase() : resolved;
  }
}
