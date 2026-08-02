import { spawn } from 'node:child_process';
import type { Command } from 'commander';
import { EXIT_OK } from '../shared/errors.js';
import type { ApiClient } from './api-client.js';
import type { DaemonState } from '../kernel/daemon-state.js';
import { printProgress, printResult, runCommand, type OutputOptions } from './output.js';
import { addScriptOptions, resolveAutoStart, scriptOptions } from './options.js';

export interface GuiCommandContext {
  connect: (
    out: OutputOptions,
    autoStart: boolean,
  ) => Promise<{ client: ApiClient; state: DaemonState }>;
}

interface GuiTicketResponse {
  ticket: string;
  expiresAt: string;
  authPath: string;
}

/**
 * 按平台拉起默认浏览器。
 *
 * 三条纪律（都来自 daemon-control.ts 与 adapters/spawn.ts 的既有教训）：
 * - **参数数组、不走 shell**：`{shell:true}` 是 CVE-2024-27980 的入口。Windows 上
 *   `start` 是 cmd 内建命令，只能经 cmd.exe 调——URL 是我们自己拼的
 *   （host:port + 十六进制 ticket，无 & 无空格），不给 cmd 的元字符留活口。
 * - **detached + unref**：浏览器的生死与 CLI 无关，CLI 打完就走。
 * - **失败不炸命令**：拉不起浏览器降级为"把 URL 印出来让人自己开"——
 *   URL 本来就在输出里，opener 只是便利。
 */
function openInBrowser(url: string, onError: (message: string) => void): void {
  const [command, args] =
    process.platform === 'win32'
      ? ['cmd.exe', ['/c', 'start', '', url] as string[]]
      : process.platform === 'darwin'
        ? ['open', [url] as string[]]
        : ['xdg-open', [url] as string[]];
  try {
    const child = spawn(command, args, { detached: true, stdio: 'ignore', windowsHide: true });
    child.on('error', (error) => onError(String(error)));
    child.unref();
  } catch (error) {
    onError(String(error));
  }
}

/**
 * `coagent gui`：人打开 GUI 的唯一正门（16 号票）。
 *
 * 凭据链：持 Bearer 换一次性 ticket → 浏览器开 /auth?ticket=… → 内核核销、
 * 发 httpOnly cookie → 302 进 GUI。此后直开 localhost 即用；cookie 失效时
 * 401 文案会指回本命令。裁决与理由见 .scratch/v1/design/16-gui-credentials.md。
 */
export function registerGuiCommand(program: Command, context: GuiCommandContext): void {
  addScriptOptions(program.command('gui'))
    .description('打开本地 GUI（换一次性登录入口并拉起默认浏览器）')
    .option('--no-open', '只打印入口 URL，不拉起浏览器')
    .option('--no-daemon-start', '守护进程未运行时不自动拉起，直接报前置依赖错误')
    .action(async (_options, command: Command) => {
      const out = scriptOptions(command);
      await runCommand(out, async () => {
        const { client } = await context.connect(out, resolveAutoStart(command));
        const minted = await client.post<GuiTicketResponse>('/api/gui/tickets');
        const url = `${client.baseUrl}${minted.authPath}`;

        const wantOpen = command.optsWithGlobals().open !== false;
        // 不叫 opened：spawn 是异步的，失败回调晚于本输出，此刻只担保"尝试过拉起"
        let openAttempted = false;
        if (wantOpen) {
          openAttempted = true;
          openInBrowser(url, (message) => {
            printProgress(`拉不起默认浏览器（${message}），请手动打开上面的地址。`, out);
          });
        }

        printResult(
          { url, openAttempted, expiresAt: minted.expiresAt },
          () =>
            [
              `GUI 登录入口（一次性，两分钟内有效）：`,
              `  ${url}`,
              openAttempted
                ? `已尝试拉起默认浏览器；没弹出来就手动打开上面的地址。`
                : `按 --no-open 要求未拉起浏览器，请手动打开。`,
              `登录后 cookie 会留在浏览器里，此后直接开 ${client.baseUrl} 即可。`,
            ].join('\n'),
          out,
        );
        return EXIT_OK;
      });
    });
}
