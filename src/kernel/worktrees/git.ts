import fs from 'node:fs';
import path from 'node:path';
import { CoagentError } from '../../shared/errors.js';
import { execCli, resolveExecutable } from '../adapters/spawn.js';

/**
 * worktree 服务对 git 的全部调用（07 号票；设计文档 07 §五结论 4、§十三）。
 *
 * ## 平台在用户仓库里只做三件事（§十三边界条件 8，不可谈判）
 *
 *   1. `git worktree add`      —— 开现场（连带创建 coagent/task/<taskId> 分支）；
 *   2. `git worktree remove|prune` —— 收现场；
 *   3. worktree 内的只读状态查询（status --porcelain / rev-parse / worktree list /
 *      diff 对基线，28 号票三档的检查器只读面走的就是最后这条）。
 *
 * 此外一律只读。**绝不 --force**，绝不动用户的 HEAD / 当前分支 / stash / config /
 * 远端，绝不替用户合并或提交（v1 合并留在人的手上，裁决点 9）。
 * rm 兜底只发生在两种"git 侧登记已经没了"的情形（详见 service.ts 的 removeWorktree）：
 * 源仓库被用户整个删掉（登记随仓库消失），以及 remove 删完登记、删文件途中被
 * Windows 占用打断的半删态——两者剩下的都只是平台自己数据根内的文件，
 * 都不再触碰用户仓库。
 *
 * ## git 二进制：先探再用（§十三边界条件 4）
 *
 * 与 CLI 适配器的 probe() 同款纪律：probe 通过前一条 git 子进程都不起，
 * 不假设 PATH 里有；probe 失败给中文错，且文案说清影响面——
 * 编码任务需要 git，非编码任务不受影响。
 */

export interface GitOptions {
  /** git 命令名/路径，默认 'git' */
  command?: string;
  /** 进程环境（PATH 从这里来），默认 process.env */
  env?: NodeJS.ProcessEnv;
}

export interface GitProbe {
  available: boolean;
  version: string | null;
  /** 不可用时的中文原因（已含"编码任务需要 git，非编码任务不受影响"的影响面说明） */
  reason: string | null;
}

const errorMessage = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

/**
 * 探测 git 可用性。只跑 `git --version`，绝不做任何仓库操作。
 *
 * 不缓存结果：git 可装可卸，而"装了但还报没有"与"卸了却假装能用"都是
 * 最难查的一类假相——每次现探，一次 `--version` 的代价可以忽略。
 */
export async function probeGit(options: GitOptions = {}): Promise<GitProbe> {
  const command = options.command ?? 'git';
  const env = options.env ?? process.env;
  const impact =
    '编码任务需要 git 来创建与清理 worktree；非编码任务不受影响——' +
    '只有要把现场落到注册仓库的任务会用到它。';
  if (resolveExecutable(command, env as NodeJS.ProcessEnv) === null) {
    return {
      available: false,
      version: null,
      reason:
        `找不到可执行文件 "${command}"（git 未安装或不在 PATH 上）。${impact}` +
        '请先安装 git 并确认它在守护进程的 PATH 里。',
    };
  }
  try {
    const result = await execCli({
      command,
      args: ['--version'],
      env: env as NodeJS.ProcessEnv,
    });
    if (result.code !== 0) {
      return {
        available: false,
        version: null,
        reason:
          `"${command} --version" 退出码 ${result.code}（${result.stderr.trim() || '无输出'}）。${impact}`,
      };
    }
    const match = /git version (\S+)/.exec(result.stdout);
    return { available: true, version: match?.[1] ?? result.stdout.trim(), reason: null };
  } catch (error) {
    return {
      available: false,
      version: null,
      reason: `探测 git 失败：${errorMessage(error)}。${impact}`,
    };
  }
}

/** probe 未过就抛 precondition_failed——先探再用的执法点。 */
export async function requireGit(options: GitOptions = {}): Promise<string> {
  const probe = await probeGit(options);
  if (!probe.available) {
    throw new CoagentError('precondition_failed', probe.reason ?? 'git 不可用。', {
      details: { command: options.command ?? 'git' },
    });
  }
  return probe.version ?? 'unknown';
}

