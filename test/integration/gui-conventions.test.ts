import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * GUI 地基落成测试（16 号票，guide-26-16.md §多语言与多主题的可 grep 自检）：
 *
 * (a) 除 gui/src/theme/tokens.css 外，gui/src/ 任何文件不得出现裸十六进制色值
 *     ——颜色只许经语义令牌（--cah-*）引用。
 * (b) 除 gui/src/i18n/ 外，.ts/.tsx 的**非注释区域**不得出现中文（含全角标点）
 *     ——用户可见文案必须进类型化消息目录经 t() 取用。注释里的中文允许。
 *
 * 判法说明：
 * - 递归扫描 gui/src/ 全目录，对“将来新增组件”自动生效（不是白名单文件）。
 * - 中文判定先用状态机剥离 // 与 /* *\/ 注释（字符串/模板字符串内的 // 不误伤，
 *   模板字符串 ${} 嵌套按花括号深度跟踪），再在剩余文本里搜 CJK 与全角标点。
 *   已知局限：正则字面量里的 “//” 会被误认为行注释（该行剩余部分漏检）——
 *   GUI 代码里出现这种正则时应优先改写，而不是放宽本测试。
 * - “空集会说谎”防护：先用 tokens.css / zh-CN.ts 做正向对照，证明两个探测器
 *   本身能命中，再断言其余文件为空。
 */

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const GUI_SRC = path.join(REPO_ROOT, 'gui', 'src');
const TOKENS_CSS = path.join(GUI_SRC, 'theme', 'tokens.css');
const I18N_DIR = path.join(GUI_SRC, 'i18n') + path.sep;

/** 裸色：# 后跟 3-8 个十六进制位，且后面不再接标识符字符（避免误伤 #default 一类）。 */
const RAW_HEX_COLOR = /#[0-9a-fA-F]{3,8}(?![0-9a-zA-Z_-])/g;

/** CJK 统一表意文字（含扩展A/兼容区）+ CJK 标点 + 全角字符区。 */
const CJK = /[㐀-䶿一-鿿豈-﫿、-〿！-～]/;

function walk(dir: string): string[] {
  const files: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) files.push(...walk(full));
    else if (entry.isFile()) files.push(full);
  }
  return files;
}

/**
 * 剥离 TS/TSX 注释，注释字符替换为空格（保行号）。
 * 状态机覆盖：行注释 / 块注释 / 单双引号字符串 / 模板字符串（含 ${} 嵌套）。
 */
function stripComments(source: string): string {
  let out = '';
  let mode: 'code' | 'line' | 'block' | 'single' | 'double' | 'template' = 'code';
  /** 每层模板字符串 ${} 表达式当前的花括号深度。 */
  const exprDepth: number[] = [];
  for (let i = 0; i < source.length; i++) {
    const ch = source[i]!;
    const next = source[i + 1];
    switch (mode) {
      case 'code':
        if (ch === '/' && next === '/') {
          mode = 'line';
          out += '  ';
          i++;
        } else if (ch === '/' && next === '*') {
          mode = 'block';
          out += '  ';
          i++;
        } else if (ch === "'") {
          mode = 'single';
          out += ch;
        } else if (ch === '"') {
          mode = 'double';
          out += ch;
        } else if (ch === '`') {
          mode = 'template';
          out += ch;
        } else if (ch === '{' && exprDepth.length > 0) {
          exprDepth[exprDepth.length - 1]!++;
          out += ch;
        } else if (ch === '}' && exprDepth.length > 0) {
          if (exprDepth[exprDepth.length - 1]! > 0) {
            exprDepth[exprDepth.length - 1]!--;
          } else {
            exprDepth.pop();
            mode = 'template';
          }
          out += ch;
        } else {
          out += ch;
        }
        break;
      case 'line':
        if (ch === '\n') {
          mode = 'code';
          out += ch;
        } else {
          out += ' ';
        }
        break;
      case 'block':
        if (ch === '*' && next === '/') {
          mode = 'code';
          out += '  ';
          i++;
        } else {
          out += ch === '\n' ? ch : ' ';
        }
        break;
      case 'single':
      case 'double': {
        const quote = mode === 'single' ? "'" : '"';
        if (ch === '\\') {
          out += ch + (next ?? '');
          i++;
        } else {
          if (ch === quote || ch === '\n') mode = 'code';
          out += ch;
        }
        break;
      }
      case 'template':
        if (ch === '\\') {
          out += ch + (next ?? '');
          i++;
        } else if (ch === '$' && next === '{') {
          exprDepth.push(0);
          mode = 'code';
          out += ch + next;
          i++;
        } else {
          if (ch === '`') mode = 'code';
          out += ch;
        }
        break;
    }
  }
  return out;
}

