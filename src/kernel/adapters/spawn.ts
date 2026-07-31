import fs from 'node:fs';
import path from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';
import { CoagentError } from '../../shared/errors.js';

/**
 * CLI 子进程的调起（三家适配器共用）。
 *
 * ## 为什么这里有一整套 Windows 特判
 *
 * Windows 是首要目标平台（SPEC §1.2），而 npm 全局安装的 CLI 在 Windows 上是
 * `xxx.cmd` 垫片而不是可执行文件。Node 从 18.20/20.12 起明确拒绝直接 spawn
 * `.cmd`/`.bat`（CVE-2024-27980），必须经 cmd.exe。而 `{ shell: true }` 这个看似
 * 现成的开关会把参数用空格拼成一整行**且不做任何转义**——我们的参数里有
 * 提示词、路径、JSON，全都带空格和元字符，拼完就是一堆乱命令。
 *
 * 所以这里自己做两件事：按 PATHEXT 解析出真实文件，以及在需要时手工构造
 * 一条正确转义的 cmd 命令行。Claude Code 的原生安装是 `claude.exe`，走不到这条路；
 * 但 12/14 号票的 Codex/Kimi 极可能是 `.cmd`，这层就是给它们准备的。
 */

/** Windows 上需要经 cmd.exe 调起的批处理扩展名。 */
const CMD_EXTENSIONS = new Set(['.cmd', '.bat']);

export function needsCmdShell(executable: string): boolean {
  return CMD_EXTENSIONS.has(path.extname(executable).toLowerCase());
}

/**
 * 按 MSVCRT 规则给单个参数加引号。
 *
 * **无条件加引号**，哪怕参数里没有空格。这不是啰嗦：cmd.exe 只在引号内才停止
 * 解释 `&` `|` `>` 这些元字符，一律引起来才有统一的安全性。曾经试过
 * "只给带空格的加引号 + 用 ^ 转义元字符"，实测在 `/s` 剥掉外层引号之后
 * `^` 与引号状态会互相干扰，`a^&b` 仍然被当成命令拼接。
 *
 * 反斜杠的要害：只有紧邻结尾引号时才需要成对翻倍，路径里的 `C:\a\b`
 * 不该被改写成 `C:\\a\\b`。
 */
function quoteArgument(arg: string): string {
  const escaped = arg.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\*)$/, '$1$1');
  return `"${escaped}"`;
}

/**
 * cmd.exe 在引号外会解释的字符，外加换行。
 *
 * 我们的策略是**拒绝**而不是转义：见 buildCmdShellInvocation 的说明。
 */
const CMD_UNSAFE = /[&|<>^()%!\r\n]/;

export interface CmdShellInvocation {
  command: string;
  args: string[];
  windowsVerbatimArguments: true;
}

/**
 * 构造经 cmd.exe 调起 `.cmd` 垫片的调用。
 *
 * `/d` 跳过 AutoRun 注册表脚本（否则用户机器上的 AutoRun 会污染子进程），
 * `/s` + 整行外加一对引号是 cmd 的既定配方：cmd 只剥掉最外层那对引号，
 * 其余原样交给目标程序。`windowsVerbatimArguments` 关掉 Node 的二次加工。
 *
 * ## 为什么带元字符的参数是**报错**而不是转义
 *
 * cmd.exe 的引号状态机与 `^` 转义会互相干扰，不存在一个对所有输入都正确的
 * 转义函数（这也正是 CVE-2024-24576 那一类漏洞的土壤）。与其写一个"大部分情况
 * 能用"的转义再在某个含 `%` 的提示词上悄悄拼出一条别的命令，不如在边界上
 * 直接拒绝，并告诉实现方走文件。
 *
 * 这条约束落到适配器上就是一条设计纪律：**自由文本一律经文件或 stdin，不进 argv**
 * （提示词用 `--append-system-prompt-file`，MCP 配置用 `--mcp-config <文件>`）。
 * 12/14 号票实现 Codex/Kimi 时请照此办理——那两家在 Windows 上大概率就是 `.cmd` 垫片。
 */
