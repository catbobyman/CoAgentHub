import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CoagentError, toErrorCode } from '../shared/errors.js';
import type { KernelConfig } from '../shared/config.js';
import {
  clearDaemonState,
  isProcessAlive,
  readDaemonState,
  type DaemonState,
} from '../kernel/daemon-state.js';
import { kernelAuthHeader, readKernelTokenOrNull } from '../shared/kernel-token.js';
import { stopPostgres, type DockerRunner } from '../kernel/docker/postgres.js';

export interface DaemonProbe {
  running: boolean;
  state: DaemonState | null;
  health?: { status: string; version: string; pid: number; uptimeSec: number };
}

/** 向守护进程发一次 HTTP 请求，并在同一时限内消费需要的响应体。 */
async function fetchWithTimeout<T>(
  url: string,
  init: RequestInit,
  timeoutMs: number,
  consume: (response: Response) => Promise<T> | T,
): Promise<T> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, { ...init, signal: controller.signal });
    return await consume(response);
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
export async function probeDaemon(config: KernelConfig, timeoutMs?: number): Promise<DaemonProbe> {
  const state = readDaemonState(config.paths);
  if (!state) return { running: false, state: null };

  if (!isProcessAlive(state.pid)) {
    clearDaemonState(config.paths);
    return { running: false, state: null };
  }

  try {
    return await fetchWithTimeout(
      `${daemonBaseUrl(state)}/api/health`,
      {},
      timeoutMs ?? 3000,
      async (res): Promise<DaemonProbe> => {
        if (!res.ok) return { running: false, state };
        const health = (await res.json()) as DaemonProbe['health'];
        if (health?.pid !== state.pid) return { running: false, state };
        return { running: true, state, health };
      },
    );
  } catch (error) {
    if (
      timeoutMs !== undefined &&
      error instanceof Error &&
      error.name === 'AbortError'
    ) {
      throw new CoagentError(
        'timeout',
        `等待守护进程健康检查超时（${timeoutMs} 毫秒）`,
        { details: { timeoutMs, endpoint: `${daemonBaseUrl(state)}/api/health` }, cause: error },
      );
    }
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

/** 守护进程日志行的形状：`<ISO 时间戳> [级别] 消息`（见 shared/logger.ts）。 */
const LOG_LINE_PATTERN = /^\d{4}-\d{2}-\d{2}T[\d:.]+Z\s+\[(?:debug|info|warn|error)\]\s+(.*)$/;

/** 从一行守护进程日志里取出人类可读的消息；不是日志行则返回 null。 */
export function extractLogMessage(line: string): string | null {
  const match = LOG_LINE_PATTERN.exec(line.trim());
  return match ? (match[1] ?? '').trim() || null : null;
}

/**
 * 取日志里最后一条可读消息，用作"守护进程当前在做什么"。
 *
 * fromByte 是本次启动前的日志长度：日志是追加写、从不轮转，不设这个下界的话，
 * 第一次心跳会把**上一次运行**的最后一行当成当前步骤转述出去——正好是心跳
 * 本来要消除的那种困惑。
 */
export function latestLogMessage(logFile: string, fromByte = 0): string | null {
  for (const line of readLogSince(logFile, fromByte).reverse()) {
    const message = extractLogMessage(line);
    if (message !== null) return message;
  }
  return null;
}

/** 读取日志文件中 fromByte 之后新增的内容，按行返回。 */
export function readLogSince(logFile: string, fromByte: number): string[] {
  try {
    const buffer = fs.readFileSync(logFile);
    return buffer
      .subarray(Math.min(fromByte, buffer.length))
      .toString('utf8')
      .split(/\r?\n/)
      .filter((line) => line.length > 0);
  } catch {
    return [];
  }
}

/** 日志文件当前字节数；不存在按 0 计。 */
function logFileSize(logFile: string): number {
  try {
    return fs.statSync(logFile).size;
  } catch {
    return 0;
  }
}

/** 等待超过这个时长后，文案要主动解释"为什么这么久"。 */
const SLOW_START_HINT_MS = 30_000;

/**
 * 启动等待期间的进度文案。
 *
 * 存在的理由：首次启动要拉 PostgreSQL 镜像，在配了失效镜像加速器的机器上实测
 * 可达数分钟。若 CLI 全程静默，用户无法区分"在拉镜像"和"卡死了"，多半会 Ctrl-C。
 * 因此这里始终给出**已等待多久**（判断是否异常）与**当前在做什么**（转述守护进程
 * 日志里的最新一步）。
 */
export function formatStartupProgress(elapsedMs: number, currentStep: string | null): string {
  const seconds = Math.round(elapsedMs / 1000);
  // 日志消息本身常以「…」结尾，直接拼会出现「……已等待」，先削掉
  const head = (currentStep ?? '守护进程启动中').replace(/[….]+$/, '');
  const slowHint =
    elapsedMs >= SLOW_START_HINT_MS
      ? '（首次启动需要拉取 PostgreSQL 镜像，耗时较长属正常）'
      : '';
  return `${head}…已等待 ${seconds} 秒${slowHint}`;
}

export interface StartDaemonOptions {
  config: KernelConfig;
  /** 等待守护进程就绪的上限；首次要拉 PG 镜像，默认给足 */
  timeoutMs?: number;
  /**
   * 上层整条命令的绝对 deadline（epoch 毫秒）。ensureDaemon 的探测与拉起共用一份预算时
   * 把它传下来：本次启动的实际截止取 `Date.now() + timeoutMs` 与它的较早者，spawn 前的
   * 同步预备阶段耗时也计入这份预算。不传则只按 timeoutMs 自算。
   */
  deadlineAt?: number;
  onProgress?: (message: string) => void;
  /** spawn 前同步预备阶段的测试注入点；生产调用不传。 */
  onSyncStage?: (stage: 'preflight' | 'pre-spawn') => void;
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

  // 上层（ensureDaemon）可把整条命令的绝对 deadline 传下来；实际截止取两者较早者，
  // 这样 spawn 前同步阶段的耗时也计入上层总预算，而不是在这里重新起算。
  const startedAt = Date.now();
  const deadline = Math.min(startedAt + timeoutMs, options.deadlineAt ?? Number.POSITIVE_INFINITY);

  // 进门先查一次：预算在上游（慢探测、阻塞的进度回调）就已耗尽时，连同步阶段都不该开始。
  assertStartBudget(deadline, config, 'preflight');
  options.onSyncStage?.('preflight');

  fs.mkdirSync(config.paths.logs, { recursive: true });
  // 清掉上一次的失败交接文件，免得本次成功/失败读到过期原因
  try {
    fs.unlinkSync(config.paths.daemonStartErrorFile);
  } catch {
    /* 本来就没有，正常 */
  }
  // 记下本次启动前的日志长度，心跳只转述这之后的新内容
  const logOffset = logFileSize(config.paths.daemonLogFile);
  const logFd = fs.openSync(config.paths.daemonLogFile, 'a');

  const { entry, isTypeScript } = resolveDaemonEntry();
  const args = isTypeScript ? ['--import', 'tsx', entry] : [entry];

  // 同步预备阶段的耗时到此全部落在预算里；拉起子进程前再查一次——预算已尽还 spawn，
  // 等于新建一个没人等得起的后台进程。
  options.onSyncStage?.('pre-spawn');
  try {
    assertStartBudget(deadline, config, 'spawn');
  } catch (error) {
    fs.closeSync(logFd);
    throw error;
  }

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

  // startedAt/deadline 已在函数开头按上层 deadlineAt 对齐，不再于 spawn 后重新起算
  // 前 2 秒不吭声（正常启动就这么快，没必要刷屏），之后每 5 秒报一次活
  let nextHeartbeat = startedAt + 2000;

  while (Date.now() < deadline) {
    // 子进程提前退出 = 启动失败，去日志里取出中文原因给用户，而不是干等超时
    if (exitInfo !== null) {
      fs.closeSync(logFd);
      throw startupFailure(config, exitInfo);
    }

    // 单次健康探测最多沿用原来的 3 秒，但绝不能越过本次 start 的总 deadline。
    // 长启动中某一次探测超时只表示“尚未就绪”；总预算耗尽后由循环下方统一报错。
    const probeBudgetMs = Math.max(1, Math.min(3000, deadline - Date.now()));
    let probe: DaemonProbe | null = null;
    try {
      probe = await probeDaemon(config, probeBudgetMs);
    } catch (error) {
      if (!(error instanceof CoagentError) || error.code !== 'timeout') {
        fs.closeSync(logFd);
        throw error;
      }
    }
    if (probe?.running && probe.state) {
      fs.closeSync(logFd);
      return probe.state;
    }

    // 心跳：转述守护进程日志里的当前步骤 + 已等待时长。拉镜像那几分钟全靠它，
    // 否则用户面对的是完全静默的终端。
    if (Date.now() >= nextHeartbeat) {
      nextHeartbeat = Date.now() + 5000;
      onProgress(
        formatStartupProgress(
          Date.now() - startedAt,
          latestLogMessage(config.paths.daemonLogFile, logOffset),
        ),
      );
    }
    const sleepMs = Math.min(300, deadline - Date.now());
    if (sleepMs > 0) await new Promise((r) => setTimeout(r, sleepMs));
  }

  fs.closeSync(logFd);
  // budgetMs 是本次启动**实际**拿到的预算，未必等于 timeoutMs——上层传下 deadlineAt 时
  // 它就是扣掉探测等前序阶段之后的剩余量。报出来才回答得了"为什么只等了这么短"。
  const budgetMs = deadline - startedAt;
  throw new CoagentError(
    'timeout',
    `等待守护进程就绪超时（${Math.round(budgetMs / 1000)} 秒）。请查看日志：${config.paths.daemonLogFile}`,
    { details: { budgetMs, deadlineAt: deadline, logFile: config.paths.daemonLogFile } },
  );
}

/**
 * spawn 前的预算核查：同步预备阶段（建目录、开日志、解析入口）的耗时同样计入预算。
 * 耗尽就收口报错，而不是拉起一个上层已经等不起的后台进程。
 */
function assertStartBudget(deadline: number, config: KernelConfig, phase: 'preflight' | 'spawn'): void {
  if (deadline - Date.now() > 0) return;
  throw new CoagentError(
    'timeout',
    `守护进程启动预算在进入 ${phase} 阶段前已耗尽，不再拉起后台进程。`,
    { details: { deadlineAt: deadline, phase, logFile: config.paths.daemonLogFile } },
  );
}

interface StartupErrorFile {
  code?: string;
  message?: string;
  details?: Record<string, unknown> | null;
}

/** 读取并清除守护进程留下的结构化失败原因。读完即删，避免下次启动误读旧的。 */
function takeStartupError(config: KernelConfig): StartupErrorFile | null {
  const file = config.paths.daemonStartErrorFile;
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as StartupErrorFile;
    fs.unlinkSync(file);
    return parsed;
  } catch {
    return null;
  }
}

/**
 * 守护进程启动失败时，还原它留下的中文错误说明。
 *
 * 目的：把"Docker 没起""镜像拉不动"这类前置依赖问题原样转述给用户，而不是让 CLI
 * 只说"子进程退出码 7"，更不是把 Node 堆栈甩出来。
 *
 * 首选读结构化交接文件（daemon-entry.ts 写的），它保住了完整的多行文案与原始 code；
 * 文件缺失时才回落到扫日志——注意日志回落必须把该条消息的后续行一并带上，
 * 否则多行建议只会剩第一句。
 */
function startupFailure(
  config: KernelConfig,
  exitInfo: { code: number | null; signal: string | null },
): CoagentError {
  const structured = takeStartupError(config);
  if (structured?.message) {
    return new CoagentError(toErrorCode(structured.code), `守护进程启动失败：${structured.message}`, {
      details: {
        ...(structured.details ?? {}),
        logFile: config.paths.daemonLogFile,
      },
    });
  }

  const reason = readStartupReasonFromLog(config.paths.daemonLogFile);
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

/** 从日志里捞启动失败原因，含该条消息换行续写的后续行。 */
export function readStartupReasonFromLog(logFile: string): string | null {
  const tail = readLogTail(logFile, 60);
  const index = tail.findLastIndex(
    (line) => line.includes('[error]') && line.includes('守护进程启动失败'),
  );
  if (index < 0) return null;

  const first = tail[index]!;
  const head = first.slice(first.indexOf('守护进程启动失败')).replace('守护进程启动失败：', '');
  // 后续行只要还不是新的日志行，就属于同一条多行消息
  const continuation: string[] = [];
  for (let i = index + 1; i < tail.length; i++) {
    if (extractLogMessage(tail[i]!) !== null) break;
    continuation.push(tail[i]!);
  }
  return [head, ...continuation].join('\n');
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
  /** 内核托管的 PG 容器名；直连外部 PG 或从未启动过时为 null */
  pgContainer: string | null;
  /** 本次是否把 PG 容器也停了 */
  databaseStopped: boolean;
  /**
   * 本次停机里内核/CLI 替用户做了决定的事，逐条中文说明（形如 daemon.json 的 notices）。
   *
   * 目前只有一类来源：优雅停机走不成而改用强杀（读不到本地凭据，或超时）。
   * 这类降级绝不能静默——用户下次看到"PG 容器还在、状态文件却没了"时，
   * 需要知道上一次停机是被强杀的。
   */
  notices: string[];
}

export interface StopDaemonOptions {
  timeoutMs?: number;
  /** Docker 外部边界的测试注入点；生产调用不传。 */
  dockerRunner?: DockerRunner;
  /**
   * 是否连 PostgreSQL 容器一起停。
   *
   * 默认 false —— 停守护进程不停数据库，理由有三：
   *   1. `daemon restart` 是高频操作，每次都停/起数据库要多付一次冷启动；
   *   2. 容器建时就带 `--restart unless-stopped`，本来就是设计成常驻的；
   *   3. 数据库还在，用户可以继续用 psql / 备份工具访问自己的数据。
   * 但这不能是个隐形决定：stop 的输出必须说明容器仍在运行，并给出停它的办法。
   */
  stopDatabase?: boolean;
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
  options: StopDaemonOptions = {},
): Promise<StopDaemonResult> {
  const timeoutMs = options.timeoutMs ?? 15_000;
  const deadline = Date.now() + timeoutMs;
  const remainingMs = (): number => {
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      throw new CoagentError('timeout', `停止守护进程超时（${timeoutMs} 毫秒）`, {
        details: { timeoutMs },
      });
    }
    return remaining;
  };
  // 前置身份确认也是 stop 的一部分，不能另拿固定 3 秒。探测超时会原样抛出，
  // 此时既没有确认 daemon 身份，也绝不能清状态文件或照着其中的 pid 强杀。
  const probe = await probeDaemon(config, remainingMs());
  // 容器名从状态文件取：守护进程已经不在时状态文件里仍留着它，
  // 这样"守护没跑但容器还在"也能被如实汇报
  const pgContainer = probe.state?.pgContainer ?? null;

  const finish = async (result: Omit<StopDaemonResult, 'databaseStopped'>): Promise<StopDaemonResult> => {
    if (options.stopDatabase && result.pgContainer) {
      await stopPostgres(result.pgContainer, {
        timeoutMs: remainingMs(),
        ...(options.dockerRunner === undefined ? {} : { run: options.dockerRunner }),
      });
      return { ...result, databaseStopped: true };
    }
    return { ...result, databaseStopped: false };
  };

  if (!probe.running) {
    if (probe.state) clearDaemonState(config.paths);
    return finish({ wasRunning: false, pgContainer, notices: [] });
  }

  const state = probe.state!;
  const notices: string[] = [];
  // 优雅停机是要凭据的（23 号票）：`POST /api/daemon/stop` 恰恰是最不该对 Agent
  // 开放的动作之一——一个 Worker "顺手"把内核停掉，全队当场停摆。
  // 读不到令牌不阻塞停机：跳过 HTTP 这一路，直接落到强杀兜底，但**必须说出来**——
  // 静默强杀会让人以为优雅停机路径坏了，而真实原因是令牌文件不见了。
  const token = readKernelTokenOrNull(config.paths);
  if (token === null) {
    notices.push(
      `读不到内核本地凭据（${config.paths.kernelTokenFile}），无法请求优雅停机，` +
        `本次直接强制结束进程（pid ${state.pid}）。` +
        `下次启动内核会重新生成令牌文件。`,
    );
  } else {
    try {
      await fetchWithTimeout(
        `${daemonBaseUrl(state)}/api/daemon/stop`,
        {
          method: 'POST',
          headers: kernelAuthHeader(token),
        },
        remainingMs(),
        () => undefined,
      );
    } catch {
      /* 连接在停机过程中被切断是正常的 */
    }

    while (Date.now() < deadline) {
      if (!isProcessAlive(state.pid)) {
        clearDaemonState(config.paths);
        return finish({ wasRunning: true, pid: state.pid, pgContainer, notices });
      }
      await new Promise((r) => setTimeout(r, Math.min(200, Math.max(1, deadline - Date.now()))));
    }
    notices.push(`优雅停机在 ${Math.round(timeoutMs / 1000)} 秒内未完成，已强制结束进程。`);
  }

  // 优雅停机没走成，强杀兜底
  try {
    process.kill(state.pid, 'SIGKILL');
  } catch {
    /* 可能刚好自己退了 */
  }
  clearDaemonState(config.paths);
  return finish({ wasRunning: true, pid: state.pid, pgContainer, notices });
}

/** 确保守护进程在运行；未运行时按需自动拉起（SPEC §13：守护未运行自动拉起）。 */
export async function ensureDaemon(
  config: KernelConfig,
  options: {
    autoStart: boolean;
    timeoutMs?: number;
    onProgress?: (message: string) => void;
  },
): Promise<DaemonState> {
  const deadline =
    options.timeoutMs === undefined ? undefined : Date.now() + options.timeoutMs;
  const remainingMs = (phase: 'probe' | 'start'): number | undefined => {
    if (deadline === undefined || options.timeoutMs === undefined) return undefined;
    const remaining = Math.ceil(deadline - Date.now());
    if (remaining <= 0) {
      throw new CoagentError(
        'timeout',
        `确保守护进程就绪的总时限已耗尽（${options.timeoutMs} 毫秒）。`,
        { details: { timeoutMs: options.timeoutMs, deadlineAt: deadline, phase } },
      );
    }
    return Math.min(options.timeoutMs, remaining);
  };

  const probe = await probeDaemon(config, remainingMs('probe'));
  if (probe.running && probe.state) return probe.state;

  if (!options.autoStart) {
    throw new CoagentError(
      'precondition_failed',
      '守护进程未运行。请先执行 `coagent daemon start`（或去掉 --no-daemon-start 让其自动拉起）。',
    );
  }

  // 探测与启动是一条命令的两个阶段。先声称“正在拉起”，再按回调**之后**的时间点重取
  // 剩余预算：回调本身可能阻塞，先取预算再回调会把回调耗时漏在预算外；而慢探测或
  // 慢回调已经耗尽总时限时，这里必须直接收口，不能在超时之后才新建一个后台进程。
  options.onProgress?.('守护进程未运行，正在自动拉起…');
  const startTimeoutMs = remainingMs('start');
  return startDaemon({
    config,
    ...(startTimeoutMs === undefined ? {} : { timeoutMs: startTimeoutMs }),
    // 绝对 deadline 一并交给 startDaemon：它 spawn 前的同步阶段耗时也计入同一份预算。
    ...(deadline === undefined ? {} : { deadlineAt: deadline }),
    onProgress: options.onProgress,
  });
}
