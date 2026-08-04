import fs from 'node:fs';
import path from 'node:path';
import { CoagentError } from '../../shared/errors.js';
import { parseResultDocument, renderResultTemplate, type ParsedResultDocument } from './result-document.js';

/**
 * 任务目录协议（SPEC §8.2）。
 *
 * ```text
 * <task-dir>/
 * ├── spec.md          # 需求/约束/验收标准 —— 派单方所有
 * ├── input/           # 可选基线输入   —— 派单方所有
 * ├── plan.md          # 执行计划       —— Worker 所有（协议义务）
 * ├── progress/        # 过程记录       —— Worker 所有（协议义务）
 * ├── result.md        # 结构化结果     —— Worker 所有
 * ├── deliverables/    # 报告类交付物
 * ├── workspace/       # 非编码任务的工作区
 * └── worktree.md      # 编码现场清单   —— 内核所有的只读投影（07 号票）
 * ```
 *
 * 骨架**一次建全**，不搞"用到再建"：Worker 找不到 progress/ 时会自己挑个位置放，
 * 每个 Worker 挑的还不一样，于是所有权执法（09 号票的观察者）与离线审读都失去落点。
 *
 * 所有权是**约定 + 观察者警告**，不是文件系统权限（SPEC §8.2）：规则写进平台协议层
 * 提示词（见 kernel/prompts/protocol.ts），越权写只发警告事件、不阻止。
 *
 * worktree.md 是双联的目录侧（设计 07 §七）：DB 台账（task_worktrees）是真相源，
 * 这份文件是**内核唯一写者的只读投影**——Worker 靠读文件干活，派单消息会被冲出
 * 上下文窗口，文件不会。Worker 改它 = 越权写，与 spec.md 同款口径。
 * 内核在建完 worktree 后重写它（{@link writeWorktreeProjection}）。
 */

/** 骨架条目全集。新增条目必须同时更新平台协议层提示词，否则 Worker 不知道它存在。 */
export const TASK_DIR_ENTRIES = [
  'spec.md',
  'input',
  'plan.md',
  'progress',
  'result.md',
  'deliverables',
  'workspace',
  'worktree.md',
] as const;

export interface TaskDirLayout {
  root: string;
  spec: string;
  input: string;
  plan: string;
  progress: string;
  result: string;
  deliverables: string;
  workspace: string;
  /** 编码现场清单（内核所有的只读投影，07 号票） */
  worktree: string;
}

/** 任务目录内各条目的绝对路径。**别处不要再 path.join 拼这些名字。** */
export function taskDirLayout(dir: string): TaskDirLayout {
  return {
    root: dir,
    spec: path.join(dir, 'spec.md'),
    input: path.join(dir, 'input'),
    plan: path.join(dir, 'plan.md'),
    progress: path.join(dir, 'progress'),
    result: path.join(dir, 'result.md'),
    deliverables: path.join(dir, 'deliverables'),
    workspace: path.join(dir, 'workspace'),
    worktree: path.join(dir, 'worktree.md'),
  };
}

export interface CreateTaskDirectoryInput {
  title: string;
  /** 派单方给的需求正文，原样落进 spec.md 的正文区 */
  spec: string;
  /** 谁派的单，写进 spec.md 抬头供离线审读 */
  delegatedBy?: string;
  taskId?: string;
}

function renderSpec(input: CreateTaskDirectoryInput): string {
  return [
    `# ${input.title}`,
    '',
    '<!-- 本文件由派单方所有（SPEC §8.2）。Worker 不要改它——',
    '     有异议请用 send_message 说，改需求是派单方的事。 -->',
    ...(input.taskId ? [`<!-- 任务 id：${input.taskId} -->`] : []),
    ...(input.delegatedBy ? [`<!-- 派单方：${input.delegatedBy} -->`] : []),
    '',
    '## 需求',
    '',
    input.spec.trim(),
    '',
  ].join('\n');
}

function renderPlanTemplate(): string {
  return [
    '# 执行计划',
    '',
    '<!-- 本文件由 Worker 所有（SPEC §8.2），是协议义务：',
    '     开工前先在这里写下你打算怎么做，过程中随时重写。',
    '     它同时是崩溃恢复的依据——进程被重启时你要靠它接着干。 -->',
    '',
    '- [ ] 步骤一',
    '',
  ].join('\n');
}

const errorMessage = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

// ---------------------------------------------------------------------------
// worktree.md：编码现场清单（内核所有的只读投影，07 号票；设计 §七）
// ---------------------------------------------------------------------------