/**
 * 跑一条 git 子命令，非零退出转成带 stderr 摘要的中文错。
 *
 * git 的英文报错原样裹进来没问题（它是指给会 git 的人看的细节），
 * 但**谁先开口**必须是中文——"建 worktree 失败"这个事实不许让用户从
 * 一串英文 fatal 里自己猜。
 */
export async function runGit(
  args: string[],
  options: GitOptions & { cwd?: string; timeoutMs?: number; action: string },
): Promise<string> {
  try {
    const result = await execCli({
      command: options.command ?? 'git',
      args,
      env: (options.env ?? process.env) as NodeJS.ProcessEnv,
      ...(options.cwd !== undefined ? { cwd: options.cwd } : {}),
      ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
    });
    if (result.code !== 0) {
      throw new CoagentError(
        'internal',
        `${options.action}失败：git ${args.slice(0, 3).join(' ')} … 退出码 ${result.code}。` +
          (result.stderr.trim() !== '' ? `git 说：${result.stderr.trim()}` : 'git 没有给出更多信息。'),
        {
          details: {
            args,
            exitCode: result.code,
            stderr: result.stderr.trim(),
          },
        },
      );
    }
    return result.stdout.trim();
  } catch (error) {
    if (error instanceof CoagentError) throw error;
    throw new CoagentError('internal', `${options.action}失败：${errorMessage(error)}`, {
      details: { args },
      cause: error,
    });
  }
}

/**
 * 建 worktree 之前的逐种预检（设计 §五结论 4 的兑现）。
 *
 * 注册路径不存在在**注册时**不算校验失败（模板可以先分发、仓库后克隆），
 * 到这里才硬失败。五种情形各有各的错，因为它们各自指向完全不同的下一步动作：
 */
export async function preflightRepoForWorktree(
  repoPath: string,
  options: GitOptions = {},
): Promise<void> {
  // 1. 注册路径不存在
  if (!fs.existsSync(repoPath)) {
    throw new CoagentError(
      'precondition_failed',
      `注册仓库路径不存在：${repoPath}。注册时不校验存在性（仓库可能还没克隆），` +
        '建 worktree 这一步才硬失败。请先把仓库克隆到该路径，或修正注册表里的 path。',
      { details: { repoPath, check: 'exists' } },
    );
  }

  // 2. 不是 git 仓库
  const gitDirResult = await execCli({
    command: options.command ?? 'git',
    args: ['-C', repoPath, 'rev-parse', '--absolute-git-dir'],
    env: (options.env ?? process.env) as NodeJS.ProcessEnv,
  });
  if (gitDirResult.code !== 0) {
    throw new CoagentError(
      'precondition_failed',
      `注册仓库路径 ${repoPath} 不是一个 git 仓库。worktree 只能从 git 仓库开出；` +
        '请确认该路径指向一个仓库的工作副本（或修正注册表里的 path）。',
      { details: { repoPath, check: 'is_git_repo', stderr: gitDirResult.stderr.trim() } },
    );
  }
  const gitDir = gitDirResult.stdout.trim();

  // 3. rebase / merge 中途：此时仓库自己就是个悬而未决的现场，不该再开出一个来
  const rebaseMerge = path.join(gitDir, 'rebase-merge');
  const rebaseApply = path.join(gitDir, 'rebase-apply');
  const mergeHead = path.join(gitDir, 'MERGE_HEAD');
  if (fs.existsSync(rebaseMerge) || fs.existsSync(rebaseApply) || fs.existsSync(mergeHead)) {
    const kind = fs.existsSync(mergeHead) ? 'merge' : 'rebase';
    const marker = fs.existsSync(mergeHead)
      ? mergeHead
      : fs.existsSync(rebaseMerge)
        ? rebaseMerge
        : rebaseApply;
    throw new CoagentError(
      'conflict',
      `仓库 ${repoPath} 正停在 ${kind} 中途（存在 ${marker}）。` +
        `请先 git ${kind} --continue 或 git ${kind} --abort 把它收尾，再派编码任务——` +
        '在悬而未决的仓库上开 worktree，等于把没收尾的状态带进任务现场。',
      { details: { repoPath, check: 'mid_operation', marker } },
    );
  }

  // 4. bare 仓库：登记的工作仓库应该是常规克隆，bare 多半是注册路径指错了
  const bareResult = await runGit(['-C', repoPath, 'rev-parse', '--is-bare-repository'], {
    ...options,
    action: '预检仓库（is-bare-repository）',
  });
  if (bareResult === 'true') {
    throw new CoagentError(
      'precondition_failed',
      `注册仓库路径 ${repoPath} 是一个裸仓库（bare），没有工作副本，平台不为它开 worktree。` +
        '请确认注册表里的 path 指向仓库的常规克隆，而不是镜像/裸仓库。',
      { details: { repoPath, check: 'bare' } },
    );
  }

  // 5. 一个提交都没有：没有 base 可站
  const headResult = await execCli({
    command: options.command ?? 'git',
    args: ['-C', repoPath, 'rev-parse', '--verify', '--quiet', 'HEAD^{commit}'],
    env: (options.env ?? process.env) as NodeJS.ProcessEnv,
  });
  if (headResult.code !== 0) {
    throw new CoagentError(
      'precondition_failed',
      `仓库 ${repoPath} 还没有任何提交，任务分支没有可作为起点的 base。` +
        '请先在仓库里完成第一个提交，再派编码任务。',
      { details: { repoPath, check: 'has_commits' } },
    );
  }
}

