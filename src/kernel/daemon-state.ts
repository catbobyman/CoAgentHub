import fs from 'node:fs';
import type { DataPaths } from '../shared/paths.js';

/**
 * 守护进程运行时状态（~/.coagenthub/daemon.json）。
 *
 * 这是 CLI 找到守护进程的唯一途径：端口是动态的（测试用 0，用户可改配置），
 * 不能靠约定端口硬猜。文件里的 pid 用于判活与兜底 kill。
 */
export interface DaemonState {
  pid: number;
  host: string;
  port: number;
  version: string;
  startedAt: string;
  /** PG 容器名；直连外部 PG 时为 null */
  pgContainer: string | null;
  /** 脱敏的 PG 连接展示串 */
  pgUrl: string;
  /**
   * PG 数据实际落在哪。
   *
   * 必须落盘而不是每次重算：bind 挂载失败时内核会回退到具名卷，此后数据就不在
   * ~/.coagenthub/pgdata 了。不记下来的话 status 会一直照 config 宣称 pgdata，
   * 用户按那个路径备份会备到一个空目录。
   */
  pgStorage?: { mode: 'bind' | 'volume'; source: string } | null;
  /**
   * 本次启动里内核**替用户做了决定**的事，逐条中文说明。
   *
   * 例如：配置端口不可用而自动避让到了别的端口、既有容器与配置不符而被重建。
   * 落在这里而不是只写日志，是因为日志文件用户不会去看——而这些决定恰恰是
   * "他的配置写着 A、实际跑在 B"的原因。SPEC §13 要求"必须显示路由到哪与原因，
   * 不静默猜测"，静默换端口/静默删容器是同一类问题。
   */
  notices?: string[];
  logFile: string;
}

export function writeDaemonState(paths: DataPaths, state: DaemonState): void {
  fs.mkdirSync(paths.root, { recursive: true });
  // 先写临时文件再改名：避免 CLI 读到写了一半的 JSON
  const tmp = `${paths.daemonStateFile}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2) + '\n');
  fs.renameSync(tmp, paths.daemonStateFile);
}

export function readDaemonState(paths: DataPaths): DaemonState | null {
  try {
    const raw = fs.readFileSync(paths.daemonStateFile, 'utf8');
    const parsed = JSON.parse(raw) as DaemonState;
    if (typeof parsed.pid !== 'number' || typeof parsed.port !== 'number') return null;
    return parsed;
  } catch {
    // 文件不存在或损坏都视为"没有守护进程"，由调用方走全新启动路径
    return null;
  }
}

export function clearDaemonState(paths: DataPaths): void {
  try {
    fs.unlinkSync(paths.daemonStateFile);
  } catch {
    /* 本来就没有，正常 */
  }
}

/**
 * 进程是否还活着。
 *
 * signal 0 在 Windows 上同样可用于探测存在性（Node 会走 OpenProcess）。
 * 注意这只说明"某个进程占着这个 pid"——pid 可能被复用，所以调用方还要用
 * HTTP health 里的 pid 二次确认。
 */
export function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM = 进程存在但无权限发信号，仍算活着
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}