export function buildCmdShellInvocation(executable: string, args: string[]): CmdShellInvocation {
  for (const arg of args) {
    if (CMD_UNSAFE.test(arg)) {
      throw new CoagentError(
        'invalid_request',
        `命令行参数含 cmd.exe 元字符，无法安全地经 Windows 批处理垫片传递：${JSON.stringify(arg.slice(0, 120))}。` +
          `请改为经文件传入（如提示词用 --append-system-prompt-file、配置用 --mcp-config <文件>）。`,
        { details: { argument: arg.slice(0, 200) } },
      );
    }
  }
  const commandLine = `"${[executable, ...args].map(quoteArgument).join(' ')}"`;
  return {
    command: process.env.ComSpec ?? 'cmd.exe',
    args: ['/d', '/s', '/c', commandLine],
    windowsVerbatimArguments: true,
  };
}

/**
 * 在 PATH 上找出命令对应的真实文件。
 *
 * 给了路径分隔符就当成路径直接用；否则按 PATH × PATHEXT 扫。
 * 找不到返回 null，由调用方翻译成"CLI 没装"的前置依赖错误，
 * 而不是让 spawn 抛一个只有 ENOENT 的裸错误。
 *
 * ## Windows 上 PATHEXT 必须先于"无扩展名"试（12 号票实测踩出来的）
 *
 * npm 全局安装会在同一个目录里放**两个**同名文件：给 POSIX shell 用的无扩展名
 * sh 脚本（`codex`）和给 Windows 用的批处理垫片（`codex.cmd`）。若先试无扩展名，
 * 命中的是那个 sh 脚本——Node 直接 spawn 它会以 `%1 is not a valid Win32
 * application` 之类的错误失败，而症状是"CLI 明明装了却起不来"。
 * Windows 自己的命令解析同样只认 PATHEXT 里的扩展名，所以正确顺序是扩展名优先，
 * 无扩展名兜底（用于 `--command codex.cmd` 这种已经带了扩展名的写法）。
 */
