import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CoagentError } from '../shared/errors.js';
import type { KernelConfig } from '../shared/config.js';
import {
  clearDaemonState,
  isProcessAlive,
  readDaemonState,
  type DaemonState,
} from '../kernel/daemon-state.js';

export interface DaemonProbe {
  running: boolean;
  state: DaemonState | null;
  health?: { status: string; version: string; pid: number; uptimeSec: number };
}

/** 向守护进程发一次 HTTP 请求，超时即视为不可达。 */
async function fetchWithTimeout(url: string, init: RequestInit = {}, timeoutMs = 3000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

export function daemonBaseUrl(state: DaemonState): string {
  return `http://${state.host}:${state.port}`;
}

/**
 * 判断守护进程是否真的在运行。
 *
 * 两道关：daemon.json 里的 pid 还活着（挡掉残留文件），且 HTTP health 的 pid 与之
 * 一致（挡掉 pid 复用——别的程序恰好占了这个 pid）。任一不过就当作没运行，
 * 并清掉陈旧的状态文件，让下一次 start 走全新启动路径。
 */
export async function probeDaemon(config: KernelConfig): Promise<DaemonProbe> {
  const state = readDaemonState(config.paths);
  if (!state) return { running: false, state: null };

  if (!isProcessAlive(state.pid)) {
    clearDaemonState(config.paths);
    return { running: false, state: null };
  }

  try {
    const res = await fetchWithTimeout(`${daemonBaseUrl(state)}/api/health`);
    if (!res.ok) return { running: false, state };
    const health = (await res.json()) as DaemonProbe['health'];
    if (health?.pid !== state.pid) return { running: false, state };
    return { running: true, state, health };
  } catch {
    return { running: false, state };
  }
}

/** 解析守护进程入口文件；同时支持 dist 运行与 tsx 源码运行。 */
function resolveDaemonEntry(): { entry: string; isTypeScript: boolean } {
  const here = path.dirname(fileURLToPath(import.meta.url));
  // 编译后：dist/cli/ → dist/kernel/daemon-entry.js
  const compiled = path.resolve(here, '..', 'kernel', 'daemon-entry.js');
  if (fs.existsSync(compiled)) return { entry: compiled, isTypeScript: false };
  // 开发态：src/cli/ → src/kernel/daemon-entry.ts
  const source = path.resolve(here, '..', 'kernel', 'daemon-entry.ts');
  if (fs.existsSync(source)) return { entry: source, isTypeScript: true };
  throw new CoagentError('internal', '找不到守护进程入口文件 daemon-entry');
}

export interface StartDaemonOptions {
  config: KernelConfig;
  /** 等待守护进程就绪的上限；首次要拉 PG 镜像，默认给足 */
  timeoutMs?: number;
  onProgress?: (message: string) => void;
}

/**
 * 以 detached 子进程方式拉起守护进程，并等它真正就绪。
 *
 * Windows 要点：
 * - 用参数数组 spawn，不走 shell —— 路径含空格/中文照样安全；
 * - detached + unref，父 CLI 退出后守护进程继续活着；
 * - windowsHide 避免弹控制台窗口；
 * - stdio 直接绑到日志文件的 fd，子进程不依赖父进程的管道存活。
 */
export async function startDaemon(options: StartDaemonOptions): Promise<DaemonState> {
  const { config } = options;
  const timeoutMs = options.timeoutMs ?? 10 * 60 * 1000;
  const onProgress = options.onProgress ?? (() => undefined);

  fs.mkdirSync(config.paths.logs, { recursive: true });
  const logFd = fs.openSync(config.paths.daemonLogFile, 'a');

  const { entry, isTypeScript } = resolveDaemonEntry();
  const args = isTypeScript ? ['--import', 'tsx', entry] : [entry];

  const child = spawn(process.execPath, args, {
    detached: true,
    windowsHide: true,
    stdio: ['ignore', logFd, logFd],
    env: process.env,
  });

  let exitInfo: { code: number | null; signal: string | null } | null = null;
  child.once('exit', (code, signal) => {
    exitInfo = { code, signal };
  });
  child.unref();

  const deadline = Date.now() + timeoutMs;
  let announced = false;

  while (Date.now() < deadline) {
    // 子进程提前退出 = 启动失败，去日志里取出中文原因给用户，而不是干等超时
    if (exitInfo !== null) {
      fs.closeSync(logFd);
      throw startupFailure(config, exitInfo);
    }

    const probe = await probeDaemon(config);
    if (probe.running && probe.state) {
      fs.closeSync(logFd);
      return probe.state;
    }

    if (!announced && Date.now() - (deadline - timeoutMs) > 3000) {
      announced = true;
      onProgress('守护进程启动中（首次运行需要拉取 PostgreSQL 镜像，可能需要几分钟）…');
    }
    await new Promise((r) => setTimeout(r, 300));
  }

  fs.closeSync(logFd);
  throw new CoagentError(
    'timeout',
    `等待守护进程就绪超时（${Math.round(timeoutMs / 1000)} 秒）。请查看日志：${config.paths.daemonLogFile}`,
    { details: { logFile: config.paths.daemonLogFile } },
  );
}

/**
 * 守护进程启动失败时，从日志尾部提取最后一条中文错误说明。
 *
 * 目的：把"Docker 没起"这类前置依赖问题原样转述给用户，而不是让 CLI 只说
 * "子进程退出码 7"，更不是把 Node 堆栈甩出来。
 */
function startupFailure(
  config: KernelConfig,
  exitInfo: { code: number | null; signal: string | null },
): CoagentError {
  const tail = readLogTail(config.paths.daemonLogFile, 40);
  const errorLine = [...tail]
    .reverse()
    .find((line) => line.includes('[error]') && line.includes('守护进程启动失败'));

  const reason = errorLine
    ? errorLine.slice(errorLine.indexOf('守护进程启动失败')).replace('守护进程启动失败：', '')
    : null;

  // 退出码 7 = precondition_failed（见 shared/errors.ts）
  const code = exitInfo.code === 7 ? 'precondition_failed' : 'internal';
  return new CoagentError(
    code,
    reason
      ? `守护进程启动失败：${reason}`
      : `守护进程启动失败（退出码 ${exitInfo.code ?? exitInfo.signal}）。详见日志：${config.paths.daemonLogFile}`,
    { details: { exitCode: exitInfo.code, logFile: config.paths.daemonLogFile } },
  );
}

export function readLogTail(logFile: string, lines: number): string[] {
  try {
    const content = fs.readFileSync(logFile, 'utf8');
    const all = content.split(/\r?\n/).filter((l) => l.length > 0);
    return all.slice(-lines);
  } catch {
    return [];
  }
}

export interface StopDaemonResult {
  wasRunning: boolean;
  pid?: number;
}

/**
 * 停止守护进程。
 *
 * 优先走 HTTP 优雅停机（内核自己收尾：关 API、关连接池、清状态文件）。
 * Windows 上没有真正的 SIGTERM，process.kill 等同于强杀，所以只在 HTTP 路径
 * 失败时才用它兜底。
 */
export async function stopDaemon(
  config: KernelConfig,
  timeoutMs = 15_000,
): Promise<StopDaemonResult> {
  const probe = await probeDaemon(config);

  if (!probe.running) {
    if (probe.state) clearDaemonState(config.paths);
    return { wasRunning: false };
  }

  const state = probe.state!;
  try {
    await fetchWithTimeout(`${daemonBaseUrl(state)}/api/daemon/stop`, { method: 'POST' });
  } catch {
    /* 连接在停机过程中被切断是正常的 */
  }

  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isProcessAlive(state.pid)) {
      clearDaemonState(config.paths);
      return { wasRunning: true, pid: state.pid };
    }
    await new Promise((r) => setTimeout(r, 200));
  }

  // 优雅停机没在时限内完成，强杀兜底
  try {
    process.kill(state.pid, 'SIGKILL');
  } catch {
    /* 可能刚好自己退了 */
  }
  clearDaemonState(config.paths);
  return { wasRunning: true, pid: state.pid };
}

/** 确保守护进程在运行；未运行时按需自动拉起（SPEC §13：守护未运行自动拉起）。 */
export async function ensureDaemon(
  config: KernelConfig,
  options: { autoStart: boolean; onProgress?: (message: string) => void },
): Promise<DaemonState> {
  const probe = await probeDaemon(config);
  if (probe.running && probe.state) return probe.state;

  if (!options.autoStart) {
    throw new CoagentError(
      'precondition_failed',
      '守护进程未运行。请先执行 `coagent daemon start`（或去掉 --no-daemon-start 让其自动拉起）。',
    );
  }

  options.onProgress?.('守护进程未运行，正在自动拉起…');
  return startDaemon({ config, onProgress: options.onProgress });
}
