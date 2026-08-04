/**
 * 冒烟套的独立环境：临时 COAGENTHUB_HOME + 假 PG（PGlite over TCP）+
 * 随机端口守护 + 假 Claude CLI。
 *
 * 每个规格文件起一套自己的环境（beforeAll/afterAll 配对），互不共享——
 * 断线规格会停守护，任务流规格会改状态，共享环境会把顺序耦合埋进冒烟套。
 *
 * 端口纪律：一律 COAGENTHUB_PORT=0（本机 7317 被演示守护占用，不许打扰），
 * 实际端口从 `coagent gui --no-open --json` 的 url 里取。断线规格重启守护时
 * 必须用 COAGENTHUB_PORT=<实得端口> 钉住原端口——页面 origin 已定，PORT=0
 * 重启会换端口，浏览器那侧永远重连不上。
 */
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startFakePgServer, type FakePgServer } from '../../helpers/pg-server.js';
import { cliEnv } from '../../helpers/cli-env.js';
import { removeTempDir } from '../../helpers/tmpdir.js';

const ROOT = path.resolve(fileURLToPath(import.meta.url), '../../../..');
const CLI = path.join(ROOT, 'src', 'cli', 'index.ts');
const FAKE_CLI = path.join(ROOT, 'test', 'helpers', 'fake-claude-cli.mjs');

export interface CliResult {
  code: number;
  stdout: string;
  stderr: string;
}

export interface GuiEnv {
  /** 一次性登录 URL（/auth?ticket=…）。只许核销一次。 */
  loginUrl: string;
  /** http://127.0.0.1:<port> */
  baseUrl: string;
  /** 守护实际监听的端口（重启守护时用它钉住 COAGENTHUB_PORT） */
  port: number;
  dataRoot: string;
  runCli: (args: string[], extraEnv?: Record<string, string>) => Promise<CliResult>;
  /** 建一个临时目录当 Agent cwd，afterAll 时随环境一起清理 */
  mkTempDir: (prefix: string) => string;
  stop: () => Promise<void>;
}

export interface GuiEnvOptions {
  /**
   * COAGENT_FAKE_BEHAVIOR 覆盖（28 号票三档冒烟：leader 拆带 repos 的子任务）。
   * 守护进程从首次 CLI 调用继承此环境变量，之后改不了——要换行为档就换环境。
   * 缺省保持既有各冒烟的 `{ worker: {} }`。
   */
  behavior?: Record<string, unknown>;
}

export async function startGuiEnv(name: string, options: GuiEnvOptions = {}): Promise<GuiEnv> {
  const pgServer: FakePgServer = await startFakePgServer();
  const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), `coagent-e2e-${name}-`));
  const extraDirs: string[] = [];

  const runCli = (args: string[], extraEnv: Record<string, string> = {}): Promise<CliResult> =>
    new Promise((resolve) => {
      execFile(
        process.execPath,
        ['--import', 'tsx', CLI, ...args],
        {
          cwd: ROOT,
          timeout: 120_000,
          windowsHide: true,
          encoding: 'utf8' as const,
          maxBuffer: 16 * 1024 * 1024,
          env: cliEnv({
            dataRoot,
            pgUrl: pgServer.url,
            extraEnv: {
              COAGENTHUB_CLAUDE_COMMAND: process.execPath,
              COAGENTHUB_CLAUDE_COMMAND_ARGS: JSON.stringify([FAKE_CLI]),
              // worker 键必须在：假 CLI 靠它认领 Worker 流程，缺了任务会 blocked
              COAGENT_FAKE_BEHAVIOR: JSON.stringify(options.behavior ?? { worker: {} }),
              ...extraEnv,
            },
          }),
        },
        (error, stdout, stderr) => {
          const code =
            error && typeof (error as NodeJS.ErrnoException).code === 'number'
              ? (error as unknown as { code: number }).code
              : error
                ? 1
                : 0;
          resolve({ code, stdout: String(stdout), stderr: String(stderr) });
        },
      );
    });

  // gui --no-open --json 自动拉起守护并返回一次性登录 URL——与用户的正门同一条路
  const minted = await runCli(['gui', '--no-open', '--json']);
  if (minted.code !== 0) {
    await pgServer.stop().catch(() => undefined);
    removeTempDir(dataRoot);
    throw new Error(`coagent gui 启动失败（exit ${minted.code}）：\n${minted.stderr}\n${minted.stdout}`);
  }
  const payload = JSON.parse(minted.stdout) as { url: string };
  const url = new URL(payload.url);

  return {
    loginUrl: payload.url,
    baseUrl: url.origin,
    port: Number(url.port),
    dataRoot,
    runCli,
    mkTempDir: (prefix: string): string => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), `coagent-e2e-${prefix}-`));
      extraDirs.push(dir);
      return dir;
    },
    stop: async (): Promise<void> => {
      await runCli(['daemon', 'stop', '--quiet']).catch(() => undefined);
      await pgServer.stop().catch(() => undefined);
      for (const dir of extraDirs) removeTempDir(dir);
      removeTempDir(dataRoot);
    },
  };
}

/** JSON stdout 解析，失败时把退出码与两路输出一并抛出来（省得对着空报错猜）。 */
export function cliJson<T>(result: CliResult): T {
  try {
    return JSON.parse(result.stdout) as T;
  } catch (error) {
    throw new Error(
      `stdout 不是合法 JSON（退出码 ${result.code}）：\n${result.stdout}\n--- stderr ---\n${result.stderr}`,
      { cause: error },
    );
  }
}