/**
 * 决定任务分支的 base（裁决点 7）。
 *
 * 显式指定 → 用它（解析不出提交即报错，不许静默换成别的）；
 * 不指定 → 仓库默认分支（origin/HEAD）；解析不出来 → 退回当前 HEAD。
 * 返回值里的 base/baseCommit 是**实际用的**那个，调用方必须写进事件与派单消息。
 */
export async function resolveBase(
  repoPath: string,
  explicitBase: string | undefined,
  options: GitOptions = {},
): Promise<{ base: string; baseCommit: string }> {
  if (explicitBase !== undefined && explicitBase.trim() !== '') {
    const base = explicitBase.trim();
    const resolved = await execCli({
      command: options.command ?? 'git',
      args: ['-C', repoPath, 'rev-parse', '--verify', '--quiet', `${base}^{commit}`],
      env: (options.env ?? process.env) as NodeJS.ProcessEnv,
    });
    if (resolved.code !== 0) {
      throw new CoagentError(
        'invalid_request',
        `指定的 base "${base}" 在仓库 ${repoPath} 里解析不到一个提交。` +
          'base 是任务分支的起点，猜一个顶替它的后果是 Worker 站在错误的代码上干活——' +
          '请给出一个存在的分支、标签或 commit。',
        { details: { repoPath, base } },
      );
    }
    return { base, baseCommit: resolved.stdout.trim() };
  }

  const originHead = await execCli({
    command: options.command ?? 'git',
    args: ['-C', repoPath, 'symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD'],
    env: (options.env ?? process.env) as NodeJS.ProcessEnv,
  });
  const base =
    originHead.code === 0 && originHead.stdout.trim() !== '' ? originHead.stdout.trim() : 'HEAD';
  const baseCommit = await runGit(['-C', repoPath, 'rev-parse', `${base}^{commit}`], {
    ...options,
    action: '解析任务分支的 base',
  });
  return { base, baseCommit };
}

export interface WorktreeCleanliness {
  clean: boolean;
  /** 脏的时候是人可读的原因（交给事件与降级记录原样引用） */
  detail: string;
  /**
   * true = 这次**没能得出结论**（目录不在 / git status 跑不动），clean 只是按保守
   * 取了 false。清理链路把两者同样当"不许删"，但检查器 API（28 号票三档）必须
   * 区分——"脏"与"查不了"指向完全不同的下一步动作，混报会让人去找不存在的改动。
   */
  indeterminate: boolean;
}