function findMatches(content: string, pattern: RegExp): Array<{ line: number; text: string }> {
  const hits: Array<{ line: number; text: string }> = [];
  const lines = content.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    pattern.lastIndex = 0; // 全局正则 test() 有状态，逐行前必须复位
    if (pattern.test(line)) hits.push({ line: i + 1, text: line.trim() });
  }
  return hits;
}

describe('GUI 地基约定（gui/src 递归扫描，对新增组件自动生效）', () => {
  const allFiles = walk(GUI_SRC);

  it('扫描面本身非空（空集会说谎）', () => {
    const tsFiles = allFiles.filter((f) => /\.(ts|tsx)$/.test(f));
    const cssFiles = allFiles.filter((f) => f.endsWith('.css'));
    assert.ok(tsFiles.length >= 3, `gui/src 下应至少有 3 个 ts/tsx 文件，实得 ${tsFiles.length}`);
    assert.ok(cssFiles.length >= 1, 'gui/src 下应至少有 1 个 css 文件');
    assert.ok(fs.existsSync(TOKENS_CSS), 'tokens.css 必须存在——它是唯一的裸色值宿主');
  });

  it('正向对照：探测器能命中已知样本（防探测器自身失效）', () => {
    const tokens = fs.readFileSync(TOKENS_CSS, 'utf8');
    assert.ok(RAW_HEX_COLOR.test(tokens), '裸色探测器必须能在 tokens.css 里命中十六进制色');
    RAW_HEX_COLOR.lastIndex = 0;

    const catalog = fs.readFileSync(path.join(GUI_SRC, 'i18n', 'zh-CN.ts'), 'utf8');
    assert.ok(CJK.test(stripComments(catalog)), '中文探测器必须能在消息目录的字符串里命中中文');
  });

  it('(a) 除 theme/tokens.css 外无裸十六进制色值', () => {
    const violations: string[] = [];
    for (const file of allFiles) {
      if (path.resolve(file) === path.resolve(TOKENS_CSS)) continue;
      const content = fs.readFileSync(file, 'utf8');
      for (const hit of findMatches(content, RAW_HEX_COLOR)) {
        violations.push(`${path.relative(REPO_ROOT, file)}:${hit.line}  ${hit.text}`);
      }
    }
    assert.deepEqual(violations, [], `裸色值必须改走语义令牌：\n${violations.join('\n')}`);
  });

  it('(b) 除 i18n/ 外的 ts/tsx 非注释区域无中文（文案必须进消息目录走 t()）', () => {
    const violations: string[] = [];
    for (const file of allFiles) {
      if (!/\.(ts|tsx)$/.test(file)) continue;
      if (path.resolve(file).startsWith(path.resolve(I18N_DIR) + path.sep)) continue;
      const stripped = stripComments(fs.readFileSync(file, 'utf8'));
      for (const hit of findMatches(stripped, CJK)) {
        violations.push(`${path.relative(REPO_ROOT, file)}:${hit.line}  ${hit.text}`);
      }
    }
    assert.deepEqual(violations, [], `非注释区域出现中文：\n${violations.join('\n')}`);
  });
});