/** 投影里的一行现场。与 task_worktrees 台账的列一一对应（台账是真相源）。 */
export interface WorktreeProjectionEntry {
  /** Workspace 注册表里的仓库名 */
  repoName: string;
  /** 注册表解析出的仓库绝对路径 */
  repoPath: string;
  /** worktree 工作副本的绝对路径（Worker 在这里干活） */
  worktreePath: string;
  /** coagent/task/<taskId> */
  branch: string;
  /** 实际用的 base（显式值 / 'origin/xxx' / 'HEAD'） */
  base: string;
  baseCommit: string;
}

/**
 * 渲染 worktree.md。**措辞是陈述句不是祈使句**——它是给人与 Worker 读的事实清单，
 * 真正需要执法的纪律在平台协议层提示词里（设计 §七的措辞纪律）。
 */
export function renderWorktreeProjection(entries: readonly WorktreeProjectionEntry[]): string {
  const lines = [
    '# 编码现场（worktree）清单',
    '',
    '<!-- 本文件由内核所有（07 号票），是 task_worktrees 台账的只读投影。',
    '     Worker 不要改它——改它是越权写，与 spec.md 同款口径（SPEC §8.2）。',
    '     真相源是数据库台账；这里写的若与台账不一致，以台账为准。 -->',
    '',
  ];
  if (entries.length === 0) {
    lines.push('本任务没有编码现场（非编码任务，或派单时未声明目标仓库）。', '');
    return lines.join('\n');
  }
  for (const entry of entries) {
    lines.push(
      `## 仓库 ${entry.repoName}`,
      '',
      `- 仓库路径：${entry.repoPath}`,
      `- 工作副本（在这里干活）：${entry.worktreePath}`,
      `- 任务分支：${entry.branch}`,
      `- base：${entry.base}（${entry.baseCommit}）`,
      '',
    );
  }
  lines.push(
    '能被 git 追踪的改动一律提交到上面的任务分支；提交前若仓库根目录有',
    'CLAUDE.md / AGENTS.md，先读它再开工。',
    '',
  );
  return lines.join('\n');
}

/**
 * 写/重写 worktree.md。内核唯一写者：delegate 建完 worktree 后调一次；
 * 非编码任务保留骨架时写下的"没有编码现场"。
 */
export function writeWorktreeProjection(
  dir: string,
  entries: readonly WorktreeProjectionEntry[],
): void {
  fs.writeFileSync(taskDirLayout(dir).worktree, renderWorktreeProjection(entries), 'utf8');
}

/**
 * 幂等性刻意不做在这里：目录已存在一律报 `conflict`。
 *
 * 理由是这个函数只被 delegate 调用，而 delegate 每次都新造一个 task id，
 * 目录理应不存在。真撞上了说明 id 生成或回滚出了问题——那种时候"友好地复用"
 * 等于把两个任务的产出混进同一个目录，比直接报错糟糕得多。
 */
export function createTaskDirectory(dir: string, input: CreateTaskDirectoryInput): TaskDirLayout {
  const layout = taskDirLayout(dir);
  if (fs.existsSync(dir)) {
    throw new CoagentError('conflict', `任务目录已存在：${dir}`, { details: { dir } });
  }

  // 目标目录必须由这次调用排他创建。若先 existsSync、再 recursive mkdir，竞态中
  // 别的进程可能恰好创建同名目录；随后失败时我们就会误删别人的现场。
  fs.mkdirSync(path.dirname(dir), { recursive: true });
  let ownsDirectory = false;
  try {
    fs.mkdirSync(dir);
    ownsDirectory = true;
    for (const sub of [layout.input, layout.progress, layout.deliverables, layout.workspace]) {
      fs.mkdirSync(sub, { recursive: true });
    }
    fs.writeFileSync(layout.spec, renderSpec(input), 'utf8');
    fs.writeFileSync(layout.plan, renderPlanTemplate(), 'utf8');
    fs.writeFileSync(layout.result, renderResultTemplate(), 'utf8');
    // worktree.md 骨架先写"没有编码现场"；编码任务在 delegate 建完 worktree 后
    // 由 writeWorktreeProjection 重写——那一刻之前内核也不知道现场在哪。
    fs.writeFileSync(layout.worktree, renderWorktreeProjection([]), 'utf8');
    return layout;
  } catch (error) {
    let cleanupFailed = false;
    let cleanupError: unknown;
    if (ownsDirectory) {
      // 外层 TaskService 只有在本函数返回后才登记 undo；因此本函数必须收拾自己
      // 尚未返回的半成品。清理异常不能覆盖真正导致物化失败的原始错误。
      try {
        removeTaskDirectory(dir);
      } catch (caught) {
        cleanupFailed = true;
        cleanupError = caught;
      }
    }
    if (cleanupFailed) {
      const primaryMessage = errorMessage(error);
      const cleanupMessage = errorMessage(cleanupError);
      const partialDirectoryRetained = fs.existsSync(dir);
      throw new CoagentError(
        'internal',
        `任务目录物化失败，且清理半成品也失败；` +
          (partialDirectoryRetained
            ? `半成品目录仍保留：${dir}。`
            : `目录当前已不存在，但完整清理无法确认：${dir}。`) +
          `原始失败：${primaryMessage}；清理失败：${cleanupMessage}`,
        {
          details: {
            dir,
            primaryError: primaryMessage,
            cleanupError: cleanupMessage,
            partialDirectoryRetained,
            rolledBack: false,
          },
          cause: error,
        },
      );
    }
    if (
      !ownsDirectory &&
      error instanceof Error &&
      (error as NodeJS.ErrnoException).code === 'EEXIST'
    ) {
      throw new CoagentError('conflict', `任务目录已存在：${dir}`, {
        details: { dir },
        cause: error,
      });
    }
    throw error;
  }
}

