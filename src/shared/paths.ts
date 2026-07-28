import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';

/**
 * 用户数据目录布局（SPEC §11：用户数据统一在 ~/.coagenthub/）。
 *
 * 后续票新增子目录请一律加在这里，不要在业务模块里就地 path.join 拼字符串——
 * 这是全平台唯一的路径真相源，Windows 上的盘符/分隔符差异只在此处处理。
 */
export interface DataPaths {
  /** 数据根：~/.coagenthub（可经 COAGENTHUB_HOME 覆写） */
  root: string;
  /** PostgreSQL 数据卷（Docker 容器挂载目标） */
  pgdata: string;
  /** 团队模板资产（SPEC §9.1） */
  teams: string;
  /** 任务目录根（SPEC §8.2） */
  tasks: string;
  /** git worktree 挂载点根（SPEC §8.4） */
  worktrees: string;
  /**
   * 适配器的临时文件（注入给 CLI 的提示词、MCP 配置）。
   *
   * 之所以要落盘而不是塞进命令行：Windows 上 npm 垫片要经 cmd.exe，
   * argv 里的元字符没法安全转义（见 kernel/adapters/spawn.ts）。
   */
  agentScratch: string;
  /** 日志目录 */
  logs: string;
  /** 主配置文件 */
  configFile: string;
  /** 守护进程运行时状态（pid / port / 启动时刻） */
  daemonStateFile: string;
  /** 守护进程启动失败原因的结构化交接文件（见 daemon-entry.ts） */
  daemonStartErrorFile: string;
  /** 守护进程日志（coagent daemon logs 读取此文件） */
  daemonLogFile: string;
}

export interface ResolveDataPathsOptions {
  /** 用户主目录，默认 os.homedir() */
  home?: string;
  /** 环境变量来源，默认 process.env */
  env?: Record<string, string | undefined>;
}

/**
 * 解析用户数据目录布局。纯函数，不触碰文件系统。
 *
 * COAGENTHUB_HOME 可把整个数据根重定向到别处——测试隔离与将来的多 workspace
 * 都靠它，业务代码不应再引入第二种覆写机制。
 */
export function resolveDataPaths(options: ResolveDataPathsOptions = {}): DataPaths {
  const env = options.env ?? process.env;
  const home = options.home ?? os.homedir();
  const override = env.COAGENTHUB_HOME?.trim();
  const root = override ? path.resolve(override) : path.resolve(home, '.coagenthub');

  return {
    root,
    pgdata: path.join(root, 'pgdata'),
    teams: path.join(root, 'teams'),
    tasks: path.join(root, 'tasks'),
    worktrees: path.join(root, 'worktrees'),
    agentScratch: path.join(root, 'agent-scratch'),
    logs: path.join(root, 'logs'),
    configFile: path.join(root, 'config.json'),
    daemonStateFile: path.join(root, 'daemon.json'),
    daemonStartErrorFile: path.join(root, 'daemon-start-error.json'),
    daemonLogFile: path.join(root, 'logs', 'daemon.log'),
  };
}

/** 幂等地创建数据目录骨架。 */
export function ensureDataDirs(paths: DataPaths): void {
  for (const dir of [
    paths.root,
    paths.pgdata,
    paths.teams,
    paths.tasks,
    paths.worktrees,
    paths.agentScratch,
    paths.logs,
  ]) {
    fs.mkdirSync(dir, { recursive: true });
  }
}
