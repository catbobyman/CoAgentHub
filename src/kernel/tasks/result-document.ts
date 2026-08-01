import { CoagentError } from '../../shared/errors.js';

/**
 * result.md 的结构化状态（SPEC §8.3）。
 *
 * ## 为什么状态是从文件里读的，而不是 submit_task 的参数
 *
 * SPEC §8.1：状态入库、**内容落盘**。result.md 是 Worker 所有的磁盘文件，
 * 是"这活干成什么样"的唯一真相。如果 submit_task 再收一个 status 参数，
 * 就有了两份状态，而两份状态必然漂移——文件里写 BLOCKED、参数报 SUCCESS 时
 * 内核该信谁？这里的答案是：只有文件。工具参数只能补充说明，不能改判。
 *
 * 代价是 Worker 必须先把文件写对才能提交；这正是我们要的协议压力，
 * 而且报错信息里直接给出正确写法，Worker 一次就能改对。
 */

export const RESULT_STATUSES = [
  /** 完全达成验收标准 */
  'SUCCESS',
  /** 达成，但有需要知会的偏差/取舍 */
  'SUCCESS_WITH_NOTES',
  /** 自评未达标，需要返工 */
  'REVISION_NEEDED',
  /** 外部依赖缺失，干不下去 */
  'BLOCKED',
  /** 被打断（急停/取消），未跑完 */
  'INTERRUPTED',
] as const;

export type ResultStatus = (typeof RESULT_STATUSES)[number];

/** SPEC §8.3：仅前两者算成功。 */
const SUCCESS_STATUSES: readonly ResultStatus[] = ['SUCCESS', 'SUCCESS_WITH_NOTES'];

export function isSuccessResultStatus(status: ResultStatus): boolean {
  return SUCCESS_STATUSES.includes(status);
}

export interface ParsedResultDocument {
  status: ResultStatus;
  /** 给人看的一句话摘要，进事件日志与 Inbox 列表 */
  summary: string;
  /**
   * 「代码落点」段（07 号票；设计 §七）：每个目标仓库一行坐标。
   * `null` = 整段不存在；`[]` = 段存在但没有有效条目（含写了「无」的情况）。
   * 段本身是否存在要区分：编码任务缺这段是**没写**，不是"写了空的"。
   */
  codeLocations: CodeLocation[] | null;
}

/** result.md「代码落点」段里一行的解析结果。原样保留行文本，供错误提示引用。 */
export interface CodeLocation {
  repoName: string;
  branch: string | null;
  base: string | null;
  head: string | null;
  /** 原始行（去掉列表符号后） */
  line: string;
}

/**
 * 状态行的写法。
 *
 * 刻意容忍加粗、列表符号、中英标签、全半角冒号：Worker 是个语言模型，
 * 让它精确复刻一种格式的成本远高于我们这里多写一个正则。
 * 但**值本身必须在全集里**——那是语义，不能猜。
 */
const STATUS_LINE =
  /^[ \t]*(?:[-*+][ \t]*)?(?:\*\*|__)?[ \t]*(?:状态|狀態|Status)[ \t]*(?:\*\*|__)?[ \t]*[:：][ \t]*(?:\*\*|__)?[ \t]*([A-Za-z_]+)/im;

const SUMMARY_HEADING = /^#{1,6}[ \t]*(?:摘要|小结|小結|总结|Summary)[ \t]*$/im;

/**
 * 「代码落点」段的标题与条目（07 号票）。与状态行同款纪律：容忍中英标签、
 * 全半角冒号、分号/逗号分隔——Worker 是语言模型，格式上多容忍一个变体
 * 比逼它精确复刻便宜；但**值**的语义校验在 submit_task 对照台账做，不在这里猜。
 */
const CODE_LOCATION_HEADING = /^#{1,6}[ \t]*(?:代码落点|代码位置|Code Locations?)[ \t]*$/im;
const ANY_HEADING = /^#{1,6}[ \t]/;
const REPO_FIELD = /(?:仓库名?|repo(?:sitory)?)\s*[:：]\s*([^\s；;，,]+)/i;
const BRANCH_FIELD = /(?:分支|branch)\s*[:：]\s*([^\s；;，,]+)/i;
const BASE_FIELD = /base\s*[:：]\s*([^\s；;，,]+)/i;
const HEAD_FIELD = /head\s*[:：]\s*([^\s；;，,]+)/i;

/**
 * 解析「代码落点」段。段不存在返回 null；段存在则逐列表行解析，
 * 没有「仓库」字段的行（说明文字、「无」）不产生条目。
 */
