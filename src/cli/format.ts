/**
 * 人类可读输出的排版工具。
 *
 * 独立成文件的理由：19 号票要把命令面铺满，届时每个命令都要渲染对象摘要。
 * 排版规则集中在这里，各命令只负责挑字段，输出风格才不会各写各的。
 */

/** 秒数 → 中文时长。 */
export function formatDuration(seconds: number): string {
  if (seconds < 60) return `${seconds} 秒`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)} 分 ${seconds % 60} 秒`;
  return `${Math.floor(seconds / 3600)} 小时 ${Math.floor((seconds % 3600) / 60)} 分`;
}

/**
 * 终端显示宽度：CJK 全角字符占两列。
 *
 * 项目所有面向用户的文案都是中文，字段名中英混排是常态；用 String.length 对齐
 * 会让整张表错位（'pid' 与 '已运行' 的 length 都是 3，实际占 3 列和 6 列）。
 */
export function displayWidth(text: string): number {
  let width = 0;
  for (const ch of text) {
    const cp = ch.codePointAt(0)!;
    width +=
      (cp >= 0x1100 && cp <= 0x115f) ||
      (cp >= 0x2e80 && cp <= 0xa4cf) ||
      (cp >= 0xac00 && cp <= 0xd7a3) ||
      (cp >= 0xf900 && cp <= 0xfaff) ||
      (cp >= 0xfe30 && cp <= 0xfe6f) ||
      (cp >= 0xff00 && cp <= 0xff60) ||
      (cp >= 0xffe0 && cp <= 0xffe6)
        ? 2
        : 1;
  }
  return width;
}

export type Field = [label: string, value: string];

/** 键值对齐输出。 */
export function formatFields(fields: Field[]): string {
  const width = Math.max(...fields.map(([label]) => displayWidth(label)));
  return fields
    .map(([label, value]) => `  ${label}${' '.repeat(width - displayWidth(label))}  ${value}`)
    .join('\n');
}