export function resolveExecutable(
  command: string,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string | null {
  const isWindows = platform === 'win32';

  if (command.includes('/') || command.includes('\\')) {
    return fs.existsSync(command) ? path.resolve(command) : null;
  }

  const pathValue = env.PATH ?? env.Path ?? '';
  const directories = pathValue.split(path.delimiter).filter((d) => d.length > 0);
  const extensions = isWindows
    ? [...(env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD').split(';').filter((e) => e.length > 0), '']
    : [''];

  for (const directory of directories) {
    for (const extension of extensions) {
      const candidate = path.join(directory, command + extension);
      try {
        if (fs.statSync(candidate).isFile()) return candidate;
      } catch {
        /* 不存在，继续找 */
      }
    }
  }
  return null;
}

export interface SpawnCliOptions {
  command: string;
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  /** 给不到 CLI 时的中文说明（"请先安装 xxx"），会拼进前置依赖错误 */
  installHint: string;
}

/**
 * 拉起一个 CLI 子进程，stdio 全接管（stdin 用于注入消息，stdout 出 NDJSON）。
 *
 * POSIX 上把 CLI 建成独立进程组（但保留 stdio 且不 `unref`）：生命周期仍由内核
 * 持有，同时急停可以向 `-pid` 发信号，真正覆盖 CLI 派生的工具子进程。
 * Windows 没有这个信号语义，保持非 detached 并由 `taskkill /T` 收整棵树。
 */
export function spawnCli(options: SpawnCliOptions): ChildProcess {
  const resolved = resolveExecutable(options.command, options.env);
  if (resolved === null) {
    throw new CoagentError(
      'precondition_failed',
      `找不到可执行文件 "${options.command}"。${options.installHint}`,
      { details: { command: options.command } },
    );
  }

  if (process.platform === 'win32' && needsCmdShell(resolved)) {
    const invocation = buildCmdShellInvocation(resolved, options.args);
    return spawn(invocation.command, invocation.args, {
      cwd: options.cwd,
      env: options.env,
      windowsHide: true,
      windowsVerbatimArguments: invocation.windowsVerbatimArguments,
      stdio: ['pipe', 'pipe', 'pipe'],
      detached: false,
    });
  }

  return spawn(resolved, options.args, {
    cwd: options.cwd,
    env: options.env,
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'pipe'],
    detached: process.platform !== 'win32',
  });
}

export interface ExecCliResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

export type ProcessTreeKiller = (child: ChildProcess) => Promise<void>;

export interface ExecCliOptions {
  command: string;
  args: string[];
  env: NodeJS.ProcessEnv;
  cwd?: string;
  timeoutMs?: number;
  /** 外部进程边界的测试注入点；生产调用不传。 */
  spawnProcess?: (options: SpawnCliOptions) => ChildProcess;
  /** 进程树终止边界的测试注入点；生产调用不传。 */
  processTreeKiller?: ProcessTreeKiller;
  /** 强杀后等待 close 的宽限；仅测试缩短，生产默认 3 秒。 */
  killGraceMs?: number;
}

/**
 * 跑一条**一次性**的 CLI 命令并收集输出（探测版本、查登录态这类）。
 *
 * ## 为什么不直接用 `child_process.execFile`
 *
 * Windows 上 npm 装的 CLI 是 `.cmd` 垫片，`execFile('codex', …)` 会直接 ENOENT——
 * Node 拒绝 spawn `.cmd`（CVE-2024-27980），而 execFile 不走我们在 spawnCli 里
 * 搭的那套 cmd.exe 通道。12 号票在真机上踩到过：`codex --version` 报
 * `spawn codex ENOENT`，看着像"没装"，其实是装了但探测方式不对。
 *
 * 这个函数复用 {@link spawnCli} 的解析与垫片逻辑，所以三家一致。
 * **绝不能拿它去发模型调用**（SPEC §2 约束 2：探测不许烧额度）。
 */
export function execCli(options: ExecCliOptions): Promise<ExecCliResult> {
  return new Promise((resolve, reject) => {
    let child: ChildProcess;
    try {
      child = (options.spawnProcess ?? spawnCli)({
        command: options.command,
        args: options.args,
        cwd: options.cwd ?? process.cwd(),
        env: options.env,
        installHint: '',
      });
    } catch (error) {
      reject(error);
      return;
    }

    let stdout = '';
    let stderr = '';
    const onStdout = (chunk: string): void => {
      stdout += chunk;
    };
    const onStderr = (chunk: string): void => {
      stderr += chunk;
    };
    child.stdout?.setEncoding('utf8');
    child.stdout?.on('data', onStdout);
    child.stderr?.setEncoding('utf8');
    child.stderr?.on('data', onStderr);
    child.stdin?.end();

    // 超时要能与"跑完了但退出码非 0"区分开：两者的排查方向完全不同
    // （前者是 CLI 卡住/网络问题，后者是命令本身不认），而杀掉之后从 close 拿到的
    // 退出码长得一模一样。
    let settled = false;
    let timedOut = false;
    let resolveClosed!: () => void;
    const closed = new Promise<void>((resolveClose) => {
      resolveClosed = resolveClose;
    });
    const timeoutMs = options.timeoutMs ?? 20_000;
    let timer: NodeJS.Timeout | undefined;
    const cleanup = (): void => {
      if (timer !== undefined) clearTimeout(timer);
      child.off('error', onError);
      child.off('close', onClose);
      child.stdout?.off('data', onStdout);
      child.stderr?.off('data', onStderr);
    };
    const settle = (
      outcome: { ok: true; code: number | null } | { ok: false; error: unknown },
    ): void => {
      if (settled) return;
      settled = true;
      cleanup();
      if (outcome.ok) resolve({ code: outcome.code, stdout, stderr });
      else reject(outcome.error);
    };
    const onError = (error: Error): void => {
      resolveClosed();
      if (timedOut) return;
      settle({ ok: false, error });
    };
    const onClose = (code: number | null): void => {
      resolveClosed();
      if (timedOut) return;
      settle({ ok: true, code });
    };

    child.once('error', onError);
    child.once('close', onClose);
    timer = setTimeout(() => {
      if (settled) return;
      timedOut = true;
      clearTimeout(timer);
      void terminateProcessTreeAndWait(child, closed, {
        exitTimeoutMs: options.killGraceMs ?? 3_000,
        ...(options.processTreeKiller === undefined
          ? {}
          : { kill: options.processTreeKiller }),
        failureMessage: `执行 ${options.command} 超时，强制终止后进程仍未退出。`,
        details: { command: options.command, timeoutMs },
      }).then(
        () => settle({ ok: false, error: new Error(`执行超时（${timeoutMs}ms）后已终止`) }),
        (error: unknown) => settle({ ok: false, error }),
      );
    }, timeoutMs);
  });
}

/**
 * 精确终止一棵进程树（**只按 pid，绝不批量杀进程**）。
 *
 * ## 为什么不能只 `child.kill()`
 *
 * 经 `.cmd` 垫片调起时，我们手上的 pid 是 **cmd.exe** 的，真正在烧订阅额度的
 * CLI 进程是它的孙子（cmd.exe → node → codex.exe）。杀掉 cmd.exe 只会让孙子
 * 变成孤儿：内核以为自己停干净了，实际后台还有一个 CLI 进程在跑、在花钱，
 * 而且下次启动时会有两个进程抢同一份会话存档。
 *
 * Windows 上用 `taskkill /pid <pid> /T`（/T = 连同子孙）；POSIX 上 `spawnCli`
 * 会让直接子进程成为独立进程组组长，因此向负 pid 发信号覆盖整个进程组。
 */
export function posixProcessGroupTarget(pid: number): number {
  return -pid;
}

/**
 * taskkill 报错后的二次存活确认。只有 ESRCH 才能证明目标已经不存在；EPERM 等其余
 * 错误都按“仍可能存活”处理，宁可明确报失败，也不能在沙箱/权限拒绝时谎报急停成功。
 */
function processStillExists(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ESRCH';
  }
}

/**
 * 需要确认结果的进程树强杀：Windows 上等待 taskkill 给出结果，并对启动失败、
 * 非零退出或卡住做直接子进程兜底。普通 stop 与急停都应经
 * {@link terminateProcessTreeAndWait} 再确认直接子进程已经 close。
 */
export interface ForceKillProcessTreeOptions {
  /** 测试 OS 边界；生产调用不传。 */
  platform?: NodeJS.Platform;
  /** 测试 taskkill 启动失败；生产调用不传。 */
  taskkillCommand?: string;
  /** taskkill 自身的上限；仅测试缩短，生产默认 3 秒。 */
  taskkillTimeoutMs?: number;
  /** OS 进程边界的测试注入点；生产调用不传。 */
  taskkillSpawner?: (command: string, args: string[]) => ChildProcess;
  /** OS 存活探针的测试注入点；生产调用不传。 */
  processExists?: (pid: number) => boolean;
  /** POSIX 进程组信号的测试注入点；生产调用不传。 */
  processGroupSignaler?: (processGroup: number) => void;
}

export interface ConfirmedProcessTreeTerminationOptions {
  /** 发出整树强杀后，等待直接子进程 close 的上限。 */
  exitTimeoutMs: number;
  /** 外部进程边界的测试注入点；生产调用不传。 */
  kill?: ProcessTreeKiller;
  failureMessage: string;
  details?: Record<string, unknown>;
}

export async function forceKillProcessTree(
  child: ChildProcess,
  options: ForceKillProcessTreeOptions = {},
): Promise<void> {
  const pid = child.pid;
  if (pid === undefined || child.exitCode !== null || child.signalCode !== null) return;

  if ((options.platform ?? process.platform) !== 'win32') {
    try {
      const signalGroup =
        options.processGroupSignaler ??
        ((processGroup: number): void => {
          process.kill(processGroup, 'SIGKILL');
        });
      signalGroup(posixProcessGroupTarget(pid));
      return;
    } catch (error) {
      try {
        child.kill('SIGKILL');
      } catch {
        // 下面统一报告原始的进程组失败；直接子进程兜底也失败只会加强该结论。
      }
      const code =
        typeof error === 'object' && error !== null && 'code' in error
          ? String((error as { code?: unknown }).code)
          : null;
      // 初检与发信号之间孩子可能恰好自然退出：此时进程组已散（ESRCH），而对已死
      // 未回收的直接子进程 child.kill 仍返回 true，不能据此认定兜底成功、也不能
      // 直接误报失败——必须再问一次 OS。只有进程确实不存在，急停目的才算已达成。
      // 反之，非 spawnCli 起的孩子没有独立进程组，ESRCH 不证明树已死：进程仍在时
      // 维持显式失败，绝不谎报急停成功。
      if (code === 'ESRCH' && !(options.processExists ?? processStillExists)(pid)) return;
      throw new CoagentError(
        'internal',
        `无法确认 pid ${pid} 的 POSIX 进程组已终止：${error instanceof Error ? error.message : String(error)}。`,
        { details: { pid, processGroup: posixProcessGroupTarget(pid), code }, cause: error },
      );
    }
  }

  const outcome = await new Promise<
    { ok: true } | { ok: false; reason: string; exitCode?: number | null }
  >((resolve) => {
    let settled = false;
    let timer: NodeJS.Timeout | undefined;
    let killer: ChildProcess | null = null;
    const cleanup = (): void => {
      if (timer !== undefined) clearTimeout(timer);
      killer?.off('error', onError);
      killer?.off('close', onClose);
    };
    const finish = (
      result: { ok: true } | { ok: false; reason: string; exitCode?: number | null },
      terminateKiller = false,
    ): void => {
      if (settled) return;
      settled = true;
      cleanup();
      if (!terminateKiller || killer === null) {
        resolve(result);
        return;
      }

      let terminationFailure: string | null = null;
      try {
        if (!killer.kill('SIGKILL')) terminationFailure = '终止 taskkill 自身时未能发出信号';
      } catch (error) {
        terminationFailure =
          `终止 taskkill 自身失败：${error instanceof Error ? error.message : String(error)}`;
      }
      resolve(
        terminationFailure === null || result.ok
          ? result
          : { ...result, reason: `${result.reason}；${terminationFailure}` },
      );
    };
    const onError = (error: Error): void => finish({ ok: false, reason: error.message });
    const onClose = (code: number | null): void =>
      finish(
        code === 0
          ? { ok: true }
          : { ok: false, reason: `taskkill 退出码 ${String(code)}`, exitCode: code },
      );
    const command = options.taskkillCommand ?? 'taskkill';
    const args = ['/pid', String(pid), '/T', '/F'];
    try {
      killer = options.taskkillSpawner
        ? options.taskkillSpawner(command, args)
        : spawn(command, args, { windowsHide: true, stdio: 'ignore' });
    } catch (error) {
      finish({
        ok: false,
        reason: error instanceof Error ? error.message : String(error),
      });
      return;
    }
    killer.once('error', onError);
    killer.once('close', onClose);
    timer = setTimeout(
      () => finish({ ok: false, reason: 'taskkill 超时' }, true),
      Math.max(1, options.taskkillTimeoutMs ?? 3_000),
    );
  });

  if (outcome.ok) return;

  // 初检与 taskkill 之间目标可能自然退出；taskkill 此时会以非零退出，但急停目的已经
  // 达成。必须重新问 OS，而不能把这个正常竞态误报为内部故障。
  if (!(options.processExists ?? processStillExists)(pid)) return;

  // 目标仍活着时，直接子进程强杀只做资源兜底，不能把“整棵树未确认”洗成成功。
  // 尤其 taskkill 因沙箱/权限被拒绝时，孙进程仍可能在后台运行并继续消耗额度。
  child.kill('SIGKILL');
  throw new CoagentError(
    'internal',
    `无法确认 pid ${pid} 的整棵进程树已终止：${outcome.reason}。`,
    { details: { pid, ...outcome } },
  );
}

/**
 * 强杀整棵进程树，并确认直接子进程在有界时间内真正退出。
 *
 * `taskkill`/`kill(2)` 接受了信号不等于 ChildProcess 已 close；调用方只有经过这道
 * 确认，才可以把会话标成已停。强杀本身失败时保留原错误，等待超时才生成统一错误。
 */
export async function terminateProcessTreeAndWait(
  child: ChildProcess,
  exited: Promise<unknown>,
  options: ConfirmedProcessTreeTerminationOptions,
): Promise<void> {
  await (options.kill ?? forceKillProcessTree)(child);

  let timer: NodeJS.Timeout | undefined;
  try {
    const outcome = await Promise.race([
      exited.then(() => 'exited' as const),
      new Promise<'timeout'>((resolve) => {
        timer = setTimeout(() => resolve('timeout'), Math.max(1, options.exitTimeoutMs));
      }),
    ]);
    if (outcome === 'timeout') {
      throw new CoagentError('internal', options.failureMessage, {
        details: {
          pid: child.pid,
          exitTimeoutMs: options.exitTimeoutMs,
          ...(options.details ?? {}),
        },
      });
    }
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}