export function parseCodeLocations(text: string): CodeLocation[] | null {
  const headingMatch = CODE_LOCATION_HEADING.exec(text);
  if (headingMatch === null) return null;
  // 段正文 = 标题之后到下一个同级/更高标题之间。HTML 注释整块剥掉——
  // 模板里的写法示例就放在注释里，不能让它被当成 Worker 真填的内容。
  const rest = text.slice(headingMatch.index + headingMatch[0].length);
  const body = rest.split(/\r?\n/);
  const collected: string[] = [];
  let inComment = false;
  for (const rawLine of body) {
    if (ANY_HEADING.test(rawLine.trim())) break;
    let line = rawLine;
    // 逐字符剥 HTML 注释（<!-- --> 可跨行）
    let stripped = '';
    for (let i = 0; i < line.length; ) {
      if (!inComment && line.startsWith('<!--', i)) {
        inComment = true;
        i += 4;
      } else if (inComment && line.startsWith('-->', i)) {
        inComment = false;
        i += 3;
      } else {
        if (!inComment) stripped += line[i];
        i += 1;
      }
    }
    line = stripped.replace(/^[ \t]*[-*+][ \t]+/, '').trim();
    if (line !== '') collected.push(line);
  }
  const locations: CodeLocation[] = [];
  for (const line of collected) {
    const repo = REPO_FIELD.exec(line);
    if (repo === null) continue;
    locations.push({
      repoName: repo[1]!,
      branch: BRANCH_FIELD.exec(line)?.[1] ?? null,
      base: BASE_FIELD.exec(line)?.[1] ?? null,
      head: HEAD_FIELD.exec(line)?.[1] ?? null,
      line,
    });
  }
  return locations;
}

const SUMMARY_LIMIT = 1000;

const WRITE_HINT =
  'result.md 必须含一行结构化状态，写法示例：\n\n' +
  '# 结果\n\n' +
  '状态：SUCCESS\n\n' +
  '## 摘要\n\n' +
  '一句话说清交付了什么。\n';

function firstParagraphAfter(lines: string[], startIndex: number): string {
  const collected: string[] = [];
  for (let i = startIndex; i < lines.length; i++) {
    const line = lines[i]!.trim();
    if (line === '') {
      if (collected.length > 0) break;
      continue;
    }
    // 跳过标题行与水平线，它们不是正文
    if (/^#{1,6}\s/.test(line) || /^[-*_]{3,}$/.test(line)) {
      if (collected.length > 0) break;
      continue;
    }
    collected.push(line);
  }
  return collected.join(' ').slice(0, SUMMARY_LIMIT);
}

/**
 * 解析 result.md。缺状态行或状态值未知都抛 `invalid_request`，
 * 并把**正确写法原样写进错误信息**——这条错误的读者是 Worker 本身。
 */
export function parseResultDocument(text: string): ParsedResultDocument {
  const match = STATUS_LINE.exec(text);
  if (match === null) {
    throw new CoagentError(
      'invalid_request',
      `result.md 里找不到结构化状态行。${WRITE_HINT}可用状态：${RESULT_STATUSES.join(' / ')}（仅前两者算成功）。`,
      { details: { allowedStatuses: [...RESULT_STATUSES] } },
    );
  }

  const raw = match[1]!.toUpperCase();
  if (!(RESULT_STATUSES as readonly string[]).includes(raw)) {
    throw new CoagentError(
      'invalid_request',
      `result.md 的状态 "${match[1]}" 不在允许的取值内。可用状态：${RESULT_STATUSES.join(' / ')}（仅前两者算成功）。`,
      { details: { found: raw, allowedStatuses: [...RESULT_STATUSES] } },
    );
  }
  const status = raw as ResultStatus;

  const lines = text.split(/\r?\n/);
  const statusLineIndex = text.slice(0, match.index).split(/\r?\n/).length - 1;

  const headingMatch = SUMMARY_HEADING.exec(text);
  const summaryStart =
    headingMatch === null
      ? statusLineIndex + 1
      : text.slice(0, headingMatch.index).split(/\r?\n/).length;

  return { status, summary: firstParagraphAfter(lines, summaryStart), codeLocations: parseCodeLocations(text) };
}

/**
 * 内核建任务目录时写下的 result.md 模板。
 *
 * **占位符刻意写成解析不通过的形式**：Worker 忘了改就提交时会立刻收到一条
 * 说明该怎么写的错误，而不是被当成某个默认状态放行。
 */
export function renderResultTemplate(): string {
  return [
    '# 结果',
    '',
    '<!-- 本文件由 Worker 所有（SPEC §8.2）。提交前必须把下面的状态改成真实取值。 -->',
    `<!-- 可用状态：${RESULT_STATUSES.join(' / ')}；仅 SUCCESS 与 SUCCESS_WITH_NOTES 算成功。 -->`,
    '',
    '状态：<在此填写上面五个取值之一>',
    '',
    '## 摘要',
    '',
    '<一句话说清交付了什么、在哪里。>',
    '',
    '## 交付物',
    '',
    '<列出 deliverables/ 下的文件，或代码所在分支。>',
    '',
    '## 代码落点',
    '',
    '<!-- 编码任务（任务目录 worktree.md 里列了现场的）必填，每个仓库一行：',
    '     - 仓库：<仓库名>；分支：<任务分支>；base：<base commit>；head：<提交时分支头 commit>',
    '     非编码任务写「无」。submit_task 时内核会拿这一段对照 worktree 台账校验。 -->',
    '<编码任务每个仓库一行；非编码任务写「无」。>',
    '',
    '## 遗留与风险',
    '',
    '<没有就写“无”。>',
    '',
  ].join('\n');
}