export function readSpec(dir: string): string {
  const layout = taskDirLayout(dir);
  try {
    return fs.readFileSync(layout.spec, 'utf8');
  } catch (error) {
    throw new CoagentError('not_found', `读不到任务需求文件 ${layout.spec}`, {
      details: { path: layout.spec },
      cause: error,
    });
  }
}

/**
 * 读并校验 result.md（SPEC §8.3：内核在 submit_task 时校验结构化状态）。
 *
 * 文件不存在与格式不对是两种错，报法也不同——Worker 该收到的是
 * "去写这个文件"还是"把状态行改对"，这两句话不能混。
 */
export function readResultDocument(dir: string): ParsedResultDocument {
  const layout = taskDirLayout(dir);
  let text: string;
  try {
    text = fs.readFileSync(layout.result, 'utf8');
  } catch (error) {
    throw new CoagentError(
      'not_found',
      `任务结果文件不存在：${layout.result}。提交前必须先把结果写进 result.md。`,
      { details: { path: layout.result }, cause: error },
    );
  }
  return parseResultDocument(text);
}

/** 删除任务目录（delegate 失败回滚用）。不存在视为已删除。 */
export function removeTaskDirectory(dir: string): void {
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
}

// ---------------------------------------------------------------------------
// 任务检查器只读面（28 号票三档）：骨架投影与限界文件读取
// ---------------------------------------------------------------------------

/** 八项协议条目各自的形态。键集合就是 {@link TASK_DIR_ENTRIES}，typecheck 强制两处同步。 */
const TASK_DIR_ENTRY_KINDS: Record<(typeof TASK_DIR_ENTRIES)[number], 'file' | 'dir'> = {
  'spec.md': 'file',
  input: 'dir',
  'plan.md': 'file',
  progress: 'dir',
  'result.md': 'file',
  deliverables: 'dir',
  workspace: 'dir',
  'worktree.md': 'file',
};

/** 目录条目 childNames 的上限：GUI 看的是"里面大概有什么"，不是文件管理器。 */
const CHILD_NAMES_LIMIT = 200;

export interface TaskDirEntryInfo {
  name: (typeof TASK_DIR_ENTRIES)[number];
  kind: 'file' | 'dir';
  /** 盘上存在**且形态与协议一致**才算在。骨架一次建全，缺席本身就是要报的事实。 */
  present: boolean;
  /** 仅文件给；缺席为 null */
  size: number | null;
  /** 仅目录给：一层内的文件名（不含子目录），字典序，上限 {@link CHILD_NAMES_LIMIT} */
  childNames: string[] | null;
}

/**
 * 按协议顺序投影八项骨架条目的现状（28 号票三档，检查器的文件面）。
 *
 * 顺序就是 {@link TASK_DIR_ENTRIES} 的顺序——GUI 按协议顺序排版，不自己排序；
 * 内容读取走 {@link readTaskFileContent}，这里只报形态。
 */
