import path from 'node:path';
import type { Command } from 'commander';
import { CoagentError, EXIT_USAGE } from '../shared/errors.js';
import type { OutputOptions } from './output.js';

export interface ScriptOptions extends OutputOptions {
  /** API 请求或命令等待上限；只在调用者显式给出 --timeout 时存在。 */
  timeoutMs?: number;
  /** 解析完命令时即开始计时；所有连接、请求与等待共享这一绝对截止时间。 */
  deadlineAt?: number;
}

/**
 * 通用脚本协议选项（SPEC §13）。
 *
 * 独立成文件是为了让每个命令模块都能直接用，而不必由入口一层层往下传——
 * 它们是纯函数，传下去只会变成三个"只是转手"的中间人。
 * 19 号票补齐 `--jsonl` / `--yes` / `--wait` 等其余项时也加在这里。
 */
export function addScriptOptions(command: Command): Command {
  return command
    .option('--json', '以 JSON 输出结果到 stdout')
    .option('--jsonl', '每行一个紧凑 JSON 记录（脚本协议）')
    .option('--quiet', '压制非必要的人类可读输出')
    .option('--workspace <目录>', '覆盖 CoAgentHub 数据根（等价 COAGENTHUB_HOME）');
}

/**
 * 根命令公开完整的统一脚本协议。
 *
 * 这些选项放在根命令上后，Commander 允许它们写在子命令前或后；具体命令是否
 * 真的有对应语义，由 {@link validateProtocolOptionScope} 在执行前检查。这样既不
 * 会因为书写位置不同而分叉，也不会把不相关的选项静默吞掉。
 */
export function addGlobalProtocolOptions(command: Command): Command {
  addScriptOptions(command);
  return command
    .option('--yes', '确认不可逆或大范围操作')
    .option('--wait', '等待命令达到终态后返回')
    .option('--no-wait', '明确选择启动后立即返回')
    .option('--timeout <秒>', 'API 请求或命令等待上限（必须为正数秒）')
    .option('--project <项目>', '项目上下文：id、名称或 project:<id>')
    .option('--team <团队>', '团队上下文：id、名称或 team:<id>')
    .option('--no-daemon-start', '守护进程未运行时不自动拉起');
}

function rootOf(command: Command): Command {
  let current = command;
  while (current.parent !== null) current = current.parent;
  return current;
}

/** 返回不含根命令名的确定性命令路径，例如 `task list`。 */
function commandPath(command: Command): string {
  const names: string[] = [];
  for (let current: Command | null = command; current?.parent; current = current.parent) {
    names.unshift(current.name());
  }
  return names.join(' ');
}

/** Commander 不暴露正负布尔选项各自的来源；冲突判断需要看原始 long flag。 */
export function hasExplicitOption(command: Command, flag: string): boolean {
  // Commander 在运行时保存原始 argv，但其公开类型没有暴露 rawArgs。
  const argv = (rootOf(command) as Command & { rawArgs?: string[] }).rawArgs ?? [];
  const terminator = argv.indexOf('--');
  const optionArgs = terminator < 0 ? argv : argv.slice(0, terminator);
  return optionArgs.some((arg: string) => arg === flag || arg.startsWith(`${flag}=`));
}

/**
 * “设了但没生效”是脚本协议红线。根选项虽然在任意位置都可解析，但只有下列
 * 命令具备相应语义；其余命令必须在任何 I/O 之前以 usage exit 2 拒绝。
 */
export function validateProtocolOptionScope(command: Command): void {
  const path = commandPath(command);
  const allowed = new Map<string, ReadonlySet<string> | 'network'>([
    ['--yes', new Set(['emergency-stop'])],
    ['--wait', new Set(['do'])],
    ['--no-wait', new Set(['do'])],
    ['--project', new Set(['do', 'task list', 'task create', 'team spawn'])],
    ['--team', new Set(['do', 'task list', 'task create'])],
    ['--timeout', 'network'],
  ]);

  for (const [flag, scopes] of allowed) {
    if (!hasExplicitOption(command, flag)) continue;
    const accepted =
      scopes === 'network'
        ? path !== 'daemon logs'
        : scopes.has(path);
    if (!accepted) {
      command.error(`命令 ${path || 'coagent'} 不支持选项 ${flag}`, {
        exitCode: EXIT_USAGE,
        code: 'commander.invalidArgument',
      });
    }
  }

  if (
    hasExplicitOption(command, '--no-daemon-start') &&
    (path === 'daemon' || path.startsWith('daemon '))
  ) {
    command.error(`命令 ${path} 不会自动拉起守护进程，不支持选项 --no-daemon-start`, {
      exitCode: EXIT_USAGE,
      code: 'commander.invalidArgument',
    });
  }
}

