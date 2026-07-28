import type { LogLevel } from './config.js';

const LEVEL_ORDER: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40 };

export interface Logger {
  debug: (message: string, extra?: unknown) => void;
  info: (message: string, extra?: unknown) => void;
  warn: (message: string, extra?: unknown) => void;
  error: (message: string, extra?: unknown) => void;
}

export interface CreateLoggerOptions {
  level?: LogLevel;
  /** 输出目标，默认 process.stderr —— 守护进程由父进程把它重定向到日志文件 */
  write?: (line: string) => void;
}

/**
 * 守护进程日志。
 *
 * 行格式：`2026-07-28T10:00:00.000Z [info] 消息 {附加JSON}`，人可读、grep 友好。
 * 面向用户的文案一律中文（项目约定）。日志走 stderr，stdout 留给 CLI 的结构化结果
 * （SPEC §13：stdout 只出结果/结构化数据，stderr 出进度/警告/日志）。
 */
export function createLogger(options: CreateLoggerOptions = {}): Logger {
  const min = LEVEL_ORDER[options.level ?? 'info'];
  const write = options.write ?? ((line: string) => process.stderr.write(line + '\n'));

  const emit = (level: LogLevel, message: string, extra?: unknown): void => {
    if (LEVEL_ORDER[level] < min) return;
    const suffix =
      extra === undefined ? '' : ` ${safeStringify(extra)}`;
    write(`${new Date().toISOString()} [${level}] ${message}${suffix}`);
  };

  return {
    debug: (m, e) => emit('debug', m, e),
    info: (m, e) => emit('info', m, e),
    warn: (m, e) => emit('warn', m, e),
    error: (m, e) => emit('error', m, e),
  };
}

function safeStringify(value: unknown): string {
  if (value instanceof Error) {
    return JSON.stringify({ name: value.name, message: value.message, stack: value.stack });
  }
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

/** 什么都不做的 logger，测试与库调用场景用。 */
export const silentLogger: Logger = {
  debug: () => undefined,
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
};
