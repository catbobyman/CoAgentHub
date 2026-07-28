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
    ? ['', ...(env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD').split(';').filter((e) => e.length > 0)]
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
 * `detached: false` 是刻意的：内核退出时子进程必须跟着走，绝不能留下孤儿
 * CLI 进程在后台烧用户的订阅额度。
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
    detached: false,
  });
}