export function statTaskDirEntries(dir: string): TaskDirEntryInfo[] {
  return TASK_DIR_ENTRIES.map((name) => {
    const kind = TASK_DIR_ENTRY_KINDS[name];
    let stats: fs.Stats | null = null;
    try {
      stats = fs.statSync(path.join(dir, name));
    } catch {
      stats = null;
    }
    if (stats === null || !(kind === 'file' ? stats.isFile() : stats.isDirectory())) {
      return { name, kind, present: false, size: null, childNames: null };
    }
    if (kind === 'file') {
      return { name, kind, present: true, size: stats.size, childNames: null };
    }
    let childNames: string[] = [];
    try {
      childNames = fs
        .readdirSync(path.join(dir, name), { withFileTypes: true })
        .filter((entry) => entry.isFile())
        .map((entry) => entry.name)
        .sort()
        .slice(0, CHILD_NAMES_LIMIT);
    } catch {
      childNames = [];
    }
    return { name, kind, present: true, size: null, childNames };
  });
}

/** 单文件内容读取的上限（28 号票三档钉的契约）：超了截断并如实标 truncated。 */
export const TASK_FILE_CONTENT_MAX_BYTES = 256 * 1024;

/** `path.relative` 之后判"child 是否落在 parent 内"。win32 的 relative 本身忽略大小写。 */
function isContainedIn(parent: string, child: string): boolean {
  const relative = path.relative(parent, child);
  return relative !== '' && !relative.startsWith('..') && !path.isAbsolute(relative);
}

/**
 * 读任务目录内的一个文件（28 号票三档，检查器的内容面）。
 *
 * ## 逃逸判定是两道，缺一不可
 *
 * 1. **词法**：反斜杠一律当分隔符归一（POSIX 上它是合法文件名字符，但接受它就
 *    意味着 `..\\..\\x` 在 Windows 语义下是逃逸、在 POSIX 语义下是文件名——两套
 *    语义只能选更严的那套），拒绝绝对路径与盘符，resolve 后必须还在 dir 内。
 *    这道在文件存在与否之前判：`../../etc/passwd` 该得到的是 400，不是
 *    "404 顺便证实了外面没这个文件"。
 * 2. **realpath**：目标存在时再按真实路径判一次——词法关不掉符号链接，
 *    任务目录里一个指向外面的链接能让第一道形同虚设。
 */
export function readTaskFileContent(
  dir: string,
  relativePath: string,
): { size: number; truncated: boolean; content: string } {
  const reject = (why: string): never => {
    throw new CoagentError(
      'invalid_request',
      `任务文件路径不合法：${why}（收到 ${JSON.stringify(relativePath)}）。` +
        'path 必须是任务目录内的相对路径，如 spec.md 或 progress/notes.md。',
      { details: { path: relativePath, reason: why } },
    );
  };

  const normalized = relativePath.replace(/\\/g, '/').trim();
  if (normalized === '') reject('空路径');
  if (path.isAbsolute(normalized) || /^[A-Za-z]:/.test(normalized) || normalized.startsWith('//')) {
    reject('不接受绝对路径或盘符');
  }
  // `..` 一律拒绝，含"绕出去再绕回来"的写法（../<任务目录名>/spec.md 归一后又落回
  // 目录内）：检查器没有任何正当理由用 ..，白名单一个都不放比逐例分辨安全。
  if (normalized.split('/').includes('..')) reject('路径段不许有 ..');
  const root = path.resolve(dir);
  const resolved = path.resolve(root, normalized);
  if (!isContainedIn(root, resolved)) reject('解析结果逃出了任务目录');

  let stats: fs.Stats;
  try {
    stats = fs.statSync(resolved);
  } catch (error) {
    throw new CoagentError('not_found', `任务目录里没有这个文件：${normalized}`, {
      details: { path: relativePath },
      cause: error,
    });
  }

  // 符号链接兜底：按真实路径再判一次。realpath 失败按不可读处理（悬空链接等）。
  let realTarget: string;
  let realRoot: string;
  try {
    realRoot = fs.realpathSync(root);
    realTarget = fs.realpathSync(resolved);
  } catch (error) {
    throw new CoagentError('not_found', `任务目录里没有这个文件：${normalized}`, {
      details: { path: relativePath },
      cause: error,
    });
  }
  if (!isContainedIn(realRoot, realTarget)) reject('目标经符号链接指向了任务目录之外');

  if (stats.isDirectory()) reject('目标是目录，不是文件；目录内容请看 files 端点的 childNames');

  const truncated = stats.size > TASK_FILE_CONTENT_MAX_BYTES;
  const length = Math.min(stats.size, TASK_FILE_CONTENT_MAX_BYTES);
  const buffer = Buffer.alloc(length);
  const fd = fs.openSync(realTarget, 'r');
  try {
    fs.readSync(fd, buffer, 0, length, 0);
  } finally {
    fs.closeSync(fd);
  }
  return { size: stats.size, truncated, content: buffer.toString('utf8') };
}
