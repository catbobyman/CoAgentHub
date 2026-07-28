import type { Command } from 'commander';
import type { OutputOptions } from './output.js';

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
    .option('--quiet', '压制非必要的人类可读输出');
}

/** 读取脚本选项：合并父命令的同名选项，两种书写位置都生效。 */
export function scriptOptions(command: Command): OutputOptions {
  const opts = command.optsWithGlobals();
  return { json: Boolean(opts.json), quiet: Boolean(opts.quiet) };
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
