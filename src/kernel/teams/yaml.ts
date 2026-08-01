import { CoagentError } from '../../shared/errors.js';

/**
 * team.yaml / repos.yaml 用的 **YAML 子集**解析与序列化（05 号票；SPEC §9.1）。
 *
 * ## 为什么自己写一个子集，而不是装一个 YAML 库
 *
 * 团队是文件资产，**人会亲手改这些文件**（票上第 1 条：手改文件即生效）。
 * 这条契约的另一半是"写错了要知道"——而通用 YAML 解析器的问题恰恰是它太宽容：
 *
 * - YAML 1.1 把 `no` 读成布尔 false（著名的 Norway 问题）。一个团队叫 `no`、
 *   一个仓库分支叫 `on`，读出来是布尔值，然后 schema 报一句"类型不对"，
 *   而用户看着文件里明明写着字符串；
 * - 锚点、别名、合并键、标签、多文档让"这个文件到底是什么"依赖解析器版本；
 * - 一份手抄的缩进错位在很多解析器里会被"尽力猜"成另一个合法结构，且不报错。
 *
 * 于是这里的选择是：**只认一个明确的子集，子集之外的一切写法一律带行号报错**。
 * 类型收敛也收紧到只有 `true` / `false` / `null` / `~` / 十进制数字四种，
 * YAML 1.1 的 `yes` / `no` / `on` / `off` 显式报错并告诉人该写什么。
 *
 * 代价如实记下：**从别处抄来的 YAML 可能读不进来**（用了锚点、折叠块标量 `>`、
 * 行内映射 `{}`）。所以每一条拒绝都必须说清"不支持哪个写法 + 支持的写法是什么"，
 * 而不是干巴巴一句语法错误。严格校验（未知键、取值范围）在 schema.ts 那一层，
 * 由 zod 的 strictObject 做——本文件只负责把文本变成 JS 值。
 *
 * ## 支持的子集
 *
 * ```yaml
 * # 注释；文档可以有一个前导 ---
 * key: 标量                 # 裸标量、'单引号'、"双引号"（\n \t \" \\ \uXXXX）
 * nested:                   # 缩进嵌套映射（空格缩进，Tab 报错）
 *   child: 1
 * list:                     # 块序列（- 可与父键同缩进，也可更深一层）
 *   - 标量
 *   - name: 映射项
 *     role: worker
 * inline: [a, b, "c d"]     # 行内序列，仅单行、仅标量
 * text: |                   # 块标量，| 保留末尾换行、|- 去掉
 *   多行
 * empty_map: {}             # 空映射唯一写法
 * empty_list: []
 * ```
 */

