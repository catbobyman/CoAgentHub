/**
 * NDJSON 行拆分（三家适配器共用）。
 *
 * 子进程 stdout 的分块边界与行边界毫无关系：一条 JSON 可能被劈成三块到达，
 * 三条也可能挤在一块里。天真地对每个 chunk 做 split('\n') 会把一半的事件解析失败，
 * 而失败的表现是"事件莫名其妙变成未识别行"——很难查。所以拆分必须是有状态的。
 */

export interface LineSplitter {
  (chunk: string): string[];
  /** 交出末尾没有换行的残行（进程退出时调用）。 */
  flush(): string[];
}

export interface LineSplitterOptions {
  /**
   * 单行上限。超过就地切断并吐出。
   *
   * 存在的理由是防御性的：CLI 若吐出一条没有换行的巨大输出（比如把整个二进制文件
   * 塞进工具结果），无上限的缓冲会把守护进程的内存吃光。宁可切断成畸形行——
   * 它会被归一化成 unrecognized 进日志，是可见的失败。
   */
  maxLineLength?: number;
}

const DEFAULT_MAX_LINE_LENGTH = 8 * 1024 * 1024;

export function createLineSplitter(options: LineSplitterOptions = {}): LineSplitter {
  const maxLineLength = options.maxLineLength ?? DEFAULT_MAX_LINE_LENGTH;
  let buffer = '';

  const splitter = ((chunk: string): string[] => {
    buffer += chunk;
    const lines: string[] = [];

    for (;;) {
      const index = buffer.indexOf('\n');
      if (index === -1) break;
      // Windows 管道上是 \r\n，行内容不该带回车
      const line = buffer.slice(0, index).replace(/\r$/, '');
      buffer = buffer.slice(index + 1);
      lines.push(line);
    }

    while (buffer.length > maxLineLength) {
      lines.push(buffer.slice(0, maxLineLength));
      buffer = buffer.slice(maxLineLength);
    }
    return lines;
  }) as LineSplitter;

  splitter.flush = (): string[] => {
    if (buffer.length === 0) return [];
    const rest = buffer.replace(/\r$/, '');
    buffer = '';
    return rest.length > 0 ? [rest] : [];
  };

  return splitter;
}