/**
 * worktree 干净度检查（设计 §七"提交干净度"）。
 *
 * **单独导出**：submit_task 阶段要用它（检查、如实记、影响清理档、但不阻断提交）。
 * 只读 `git status --porcelain`——未跟踪文件也算脏：没进分支的东西就不是交付物。
 */
export async function checkWorktreeCleanliness(
  worktreePath: string,
  options: GitOptions = {},
): Promise<WorktreeCleanliness> {
  if (!fs.existsSync(worktreePath)) {
    return { clean: false, detail: `worktree 目录不存在：${worktreePath}`, indeterminate: true };
  }
  const result = await execCli({
    command: options.command ?? 'git',
    args: ['-C', worktreePath, 'status', '--porcelain'],
    env: (options.env ?? process.env) as NodeJS.ProcessEnv,
  });
  if (result.code !== 0) {
    return {
      clean: false,
      detail: `无法读取 worktree 状态（git status 退出码 ${result.code}）：${result.stderr.trim()}`,
      indeterminate: true,
    };
  }
  if (result.stdout.trim() === '') return { clean: true, detail: '', indeterminate: false };
  const lines = result.stdout.trim().split('\n');
  return {
    clean: false,
    detail: `工作区有 ${lines.length} 处未提交改动（含未跟踪文件），例如：${lines.slice(0, 3).join('；')}`,
    indeterminate: false,
  };
}

// ---------------------------------------------------------------------------
// 检查器只读面：worktree 对基线的差异（28 号票三档）
// ---------------------------------------------------------------------------

/** 差异清单里的一个文件。'A'/'M'/'D' 之外的字母（如类型变更 T）折进 'M'。 */
export interface WorktreeDiffFileChange {
  path: string;
  status: 'A' | 'M' | 'D';
  /** 二进制文件 numstat 给不出行数 → null */
  additions: number | null;
  deletions: number | null;
}

export interface WorktreeDiffSummary {
  files: WorktreeDiffFileChange[];
  totalAdditions: number;
  totalDeletions: number;
}

/**
 * 差异统一取**工作树对基线**（`git diff <baseCommit>`，不带 --cached / 两点提交区间）：
 * 含未提交变更——检查器回答的是"Agent 此刻改了什么"，而 Worker 干到一半时改动
 * 就躺在工作区里，只看提交等于对人谎报"还没动"。
 *
 * `--no-renames`：改名拆成 D+A 两行，status 集合收敛在 'A'|'M'|'D' 三个值上，
 * GUI 不必解析 `R087\t旧\t新` 这种三列形态。`core.quotepath=false`：中文文件名
 * 原样输出，不转成 `"\346\226\207"` 八进制转义。两者都是只读开关。
 */
export async function diffWorktreeSummary(
  worktreePath: string,
  baseCommit: string,
  options: GitOptions = {},
): Promise<WorktreeDiffSummary> {
  const common = ['-c', 'core.quotepath=false', '-C', worktreePath, 'diff', '--no-renames'];
  const action = '读取 worktree 差异清单';
  // numstat（行数）与 name-status（A/M/D）各跑一次再按路径合并：git 没有一个
  // 单次输出两者的 porcelain 格式。两次之间工作区可能被 Worker 改动，合并时
  // 以 numstat 的文件集为准，status 缺席的按 'M' 兜底（只可能是竞态窗口里的新变化）。
  const [numstat, nameStatus] = [
    await runGit([...common, '--numstat', baseCommit], { ...options, action }),
    await runGit([...common, '--name-status', baseCommit], { ...options, action }),
  ];

  const statusByPath = new Map<string, 'A' | 'M' | 'D'>();
  for (const line of nameStatus.split('\n')) {
    if (line.trim() === '') continue;
    const tab = line.indexOf('\t');
    if (tab === -1) continue;
    const letter = line.slice(0, tab).trim().charAt(0);
    const filePath = line.slice(tab + 1).trim();
    statusByPath.set(filePath, letter === 'A' || letter === 'D' ? letter : 'M');
  }

  const files: WorktreeDiffFileChange[] = [];
  let totalAdditions = 0;
  let totalDeletions = 0;
  for (const line of numstat.split('\n')) {
    if (line.trim() === '') continue;
    const [added, deleted, ...rest] = line.split('\t');
    const filePath = rest.join('\t').trim();
    if (filePath === '' || added === undefined || deleted === undefined) continue;
    const additions = added.trim() === '-' ? null : Number(added);
    const deletions = deleted.trim() === '-' ? null : Number(deleted);
    if (additions !== null) totalAdditions += additions;
    if (deletions !== null) totalDeletions += deletions;
    files.push({
      path: filePath,
      status: statusByPath.get(filePath) ?? 'M',
      additions,
      deletions,
    });
  }
  return { files, totalAdditions, totalDeletions };
}