/** 明确不支持、但值得单独给一句解释的写法。 */
const UNSUPPORTED_HINTS: Array<{ test: RegExp; what: string; instead: string }> = [
  { test: /^&/, what: '锚点（&name）', instead: '把内容写全，不要复用；本平台不支持锚点/别名' },
  { test: /^\*/, what: '别名（*name）', instead: '把内容写全，不要复用；本平台不支持锚点/别名' },
  { test: /^!/, what: '标签（!!type）', instead: '直接写值；类型由平台的 schema 决定' },
  {
    test: /^>/,
    what: '折叠块标量（>）',
    instead: '改用 `|`（保留换行）——折叠的换行规则在不同解析器里结果不同，本平台不收',
  },
  {
    test: /^\{/,
    what: '行内映射（{ ... }）',
    instead: '改成缩进嵌套的写法；空映射写 `{}`',
  },
  { test: /^%/, what: 'YAML 指令（%YAML / %TAG）', instead: '删掉它，本平台只认一个无指令的文档' },
  { test: /^`/, what: '以反引号开头的标量', instead: '加引号写成字符串' },
  { test: /^@/, what: '以 @ 开头的标量', instead: '加引号写成字符串' },
];

/** YAML 1.1 的布尔变体。读成布尔会让"团队叫 no"这类值静默变形，所以显式报错。 */
const AMBIGUOUS_BOOLEANS = new Set([
  'yes',
  'Yes',
  'YES',
  'no',
  'No',
  'NO',
  'on',
  'On',
  'ON',
  'off',
  'Off',
  'OFF',
  'y',
  'Y',
  'n',
  'N',
  'True',
  'TRUE',
  'False',
  'FALSE',
  'Null',
  'NULL',
]);

export interface ParseYamlOptions {
  /** 文件名/路径，只用于错误信息——人要能直接跳到那一行去改 */
  file: string;
  /**
   * 给了就把"每个映射/序列从第几行开始"记进这个 Map（键是解析出来的对象本身，
   * 行号 1 起算）。装载层做跨文件报错时要能指到具体一行（07 号票：团队 repos.yaml
   * 与 Workspace 注册表同名不同路径 → 错误里附两处文件与行号）。
   * 不给就什么都不记——绝大多数调用方不关心行号。
   */
  lines?: Map<unknown, number>;
}

interface Line {
  /** 1 起算的行号 */
  n: number;
  /** 前导空格数 */
  indent: number;
  /** 去掉前导空格后的原文（**未**剥注释；注释在取值时按引号规则剥） */
  text: string;
}

class YamlReader {
  private index = 0;

  constructor(
    readonly lines: Line[],
    private readonly file: string,
    /** 见 {@link ParseYamlOptions.lines}；undefined = 不记录 */
    readonly lineNumbers?: Map<unknown, number>,
  ) {}

  fail(line: Line | null, message: string): never {
    throw new CoagentError(
      'invalid_request',
      line === null ? `${this.file}：${message}` : `${this.file} 第 ${line.n} 行：${message}`,
      { details: { file: this.file, line: line?.n ?? null } },
    );
  }

  /** 下一条有内容的行（跳过空行与整行注释），不前进。 */
  peek(): Line | null {
    while (this.index < this.lines.length) {
      const line = this.lines[this.index]!;
      if (line.text === '' || line.text.startsWith('#')) {
        this.index += 1;
        continue;
      }
      return line;
    }
    return null;
  }

  next(): Line | null {
    const line = this.peek();
    if (line !== null) this.index += 1;
    return line;
  }

  /** 原样取下一条**物理**行（块标量要的是逐字内容，不能跳空行也不能剥注释）。 */
  peekRaw(): Line | null {
    return this.index < this.lines.length ? this.lines[this.index]! : null;
  }

  advance(): void {
    this.index += 1;
  }

  /**
   * 把当前行的 `- ` 前缀替换成等量空格，供"序列项里直接跟一个映射"复用映射解析。
   *
   * 这样 `- name: dev` 变成 `  name: dev`，缩进列与原文完全一致，后续同层键
   * （`    role: worker`）自然对齐——不做这一步就得给映射解析器加一个
   * "第一个键在别的列上"的特例，而那个特例会把缩进校验搅浑。
   */
  rewriteDashToSpaces(line: Line, valueColumn: number): void {
    this.lines[this.index] = {
      n: line.n,
      indent: valueColumn,
      text: line.text.slice(valueColumn - line.indent),
    };
  }
}

/** 一行里"映射冒号"的位置：冒号后面是空格或行尾，且不在引号/方括号里。 */
function findMappingColon(text: string): number {
  let quote: '"' | "'" | null = null;
  let depth = 0;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!;
    if (quote !== null) {
      if (ch === '\\' && quote === '"') i += 1;
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === '[' || ch === '{') depth += 1;
    else if (ch === ']' || ch === '}') depth -= 1;
    else if (ch === '#' && depth === 0 && i > 0 && /\s/.test(text[i - 1]!)) return -1;
    else if (ch === ':' && depth === 0) {
      const nextCh = text[i + 1];
      if (nextCh === undefined || nextCh === ' ' || nextCh === '\t') return i;
    }
  }
  return -1;
}

/** 剥掉行尾注释：`#` 前面必须是空白，且不在引号里（`x#y` 不是注释）。 */
function stripComment(text: string): string {
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!;
    if (quote !== null) {
      if (ch === '\\' && quote === '"') i += 1;
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === '#' && (i === 0 || /\s/.test(text[i - 1]!))) return text.slice(0, i).trimEnd();
  }
  return text.trimEnd();
}

export function parseYaml(text: string, options: ParseYamlOptions): unknown {
  const withoutBom = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  const lines: Line[] = withoutBom.split(/\r?\n/).map((raw, i) => {
    const leading = /^[ \t]*/.exec(raw)![0];
    if (leading.includes('\t')) {
      throw new CoagentError(
        'invalid_request',
        `${options.file} 第 ${i + 1} 行：缩进里有 Tab。YAML 不允许用 Tab 缩进，请改成空格（本平台惯例是 2 个空格一层）。`,
        { details: { file: options.file, line: i + 1 } },
      );
    }
    return { n: i + 1, indent: leading.length, text: raw.slice(leading.length).trimEnd() };
  });

  const reader = new YamlReader(lines, options.file, options.lines);

  // 前导 --- 可有可无；第二个 --- / ... 就是多文档，明确不收
  const first = reader.peek();
  if (first !== null && first.text === '---') reader.advance();

  const root = parseBlock(reader, 0);
  const trailing = reader.peek();
  if (trailing !== null) {
    if (trailing.text === '---' || trailing.text === '...') {
      reader.fail(trailing, '这个文件里有多个 YAML 文档。本平台只支持一个文档，请把 `---` / `...` 之后的内容删掉或拆成另一个文件。');
    }
    reader.fail(trailing, `这一行没能挂到任何结构上（缩进 ${trailing.indent}）。请检查上一行的缩进层级。`);
  }
  // 空文件 = 空映射：一个只写了注释的 team.yaml 该报"缺 members"（schema 的事），
  // 而不是报"文件是 null"——后者对人毫无指导意义。
  return root ?? {};
}

function parseBlock(reader: YamlReader, indent: number): unknown {
  const line = reader.peek();
  if (line === null || line.indent < indent) return null;
  if (line.indent > indent) {
    reader.fail(line, `缩进比这一层多了 ${line.indent - indent} 个空格，对不齐上一层。同一层的键要缩进相同。`);
  }
  return isSequenceLine(line.text) ? parseSequence(reader, indent) : parseMapping(reader, indent);
}

const isSequenceLine = (text: string): boolean => text === '-' || text.startsWith('- ');

/**
 * 文档分隔符。**当成块结束**而不是就地报错：这样它一路冒泡到顶层的收尾检查，
 * 那里能给出"这个文件里有多个 YAML 文档"这句真正的原因，而不是在半途报出
 * "`---` 不是一条键值对"——后者读起来像缩进写错了，把人引向错误的方向。
 */
const isDocumentMarker = (line: Line): boolean =>
  line.indent === 0 && (line.text === '---' || line.text === '...');

function parseMapping(reader: YamlReader, indent: number): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  const startLine = reader.peek();
  if (startLine !== null) reader.lineNumbers?.set(result, startLine.n);
  for (;;) {
    const line = reader.peek();
    if (line === null || line.indent < indent || isDocumentMarker(line)) return result;
    if (line.indent > indent) {
      reader.fail(line, `缩进比同层的键多了 ${line.indent - indent} 个空格。要嵌套请把父键的值留空，再整体缩进一层。`);
    }
    if (isSequenceLine(line.text)) {
      reader.fail(line, '这一层已经是映射（`键: 值`），不能再混一个序列项（`- …`）。序列要挂在某个键下面。');
    }

    const content = line.text;
    const colon = findMappingColon(content);
    if (colon < 0) {
      const badColon = /^([^\s:'"]+):\S/.exec(content);
      if (badColon !== null) {
        reader.fail(line, `"${content}" 的冒号后面缺一个空格。YAML 里 \`a:b\` 是一个字符串而不是键值对，请写成 \`a: b\`。`);
      }
      reader.fail(line, `"${content}" 不是一条 \`键: 值\`。映射的每一行都要有 \`: \`（冒号加空格）。`);
    }

    const key = parseKey(reader, line, content.slice(0, colon));
    if (Object.prototype.hasOwnProperty.call(result, key)) {
      reader.fail(line, `键 "${key}" 在同一个映射里重复出现。重复键不会被合并，也不该静默取最后一个——请删掉多余的那一条。`);
    }

    const rest = stripComment(content.slice(colon + 1).trim());
    reader.advance();
    result[key] = rest === '' ? parseValueBelow(reader, line, indent) : parseInline(reader, line, rest);
  }
}

/** `键:` 之后什么都没写时，值来自下面几行：更深一层的块、同缩进的序列，或 null。 */
function parseValueBelow(reader: YamlReader, keyLine: Line, indent: number): unknown {
  const nested = reader.peek();
  if (nested === null) return null;
  // 序列允许与父键同缩进（YAML 惯例），这一档必须单独认，否则常见写法会被判成 null。
  // 还要告诉 parseSequence「同层的非序列行是父映射的下一个键」——否则
  // `members:` / `- a` / `name: x` 这种最常见的写法会在 name 那一行报错。
  if (nested.indent === indent && isSequenceLine(nested.text)) {
    return parseSequence(reader, indent, { endsOnSiblingKey: true });
  }
  if (nested.indent <= indent) return null;
  void keyLine;
  return parseBlock(reader, nested.indent);
}

function parseKey(reader: YamlReader, line: Line, raw: string): string {
  const text = raw.trim();
  if (text === '') reader.fail(line, '这一行的键是空的。');
  if (text.startsWith('"') || text.startsWith("'")) return parseQuoted(reader, line, text);
  if (!/^[A-Za-z0-9_][A-Za-z0-9_.\-]*$/.test(text)) {
    reader.fail(line, `键 "${text}" 含本平台不认的字符。键只能用字母、数字、下划线、连字符与点，要用别的字符请加引号。`);
  }
  return text;
}

function parseSequence(
  reader: YamlReader,
  indent: number,
  options: { endsOnSiblingKey?: boolean } = {},
): unknown[] {
  const result: unknown[] = [];
  const startLine = reader.peek();
  if (startLine !== null) reader.lineNumbers?.set(result, startLine.n);
  for (;;) {
    const line = reader.peek();
    if (line === null || line.indent < indent || isDocumentMarker(line)) return result;
    if (line.indent > indent) {
      reader.fail(line, `缩进比同层的序列项多了 ${line.indent - indent} 个空格，对不齐。`);
    }
    if (!isSequenceLine(line.text)) {
      // 序列与父键同缩进时，同层的 `键: 值` 是**父映射的下一个键**，不是混写
      if (options.endsOnSiblingKey === true) return result;
      reader.fail(line, '这一层已经是序列（`- …`），不能再混一条 `键: 值`。');
    }

    const afterDash = line.text.slice(1);
    const spaces = /^ */.exec(afterDash)![0].length;
    const rest = stripComment(afterDash.trim());
    if (rest === '') {
      reader.advance();
      const nested = reader.peek();
      result.push(nested !== null && nested.indent > indent ? parseBlock(reader, nested.indent) : null);
      continue;
    }

    // `- name: dev` = 序列项本身是个映射；把 `- ` 改写成空格后交给映射解析器，
    // 后续同层键（`  role: worker`）就自然对齐了。
    if (findMappingColon(rest) >= 0) {
      reader.rewriteDashToSpaces(line, indent + 1 + spaces);
      result.push(parseMapping(reader, indent + 1 + spaces));
      continue;
    }

    reader.advance();
    result.push(parseInline(reader, line, rest));
  }
}

/** 冒号右边（或序列项）那一段：块标量指示符、行内序列、或标量。 */
function parseInline(reader: YamlReader, line: Line, rest: string): unknown {
  if (rest === '|' || rest === '|-' || rest === '|+') {
    return parseBlockScalar(reader, line, rest);
  }
  if (/^\|\d/.test(rest)) {
    reader.fail(line, '本平台不支持块标量的显式缩进指示符（如 `|2`）。请只写 `|` 或 `|-`。');
  }
  if (rest === '{}' || rest === '{ }') return {};
  if (rest.startsWith('[')) return parseFlowSequence(reader, line, rest);
  for (const hint of UNSUPPORTED_HINTS) {
    if (hint.test.test(rest)) {
      reader.fail(line, `不支持${hint.what}。${hint.instead}。`);
    }
  }
  return parseScalar(reader, line, rest);
}

function parseBlockScalar(reader: YamlReader, keyLine: Line, indicator: string): string {
  const collected: string[] = [];
  let contentIndent: number | null = null;
  for (;;) {
    const raw = reader.peekRaw();
    if (raw === null) break;
    if (raw.text === '') {
      // 空行可能在块里，也可能是块之后的分隔——先收着，块结束时按 chomp 处理
      collected.push('');
      reader.advance();
      continue;
    }
    if (contentIndent === null) {
      if (raw.indent <= keyLine.indent) break;
      contentIndent = raw.indent;
    }
    if (raw.indent < contentIndent) break;
    collected.push(' '.repeat(raw.indent - contentIndent) + raw.text);
    reader.advance();
  }
  // 尾部空行不属于块内容（除了 |+ 要留着）
  while (indicator !== '|+' && collected.length > 0 && collected[collected.length - 1] === '') {
    collected.pop();
  }
  if (collected.length === 0) return '';
  const body = collected.join('\n');
  return indicator === '|-' ? body : `${body}\n`;
}

function parseFlowSequence(reader: YamlReader, line: Line, rest: string): unknown[] {
  if (!rest.endsWith(']')) {
    reader.fail(line, `行内序列 "${rest}" 没有闭合的 \`]\`。行内序列必须写在同一行里；要跨行请改成 \`- 项\` 的块写法。`);
  }
  const inner = rest.slice(1, -1).trim();
  if (inner === '') return [];
  if (/[[\]{}]/.test(inner)) {
    reader.fail(line, '不支持嵌套的行内序列/映射。行内序列里只能放标量；要嵌套请改成 `- 项` 的块写法。');
  }
  const items = splitFlowItems(inner);
  if (items === null) {
    reader.fail(
      line,
      `行内序列 "${rest}" 里有没闭合的引号。一个杂散的引号会把后面的逗号一起吞掉，` +
        '于是三项变成一项——所以这里报错而不是猜。',
    );
  }
  return items.map((item) => {
    const trimmed = item.trim();
    if (trimmed === '') reader.fail(line, `行内序列 "${rest}" 里有一个空项（多打了一个逗号？）。`);
    return parseScalar(reader, line, trimmed);
  });
}

/**
 * 按逗号切行内序列，引号里的逗号不算分隔符。
 *
 * 引号没闭合时返回 **null**（调用方报错），绝不"尽力切一切"：
 * `[a", b]` 里那个杂散引号会把逗号吞进字符串，把两项静默地变成一项。
 */
function splitFlowItems(inner: string): string[] | null {
  const items: string[] = [];
  let current = '';
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < inner.length; i += 1) {
    const ch = inner[i]!;
    if (quote !== null) {
      current += ch;
      if (ch === '\\' && quote === '"' && i + 1 < inner.length) {
        current += inner[i + 1]!;
        i += 1;
      } else if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      current += ch;
      continue;
    }
    if (ch === ',') {
      items.push(current);
      current = '';
      continue;
    }
    current += ch;
  }
  if (quote !== null) return null;
  items.push(current);
  return items;
}

/**
 * 解析一个带引号的标量，**并要求引号包住整个值**。
 *
 * ## 为什么不能只看 `endsWith(quote)`
 *
 * 因为 `"重要" 的说明 "补充"` 也以引号结尾。只看首尾的话它会被读成
 * `重要" 的说明 "补充`——**接受了，但值是错的，而且不报错**。真 YAML 在这里报错，
 * 我们也必须报错：本文件存在的全部理由就是"宁可拒绝，不要猜"。
 *
 * 所以这里逐字扫到**真正的收尾引号**，再要求它恰好是最后一个字符。
 */
function parseQuoted(reader: YamlReader, line: Line, text: string): string {
  const quote = text[0]!;
  const kind = quote === '"' ? '双' : '单';
  let out = '';
  let end = -1;

  for (let i = 1; i < text.length; i += 1) {
    const ch = text[i]!;
    if (quote === "'") {
      if (ch !== "'") {
        out += ch;
        continue;
      }
      // 单引号里唯一的转义是 '' → '
      if (text[i + 1] === "'") {
        out += "'";
        i += 1;
        continue;
      }
      end = i;
      break;
    }
    if (ch === '"') {
      end = i;
      break;
    }
    if (ch !== '\\') {
      out += ch;
      continue;
    }
    const esc = text[i + 1];
    i += 1;
    switch (esc) {
      case 'n':
        out += '\n';
        break;
      case 't':
        out += '\t';
        break;
      case 'r':
        out += '\r';
        break;
      case '"':
        out += '"';
        break;
      case '\\':
        out += '\\';
        break;
      case '/':
        out += '/';
        break;
      case 'u': {
        const hex = text.slice(i + 1, i + 5);
        if (!/^[0-9a-fA-F]{4}$/.test(hex)) {
          reader.fail(line, `\\u 后面要跟 4 位十六进制：${text}`);
        }
        out += String.fromCharCode(parseInt(hex, 16));
        i += 4;
        break;
      }
      default:
        reader.fail(line, `不认识的转义 \\${esc ?? ''}。双引号里支持 \\n \\t \\r \\" \\\\ \\/ \\uXXXX。`);
    }
  }

  if (end < 0) {
    reader.fail(line, `${kind}引号没有闭合：${text}`);
  }
  if (end !== text.length - 1) {
    reader.fail(
      line,
      `${kind}引号在中间就闭合了，后面还有 "${text.slice(end + 1)}"：${text}\n` +
        '一个值要么整个包在引号里，要么整个不包。' +
        (quote === '"'
          ? '值里面要用引号请写成 \\"，或改用单引号包整个值。'
          : "值里面要用单引号请写成两个（''），或改用双引号包整个值。"),
    );
  }
  return out;
}

function parseScalar(reader: YamlReader, line: Line, text: string): unknown {
  if (text.startsWith('"') || text.startsWith("'")) return parseQuoted(reader, line, text);

  if (text === 'null' || text === '~') return null;
  if (text === 'true') return true;
  if (text === 'false') return false;
  if (AMBIGUOUS_BOOLEANS.has(text)) {
    reader.fail(
      line,
      `"${text}" 在不同 YAML 解析器里含义不同（YAML 1.1 会把 yes/no/on/off 读成布尔）。` +
        '本平台只认小写的 true / false（以及 null）。真要写这个字符串请加引号：`"' + text + '"`。',
    );
  }
  if (/^-?\d+$/.test(text)) {
    const value = Number(text);
    if (!Number.isSafeInteger(value)) {
      reader.fail(line, `整数 ${text} 超出可精确表示的范围，会在读写之间悄悄变形。请加引号按字符串处理。`);
    }
    return value;
  }
  if (/^-?\d+\.\d+$/.test(text)) return Number(text);

  if (text.includes(': ')) {
    reader.fail(line, `标量 "${text}" 里含 ": "，会被读成另一个键值对。请给整个值加引号。`);
  }
  if (/^[A-Za-z0-9_.\-]+:(?!\/)/.test(text)) {
    reader.fail(
      line,
      `"${text}" 看着像一条 \`键: 值\` 但冒号后面缺了空格。YAML 里 \`a:b\` 是一个字符串——` +
        '真要这个字符串请加引号，要写键值对请补上空格。',
    );
  }
  return text;
}

// ---------------------------------------------------------------------------
// 序列化
// ---------------------------------------------------------------------------

/**
 * 把值写成本子集能读回来的 YAML。
 *
 * **写出来的东西必须能被 {@link parseYaml} 原样读回**（单测里有往返用例）：
 * CLI 的 `team create` / `team add` 会写这些文件，写出一份自己都读不了的文件
 * 是最难查的一类故障——下一条命令才失败，而失败点离原因很远。
 *
 * 刻意**不保留注释**：本函数只用于内核生成的文件（新建团队、增删成员）。
 * 人手写的注释在增删成员时会丢，这是已知代价——`team add` 的输出会明说这一点。
 */
export function stringifyYaml(value: unknown): string {
  const lines: string[] = [];
  emit(value, 0, lines);
  return `${lines.join('\n')}\n`;
}

function emit(value: unknown, indent: number, out: string[]): void {
  const pad = ' '.repeat(indent);
  if (Array.isArray(value)) {
    if (value.length === 0) {
      out.push(`${pad}[]`);
      return;
    }
    for (const item of value) {
      if (isPlainObject(item) && Object.keys(item).length > 0) {
        const nested: string[] = [];
        emit(item, indent + 2, nested);
        out.push(`${pad}- ${nested[0]!.slice(indent + 2)}`);
        out.push(...nested.slice(1));
      } else if (Array.isArray(item) && item.length > 0) {
        const nested: string[] = [];
        emit(item, indent + 2, nested);
        out.push(`${pad}-`);
        out.push(...nested);
      } else {
        out.push(`${pad}- ${scalarText(item)}`);
      }
    }
    return;
  }
  if (isPlainObject(value)) {
    const keys = Object.keys(value);
    if (keys.length === 0) {
      out.push(`${pad}{}`);
      return;
    }
    for (const key of keys) {
      const child = (value as Record<string, unknown>)[key];
      if (typeof child === 'string' && child.includes('\n') && canUseBlockScalar(child)) {
        out.push(`${pad}${key}: ${child.endsWith('\n') ? '|' : '|-'}`);
        for (const bodyLine of child.replace(/\n$/, '').split('\n')) {
          out.push(bodyLine === '' ? '' : `${pad}  ${bodyLine}`);
        }
        continue;
      }
      if (Array.isArray(child) && child.length > 0) {
        out.push(`${pad}${key}:`);
        emit(child, indent + 2, out);
        continue;
      }
      if (isPlainObject(child) && Object.keys(child).length > 0) {
        out.push(`${pad}${key}:`);
        emit(child, indent + 2, out);
        continue;
      }
      out.push(`${pad}${key}: ${scalarText(child)}`);
    }
    return;
  }
  out.push(`${pad}${scalarText(value)}`);
}

/**
 * 这段多行文本能不能安全地写成块标量。
 *
 * 不能的情形：**任何一行以空白开头**。块标量的内容缩进取自第一条非空行，
 * 后面比它浅的行会掉出块外——写出来的文件于是自己都读不回来（往返不变式破了），
 * 而症状是**下一条命令**才失败（"缩进比同层的键多了 2 个空格"），离原因很远。
 * 这类值改走双引号加转义换行，读回来一模一样。
 */
function canUseBlockScalar(text: string): boolean {
  return !text.split('\n').some((line) => /^[ \t]/.test(line));
}

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

function scalarText(value: unknown): string {
  if (value === null || value === undefined) return 'null';
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      throw new CoagentError('internal', `无法把 ${String(value)} 写进 YAML：只支持有限数值。`);
    }
    return String(value);
  }
  if (Array.isArray(value)) return '[]';
  if (isPlainObject(value)) return '{}';
  const text = String(value);
  return needsQuoting(text) ? JSON.stringify(text) : text;
}

/** 会被读成别的类型、或读不回来的字符串一律加引号。宁可多加。 */
function needsQuoting(text: string): boolean {
  if (text === '') return true;
  // 换行必须转义：裸写会变成两行，第二行解析成别的东西
  if (/[\r\n]/.test(text)) return true;
  if (text !== text.trim()) return true;
  if (text === 'null' || text === '~' || text === 'true' || text === 'false') return true;
  if (AMBIGUOUS_BOOLEANS.has(text)) return true;
  if (/^-?\d+$/.test(text) || /^-?\d+\.\d+$/.test(text)) return true;
  if (/^[-?:,[\]{}#&*!|>'"%@`]/.test(text)) return true;
  if (text.includes(': ') || / #/.test(text)) return true;
  if (/^[A-Za-z0-9_.\-]+:(?!\/)/.test(text)) return true;
  if (text.endsWith(':')) return true;
  return false;
}