/** 在任何 action/loadConfig 之前应用数据根覆写；daemon 子进程会自然继承该环境。 */
export function applyWorkspaceOption(command: Command): void {
  const raw = command.optsWithGlobals().workspace;
  if (raw === undefined) return;
  if (typeof raw !== 'string' || raw.trim() === '') {
    command.error('选项 --workspace 必须是非空目录', {
      exitCode: EXIT_USAGE,
      code: 'commander.invalidArgument',
    });
  }
  process.env.COAGENTHUB_HOME = path.resolve(raw.trim());
}

/** 读取脚本选项：合并父命令的同名选项，两种书写位置都生效。 */
export function scriptOptions(command: Command): ScriptOptions {
  const opts = command.optsWithGlobals();
  if (opts.json && opts.jsonl) {
    command.error('选项 --json 与 --jsonl 不能同时使用', {
      exitCode: EXIT_USAGE,
      code: 'commander.conflictingOption',
    });
  }
  let timeoutMs: number | undefined;
  if (opts.timeout !== undefined) {
    const raw = String(opts.timeout);
    const seconds = raw.trim() === '' ? Number.NaN : Number(raw);
    if (!Number.isFinite(seconds) || seconds <= 0) {
      command.error(`选项 --timeout 必须是正数秒数，实得 "${raw}"`, {
        exitCode: EXIT_USAGE,
        code: 'commander.invalidArgument',
      });
    }
    timeoutMs = seconds * 1000;
  }

  return {
    json: Boolean(opts.json),
    jsonl: Boolean(opts.jsonl),
    quiet: Boolean(opts.quiet),
    ...(timeoutMs === undefined ? {} : { timeoutMs, deadlineAt: Date.now() + timeoutMs }),
  };
}

/** connectToKernel 只依赖 OutputOptions 契约；这里集中取出 scriptOptions 附带的请求时限。 */
export function requestTimeoutMs(options: OutputOptions): number | undefined {
  return (options as ScriptOptions).timeoutMs;
}

/** 显式 --timeout 对应的命令级绝对截止时间。 */
export function requestDeadlineAt(options: OutputOptions): number | undefined {
  return (options as ScriptOptions).deadlineAt;
}

/**
 * 返回命令总预算的剩余毫秒数。到点后在进入下一阶段前立刻失败，不能给后续
 * daemon probe、REST 请求或 WebSocket 再发一份完整预算。
 */
export function remainingRequestTimeoutMs(options: OutputOptions): number | undefined {
  const timeoutMs = requestTimeoutMs(options);
  const deadlineAt = requestDeadlineAt(options);
  if (timeoutMs === undefined || deadlineAt === undefined) return timeoutMs;
  const remaining = Math.ceil(deadlineAt - Date.now());
  if (remaining <= 0) {
    throw new CoagentError('timeout', `命令总时限已耗尽（${timeoutMs} 毫秒）。`, {
      details: { timeoutMs, deadlineAt },
    });
  }
  return Math.min(timeoutMs, remaining);
}

/**
 * 解析 --no-daemon-start（SPEC §13 脚本协议）。
 *
 * 不能用 optsWithGlobals：commander 给每个注册了 `--no-x` 的命令都预置了默认 true，
 * 而 optsWithGlobals 是父覆盖子，会把子命令上显式给的 false 又盖回 true。
 * 因此按"谁是命令行显式给的谁说了算"逐级找，只认 source === 'cli'。
 */
export function resolveAutoStart(command: Command): boolean {
  for (let cmd: Command | null = command; cmd; cmd = cmd.parent) {
    if (cmd.getOptionValueSource('daemonStart') === 'cli') {
      return cmd.opts().daemonStart !== false;
    }
  }
  return true;
}