/**
 * 单文件 patch（同上：工作树对基线、不解释改名）。
 *
 * file 原样跟在 `--` 之后——git 在 `--` 后不再解释任何参数，路径逃逸在这里
 * 不成立（顶多 diff 出空结果）；"以 - 开头"的参数注入由 API 边界的 schema 拦，
 * 见 api/schemas.ts 的 worktreeDiffQuerySchema。
 */
export async function diffWorktreeFile(
  worktreePath: string,
  baseCommit: string,
  file: string,
  options: GitOptions = {},
): Promise<string> {
  return runGit(
    ['-c', 'core.quotepath=false', '-C', worktreePath, 'diff', '--no-renames', baseCommit, '--', file],
    { ...options, action: `读取文件 ${file} 的差异` },
  );
}

/**
 * 源仓库的 worktree 登记里有没有这个路径。
 *
 * 登记是 git 侧的真相：登记没了，剩下的目录就只是一堆文件（发生在
 * `git worktree remove` 删完登记、删文件途中失败的"半删"态，Windows 文件占用
 * 会造出这种现场），此时清理该走 rm 兜底而不是再喊 git remove。
 */
export async function isWorktreeRegistered(
  repoPath: string,
  worktreePath: string,
  options: GitOptions = {},
): Promise<boolean> {
  const list = await execCli({
    command: options.command ?? 'git',
    args: ['-C', repoPath, 'worktree', 'list', '--porcelain'],
    env: (options.env ?? process.env) as NodeJS.ProcessEnv,
  });
  if (list.code !== 0) return false;
  const normalize = (value: string): string =>
    process.platform === 'win32' ? path.resolve(value).toLowerCase() : path.resolve(value);
  const wanted = normalize(worktreePath);
  return list.stdout
    .split('\n')
    .filter((line) => line.startsWith('worktree '))
    .map((line) => normalize(line.slice('worktree '.length).trim()))
    .includes(wanted);
}

/**
 * 幂等复用的健康检查（§八）：已存在**且健康**才复用，不健康不许假装复用。
 *
 * 健康的三条判据：目录在、源仓库的 worktree 登记里有它、任务分支还在。
 */
export async function checkWorktreeHealth(
  repoPath: string,
  worktreePath: string,
  branch: string,
  options: GitOptions = {},
): Promise<{ healthy: boolean; problems: string[] }> {
  const problems: string[] = [];
  if (!fs.existsSync(worktreePath)) {
    problems.push(`目录不存在：${worktreePath}`);
  }
  if (fs.existsSync(repoPath)) {
    if (!(await isWorktreeRegistered(repoPath, worktreePath, options))) {
      problems.push('源仓库的 worktree 登记里没有它（git worktree list）');
    }
    const branchRef = await execCli({
      command: options.command ?? 'git',
      args: ['-C', repoPath, 'rev-parse', '--verify', '--quiet', `refs/heads/${branch}`],
      env: (options.env ?? process.env) as NodeJS.ProcessEnv,
    });
    if (branchRef.code !== 0) problems.push(`任务分支 ${branch} 已不存在`);
  } else {
    problems.push(`源仓库路径已不存在：${repoPath}`);
  }
  return { healthy: problems.length === 0, problems };
}
