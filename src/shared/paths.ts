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
   * per-Agent 平台家目录根（07 号票路线 C）：<agents>/<agentId>/ 是各 Agent 恒定
   * 不变的 cwd——与 Manager 单独家目录同一条推理（见下）：Worker 跨任务、跨仓库、
   * 可休眠可唤醒，本来就不属于任何一个 worktree。永不在任务收尾时删除。
   */
  agents: string;
  /**
   * Workspace 级仓库注册表（07 号票）：name → 绝对路径 + 描述。
   * 文件资产（配置），与 teams/<t>/repos.yaml（管辖声明）两层分工；
   * worktree 台账（状态）在 DB，别混淆。
   */
  reposFile: string;
  /**
   * Manager 的工作目录（SPEC §5：Workspace 单例）。
   *
   * 刻意给它一个**平台自己的**目录，而不是让它跑在用户的某个仓库里：
   * Claude Code 的会话按项目目录作用域（SPEC §2 约束 4），Manager 若跑在用户仓库里，
   * 它的会话存档就会与用户自己在该仓库里的 Claude Code 会话混在同一个作用域下，
   * 而 Manager 是跨仓库、跨项目的常驻角色，本来就不属于任何一个仓库。
   */
  manager: string;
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
  /**
   * 内核 REST/WS 面的本地凭据（23 号票）。
   *
   * 刻意**不放进 config.json**：那个文件是给人读、给人改的（`coagent daemon status`
   * 会转述它的内容、避让端口会写回它），权限也只是普通的 0644。令牌要单独一个文件
   * 才能收敛到 0600（Windows 上收敛 ACL），且"泄漏面"只有这一个文件。
   *
   * 同理**不放进 daemon.json**：那份状态文件是 CLI 的连接发现入口，形态上就是
   * "可以随便看"的东西。
   */
  kernelTokenFile: string;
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
    agents: path.join(root, 'agents'),
    reposFile: path.join(root, 'repos.yaml'),
    manager: path.join(root, 'manager'),
    agentScratch: path.join(root, 'agent-scratch'),
    logs: path.join(root, 'logs'),
    configFile: path.join(root, 'config.json'),
    kernelTokenFile: path.join(root, 'kernel-token'),
    daemonStateFile: path.join(root, 'daemon.json'),
    daemonStartErrorFile: path.join(root, 'daemon-start-error.json'),
    daemonLogFile: path.join(root, 'logs', 'daemon.log'),
  };
}

/**
 * 主配置文件的**真实**路径，供错误文案引用（25 号票）。
 *
 * 存在的理由：`~/.coagenthub/config.json` 这串字面量此前被硬编码在若干条错误文案里
 * （两家适配器的安装提示、Codex 的 Windows 沙箱拒绝文案、API 端口占用提示、
 * docker 那两处的 `?? '~/.coagenthub/config.json'` 兜底）。`COAGENTHUB_HOME` 一改，
 * 这些话就全是假的——而它们恰恰是"照着做就能修好"的操作指引，指错文件的代价是
 * 用户改了一个根本没人读的文件，然后以为平台坏了。
 *
 * `docker/host-port.ts` 那边早就是把真实路径传进来的；本函数把另一半也统一过来，
 * 从此**同一个仓库里不再并存两种做法**。
 *
 * 刻意做成函数而不是常量：`COAGENTHUB_HOME` 在测试与多 workspace 场景下是运行时
 * 才确定的，模块加载时求值会把第一次读到的值冻死。
 */
export function configFilePath(env: Record<string, string | undefined> = process.env): string {
  return resolveDataPaths({ env }).configFile;
}

/** 幂等地创建数据目录骨架。 */
export function ensureDataDirs(paths: DataPaths): void {
  for (const dir of [
    paths.root,
    paths.pgdata,
    paths.teams,
    paths.tasks,
    paths.worktrees,
    paths.agents,
    paths.manager,
    paths.agentScratch,
    paths.logs,
  ]) {
    fs.mkdirSync(dir, { recursive: true });
  }
}
