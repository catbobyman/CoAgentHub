/**
 * diff 面的纯规则（28 号票三档 3A）：unified diff 解析、路径拆分、短 hash、
 * 回落文件选择、刷新判据与端点路径拼装。全部纯函数，node:test 直测
 * （test/unit/gui-diff-logic.test.ts），视图层只画不算。
 *
 * 解析目标是内核 `GET /api/tasks/:id/worktrees/:repo/diff?file=` 返回的
 * **单文件** raw unified diff（git diff --no-renames 形态）。解析器对多文件
 * patch 也不炸（后续文件头按头区跳过），但行号语义只对单文件负责。
 */

export type DiffLineType = 'context' | 'added' | 'removed' | 'hunk';

export interface DiffLine {
  /** 旧侧行号；added 行与 hunk 头为 null */
  oldLine: number | null;
  /** 新侧行号；removed 行与 hunk 头为 null */
  newLine: number | null;
  /** 原样文本：内容行保留 `+`/`-`/空格前缀，hunk 头保留整行 @@ */
  text: string;
  type: DiffLineType;
}

export interface ParsedDiff {
  isBinary: boolean;
  lines: DiffLine[];
}

/** @@ -a,b +c,d @@（b/d 可缺省 = 1）；行尾可挂节名，不参与解析。 */
const HUNK_HEADER = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;

/** git 的二进制标记：`Binary files a/x and b/x differ` 或 `GIT binary patch`。 */
function isBinaryMarker(line: string): boolean {
  return line.startsWith('Binary files ') || line.startsWith('GIT binary patch');
}

/**
 * 解析 unified diff 为逐行渲染模型。
 *
 * - 文件头区（diff --git / index / --- / +++ / mode 行等）整体跳过：
 *   第一个 @@ 之前的行都不是内容行——比逐种前缀枚举稳（`---` 与被删的
 *   `-- 内容` 行在 hunk 内有歧义，头区/hunk 区状态机没有）。
 * - `\ No newline at end of file` 是元信息不是内容行，**跳过不渲染**
 *   （二选一裁决，单测钉死；行号不受它影响）。
 * - CRLF patch：逐行剥尾部 \r（Windows 仓库 git 输出常见形态）。
 * - 空串行在 hunk 内按 context 计数（上下文空行被裁尾随空格后的形态）。
 */
export function parseUnifiedDiff(patch: string): ParsedDiff {
  const lines: DiffLine[] = [];
  let isBinary = false;
  let inHunk = false;
  let oldLine = 0;
  let newLine = 0;

  const rawLines = patch.split('\n');
  // 终止换行造出的尾部空元素不是内容行，丢弃
  if (rawLines.length > 0 && rawLines[rawLines.length - 1] === '') rawLines.pop();

  for (const rawWithCr of rawLines) {
    const raw = rawWithCr.endsWith('\r') ? rawWithCr.slice(0, -1) : rawWithCr;

    const hunk = HUNK_HEADER.exec(raw);
    if (hunk !== null) {
      inHunk = true;
      oldLine = Number(hunk[1]);
      newLine = Number(hunk[3]);
      lines.push({ oldLine: null, newLine: null, text: raw, type: 'hunk' });
      continue;
    }

    if (!inHunk) {
      if (isBinaryMarker(raw)) isBinary = true;
      continue;
    }

    if (raw.startsWith('\\')) continue; // "\ No newline at end of file"

    if (raw.startsWith('+')) {
      lines.push({ oldLine: null, newLine, text: raw, type: 'added' });
      newLine += 1;
    } else if (raw.startsWith('-')) {
      lines.push({ oldLine, newLine: null, text: raw, type: 'removed' });
      oldLine += 1;
    } else if (raw.startsWith(' ') || raw === '') {
      lines.push({ oldLine, newLine, text: raw, type: 'context' });
      oldLine += 1;
      newLine += 1;
    } else {
      // hunk 内容之外的行（多文件 patch 的下一个文件头等）：回到头区跳过
      inHunk = false;
      if (isBinaryMarker(raw)) isBinary = true;
    }
  }

  return { isBinary, lines };
}

/** 基线展示用短 hash：长十六进制截 7 位；分支名一类非 hash 引用原样返回。 */
export function shortHash(ref: string): string {
  return /^[0-9a-fA-F]{8,}$/.test(ref) ? ref.slice(0, 7) : ref;
}

/** 仓内相对路径拆目录/文件名（原型 DiffPreview：eyebrow 放目录、h2 放文件名）。 */
export function splitPath(filePath: string): { dir: string; name: string } {
  const index = filePath.lastIndexOf('/');
  if (index === -1) return { dir: '', name: filePath };
  return { dir: filePath.slice(0, index), name: filePath.slice(index + 1) };
}

/**
 * 当前文件选择：props.file 优先（即使不在清单里也照请求——内核错误如实展示），
 * 缺省回落变更清单第一项（原型 DiffPreview 的回落规则），清单空为 null。
 */
export function fallbackFile(
  files: readonly { path: string }[],
  requested: string | undefined,
): string | null {
  if (requested !== undefined && requested !== '') return requested;
  return files[0]?.path ?? null;
}

/**
 * diff 面的刷新判据：worktree 生命周期事件（现场增删/降级会改变清单本身）
 * 或 agent 工具结果（写文件的动作只会以工具结果的形态冒出来——没有更细的
 * "文件变了" 事件，宁可多拉不可漏拉；事件只当刷新铃，快照一律 REST 重拉）。
 */
const WORKTREE_EVENT_PREFIX = 'task.worktree.';
const AGENT_TOOL_RESULT_EVENT = 'agent.tool.result';

export function isDiffRefreshEvent(type: string): boolean {
  return type.startsWith(WORKTREE_EVENT_PREFIX) || type === AGENT_TOOL_RESULT_EVENT;
}

/** 任务事件订阅 id（与 room:task:<id> / inspector:task:<id> 并存，一连接多路复用）。 */
/**
 * 执行者工具事件订阅 id（主脑复核修正）。工具事件不挂 taskId（agents/events.ts
 * 的 toKernelEventInput 只挂 agentId/teamId/projectId），按 taskId 过滤的主订阅
 * 永远收不到 `agent.tool.result`——必须按执行者 agentId 单开一路当刷新铃。
 */
export function diffToolsSubscriptionId(taskId: string): string {
  return `diff:tools:${taskId}`;
}

export function diffSubscriptionId(taskId: string): string {
  return `diff:task:${taskId}`;
}

// ---------------------------------------------------------------------------
// 端点路径（拼装归一处，编码规则可单测；照 inspector-logic.taskSpaceDetailPath 先例）
// ---------------------------------------------------------------------------

/** 变更清单：无 file 参数。 */
export function diffSummaryPath(taskId: string, repo: string): string {
  return `/api/tasks/${encodeURIComponent(taskId)}/worktrees/${encodeURIComponent(repo)}/diff`;
}

/** 单文件 raw patch：file 含路径分隔符，整体 encodeURIComponent 保持单参数。 */
export function diffFilePatchPath(taskId: string, repo: string, file: string): string {
  return `${diffSummaryPath(taskId, repo)}?file=${encodeURIComponent(file)}`;
}

/** 任务目录文本读取。 */
export function taskFileContentPath(taskId: string, path: string): string {
  return `/api/tasks/${encodeURIComponent(taskId)}/files/content?path=${encodeURIComponent(path)}`;
}
