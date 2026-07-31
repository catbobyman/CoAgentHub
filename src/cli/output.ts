import { EXIT_OK, toCoagentError } from '../shared/errors.js';

/**
 * CLI 输出纪律（SPEC §13）。
 *
 * stdout 只出结果与结构化数据；stderr 出进度、警告、日志、错误。
 * 这样 `coagent status --json | jq` 永远能工作，哪怕同时有进度输出。
 * 后续票新增命令一律经这里输出，不要直接 console.log。
 */
export interface OutputOptions {
  /** --json：stdout 输出单个 JSON 对象 */
  json?: boolean;
  /** --jsonl：有限结果为一行，流式结果每项一行 */
  jsonl?: boolean;
  /** --quiet：压制非必要的人类可读输出 */
  quiet?: boolean;
}

export function printResult(data: unknown, human: () => string, options: OutputOptions): void {
  if (options.jsonl) {
    process.stdout.write(JSON.stringify(data) + '\n');
    return;
  }
  if (options.json) {
    process.stdout.write(JSON.stringify(data, null, 2) + '\n');
    return;
  }
  if (options.quiet) return;
  process.stdout.write(human() + '\n');
}

/**
 * 流式结果里的一条（`watch` 的事件、`logs` 的一行）。
 *
 * 与 printResult 的差别只在 `--quiet`：**流式结果不被 quiet 压制**。
 * 理由与 `daemon logs` 一样——这些行本身就是用户要的东西，压掉它命令就什么也不做了；
 * `--quiet` 的含义是"少说废话"，不是"别干活"。JSON 形态优先，便于 `| jq`。
 */
export function printStreamItem(data: unknown, human: () => string, options: OutputOptions): void {
  process.stdout.write((options.json || options.jsonl ? JSON.stringify(data) : human()) + '\n');
}

/** 进度/提示信息，永远走 stderr。 */
export function printProgress(message: string, options: OutputOptions = {}): void {
  if (options.quiet || options.json || options.jsonl) return;
  process.stderr.write(message + '\n');
}

/**
 * 统一错误出口：打中文说明到 stderr，返回稳定退出码，绝不打堆栈。
 *
 * 这是"Docker 未运行时报清晰的前置依赖错误，而非堆栈"这条验收项的执法点。
 * 只有在 COAGENTHUB_DEBUG=1 时才附带堆栈，供开发排查。
 */
export function reportError(error: unknown, options: OutputOptions = {}): number {
  const coagentError = toCoagentError(error);

  if (options.jsonl) {
    process.stdout.write(
      JSON.stringify({
        error: {
          code: coagentError.code,
          message: coagentError.message,
          details: coagentError.details,
        },
      }) + '\n',
    );
  } else if (options.json) {
    process.stdout.write(
      JSON.stringify(
        { error: { code: coagentError.code, message: coagentError.message, details: coagentError.details } },
        null,
        2,
      ) + '\n',
    );
  } else {
    process.stderr.write(`错误：${coagentError.message}\n`);
  }

  if (process.env.COAGENTHUB_DEBUG === '1') {
    process.stderr.write(String((error as Error)?.stack ?? error) + '\n');
  }
  return coagentError.exitCode;
}

/** 包裹命令处理器：捕获一切异常，转成中文错误与稳定退出码。 */
export async function runCommand(
  options: OutputOptions,
  handler: () => Promise<number | void>,
): Promise<void> {
  try {
    const code = await handler();
    process.exitCode = code ?? EXIT_OK;
  } catch (error) {
    process.exitCode = reportError(error, options);
  }
}
