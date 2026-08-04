import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import {
  describeConfigOverrides,
  ensureConfigFile,
  persistPgHostPort,
  type KernelConfig,
  type PostgresConfig,
} from '../shared/config.js';
import { ensureDataDirs } from '../shared/paths.js';
import { ensureKernelToken } from '../shared/kernel-token.js';
import { createLogger, type Logger } from '../shared/logger.js';
import type { Queryable, Transactional } from './db/queryable.js';
import { runMigrations } from './db/migrate.js';
import { EventLog } from './events/event-log.js';
import { KERNEL_EVENT_TYPES } from './events/types.js';
import { ensurePostgres, postgresStatus } from './docker/postgres.js';
import { createApiServer, type ApiServer } from './api/server.js';
import { createAdapterRegistry } from './adapters/registry.js';
import { AgentSupervisor } from './agents/supervisor.js';
import { ApprovalService } from './approvals/service.js';
import { createApprovalGate } from './approvals/gate.js';
import { MCP_SERVER_NAME } from './mcp/config.js';
import { AgentMonitor } from './agents/monitor.js';
import { VendorPools } from './quota/pool.js';
import { NOTIFICATION_EVENT_TYPES } from './agents/events.js';
import { AgentStore } from './agents/store.js';
import { createManagerService, DEFAULT_MANAGER_NAME, type ManagerService } from './agents/manager.js';
import { TaskService } from './tasks/service.js';
import { WorktreeService } from './worktrees/service.js';
import { RepoRegistryService } from './repos/service.js';
import { loadWorkspaceRepoRegistry } from './repos/store.js';
import { ProjectService } from './projects/service.js';
import { ProjectStore } from './projects/store.js';
import { TaskStore } from './tasks/store.js';
import { ProjectDagObserver } from './observers/plan-observer.js';
import { TaskDirOwnershipObserver } from './observers/ownership.js';
import { CollaborationSpaceService } from './spaces/service.js';
import { TeamAssetService } from './teams/service.js';
import { ensureBuiltinTeams } from './teams/builtin.js';
import { buildDynamicContext, type DynamicFactSources } from './prompts/collect.js';
import { buildMcpConfig, type ExtraMcpServer } from './mcp/config.js';
import { writeDaemonState, clearDaemonState } from './daemon-state.js';
import { EmergencyService } from './emergency/service.js';

export interface StartKernelOptions {
  config: KernelConfig;
  version: string;
  logger?: Logger;
  /**
   * 直连已有 PostgreSQL 而不由内核托管容器（环境变量 COAGENTHUB_PG_URL）。
   * 用途：自带 PG 的用户，以及不依赖 Docker 的端到端测试。
   */
  externalPostgresUrl?: string | undefined;
  /**
   * 环境变量视图。只用来回答一个问题：PG 宿主端口是不是被环境变量钉死的？
   * 是的话，端口避让的结果就不该写回 config.json——写了也会被环境变量盖掉，
   * 徒然制造"配置写着 A、实际用 B"的假象。
   */
  env?: Record<string, string | undefined>;
}

/**
 * 运行中的内核。
 *
 * 这个对象就是后续 19 张票的挂载点：调度器、进程监督、per-CLI 适配器、MCP server、
 * 观察者、worktree 管理都应作为字段挂在这里，由 startKernel 依次初始化、
 * 由 stop() 逆序关停。它们共享同一个 eventLog 与同一个 db。
 */
export interface RunningKernel {
  config: KernelConfig;
  version: string;
  logger: Logger;
  db: Transactional;
  eventLog: EventLog;
  api: ApiServer;
  /** Agent 进程监督者（SPEC §6）；03 号票的 Worker 循环挂在它上面 */
  supervisor: AgentSupervisor;
  /**
   * 内核周期监控器（SPEC §7：周期监控内核化，无 Agent Heartbeat）。
   *
   * 它是本进程里**唯一**持有周期定时器的对象。停机时 stop() 会先关它——
   * 顺序反了的话，一次正在跑的扫描会在连接池关掉之后发查询。
   */
  monitor: AgentMonitor;
  /** 任务领域服务（SPEC §8）：任务状态机的唯一迁移入口，MCP 工具面与 REST 都落在它上 */
  taskService: TaskService;
  /** 项目领域服务（SPEC §4）：项目状态机的唯一迁移入口；创建与升格共用它 */
  projectService: ProjectService;
  /**
   * 协作空间领域服务（SPEC §4；24 号票）：成员关系的唯一权威写入口。
   *
   * 人的编排面（REST/CLI）、Agent 的编排面（MCP）、内核自动维护的空间（任务线程、
   * 项目、人机频道）写的都是它，再由它单向同步到底层 allowlist 与运行时会话。
   */
  spaceService: CollaborationSpaceService;
  /**
   * 团队资产领域服务（SPEC §9；05 号票）：团队 = `~/.coagenthub/teams/<name>/` 这个目录。
   *
   * **它没有数据库状态**——每次调用都现读文件（"手改文件即生效"）。挂在这里是为了
   * 让 REST 面、Manager 的 `spawn_worker`、动态层提示词三处共用同一个入口。
   */
  teamService: TeamAssetService;
  /** 人类范围急停的统一编排入口。 */
  emergencyService: EmergencyService;
  /** Manager 单例（SPEC §5）：人机频道的对面，也是派单与总验收的那一层 */
  managerService: ManagerService;
  /**
   * 厂商分池与额度冻结（11 号票；SPEC §6）。
   *
   * 实现 {@link import('./quota/pool.js').VendorPoolGate}——那是阶段二 supervisor 与
   * taskService 两路派单门控的既定签名接缝。冻结状态订阅事件日志自动维护，
   * 到期解冻由 monitor.sweep 驱动。
   */
  quotaPools: VendorPools;
  host: string;
  port: number;
  /** 供 /api/status 汇报的附加信息；后续模块自行注册 */
  statusProviders: Record<string, () => unknown | Promise<unknown>>;
  stop: () => Promise<void>;
}

/**
 * 归一化"直连外部 PostgreSQL"的连接串：空串 / 纯空白一律视为未提供。
 *
 * 环境变量常以空串形态出现（`COAGENTHUB_PG_URL=` 或测试里显式置空），
 * 而 `??` 挡不住空串。不归一化就会出现"选了 Docker 托管分支、却拿空串去连"的
 * 撕裂状态，报出与真实原因无关的错误。
 */
export function normalizeExternalPgUrl(value: string | undefined | null): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}

/** 把 pg.Pool 适配成内核的 Transactional 接口。 */
function adaptPool(pool: pg.Pool): Transactional {
  return {
    query: async (sql, params) => {
      const res = await pool.query(sql, params as unknown[]);
      return { rows: res.rows };
    },
    transaction: async (fn) => {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const wrapped: Queryable = {
          query: async (sql, params) => {
            const res = await client.query(sql, params as unknown[]);
            return { rows: res.rows };
          },
        };
        const result = await fn(wrapped);
        await client.query('COMMIT');
        return result;
      } catch (error) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw error;
      } finally {
        client.release();
      }
    },
  };
}

/**
 * 启动内核守护进程（SPEC §11：单个进程承载全部内核职责）。
 *
 * 启动顺序刻意是这个：
 *   1. 数据目录与配置就位（幂等）
 *   2. PostgreSQL 就绪（Docker 托管，或直连外部 PG）—— 失败在此处就地报前置依赖错误
 *   3. 迁移推到最新
 *   4. 事件日志上线（此后所有事情都可被记录）
 *   5. API 上线（此后外界可见）
 *   6. 写 daemon.json（此后 CLI 找得到）
 * 任何一步失败都不会留下"半启动"状态：已建的资源在 catch 里逆序清理。
 */
export async function startKernel(options: StartKernelOptions): Promise<RunningKernel> {
  const { config, version } = options;
  const logger = options.logger ?? createLogger({ level: config.logLevel });

  ensureDataDirs(config.paths);
  // 传 env 而不是让它退回 process.env：生成配置文件时要取的是**本次生效值**
  // （25 号票），而"生效值"的定义就来自调用方给的这一份环境（daemon-entry
  // 与测试给的可能不是 process.env）。两处用不同的 env 就会写出一份与运行时
  // 不符的配置——正是本票在修的那一类。
  ensureConfigFile(config.paths, { ...(options.env !== undefined ? { env: options.env } : {}) });

  let pgContainer: string | null = null;
  let pgStorage: { mode: 'bind' | 'volume'; source: string } | null = null;
  /** 本次启动里内核替用户做的决定，会写进 daemon.json 并由 CLI 转述 */
  const startupNotices: string[] = [];

  // 配置文件严格幂等（口令必须长期稳定），所以"文件生成于第一次启动、而环境变量
  // 之后被改了"这个窗口关不掉——只能如实说出来（25 号票第 5 条）。不说的话，
  // 用户打开配置文件看到的是一个正在被无视的值，而排障时他会照着它去找。
  for (const override of describeConfigOverrides(config)) {
    logger.warn(override.notice);
    startupNotices.push(override.notice);
  }

  // 本地凭据（23 号票）。在最早期就位：REST 面没有它压根起不来（createApiServer
  // 的 auth 是必填），而它的生成不依赖数据库、Docker 或任何网络。
  const kernelToken = ensureKernelToken(config.paths);
  logger.info(
    kernelToken.created
      ? `已生成内核本地凭据：${kernelToken.file}（CLI 会自动读取；Agent 拿不到它）`
      : `已加载内核本地凭据：${kernelToken.file}`,
  );
  // 权限收敛的结果必须**如实**说出来。收不住不算致命（内核照常起），但"以为收住了"
  // 是有害的：用户会据此以为同用户的其他进程读不到这个文件。
  if (kernelToken.permission.hardened) {
    logger.info(`令牌文件权限：${kernelToken.permission.detail}`);
  } else {
    logger.warn(`令牌文件权限未能收敛：${kernelToken.permission.detail}`);
    startupNotices.push(
      `内核本地凭据 ${kernelToken.file} 的文件权限未能收敛到"仅当前用户可读"：` +
        `${kernelToken.permission.detail}`,
    );
  }
  // 空串必须等同于"没给"：环境变量在 shell / CI / docker-compose 里经常是空值而非未定义，
  // 而 `?? ` 只挡 null/undefined。此前这里用 ?? 取连接串、却用真值判断选分支，
  // 结果是"走 Docker 托管容器，却拿空连接串去连"——pg 退化成连 Unix socket，
  // 在 Windows 上报 EACCES，且错误信息与真实原因毫无关系。
  const externalPostgresUrl = normalizeExternalPgUrl(options.externalPostgresUrl);
  // 端口可能在 ensurePostgres 里被避让掉（22 号票），此后一律以这一份为准：
  // 连接池、daemon.json、status 汇报读的都得是真正生效的那个端口。
  let postgres: PostgresConfig = config.postgres;

  if (externalPostgresUrl) {
    logger.info(`使用外部 PostgreSQL（COAGENTHUB_PG_URL），跳过 Docker 容器托管`);
  } else {
    logger.info('正在确保 PostgreSQL 容器就绪…');
    const env = options.env ?? process.env;
    const portPinnedByEnv = (env.COAGENTHUB_PG_PORT ?? '').trim() !== '';
    const result = await ensurePostgres({
      postgres: config.postgres,
      pgdataDir: config.paths.pgdata,
      configFile: config.paths.configFile,
      // 端口被环境变量钉死时不写回：写了也会被环境变量盖掉，只会制造假象。
      // 原因由这里给——docker 那一层无从知道端口是从哪来的，猜一个说出来就是撒谎。
      ...(portPinnedByEnv
        ? { persistSkipNotice: '端口由环境变量 COAGENTHUB_PG_PORT 钉死，写回配置文件也会被它盖掉' }
        : {
            persistHostPort: (port: number) =>
              persistPgHostPort(config.paths, port, {
                ...(options.env !== undefined ? { env: options.env } : {}),
              }),
          }),
      log: (message) => logger.info(message),
    });
    postgres = result.postgres;
    pgContainer = result.containerName;
    pgStorage = { mode: result.storage.mode, source: result.storage.source };
    // 内核替用户做的决定要一路带到 CLI 输出上。只写日志等于没说：日志文件用户不会去看，
    // 而"配置写着 A、实际跑在 B"正需要这句话来解释。
    if (result.hostPortChange !== null) startupNotices.push(result.hostPortChange.notice);
    if (result.recreateReason !== null) {
      startupNotices.push(
        `已重建 PostgreSQL 容器 ${result.containerName}：${result.recreateReason}。` +
          `数据目录（${result.storage.source}）未动，库里的数据不受影响。`,
      );
    }
    logger.info(
      result.created
        ? `PostgreSQL 容器 ${result.containerName} 创建完成`
        : `PostgreSQL 容器 ${result.containerName} 就绪`,
    );
  }

  const connectionString = externalPostgresUrl ?? postgres.connectionString;
  const pool = new pg.Pool({ connectionString, max: 10 });
  const cleanup: Array<() => Promise<void>> = [async () => void (await pool.end())];

  const fail = async (error: unknown): Promise<never> => {
    for (const fn of cleanup.reverse()) await fn().catch(() => undefined);
    throw error;
  };

  try {
    const db = adaptPool(pool);
    const migration = await runMigrations(db);
    if (migration.applied.length > 0) {
      logger.info(`已应用数据库迁移：${migration.applied.join('、')}`);
    }

    const eventLog = new EventLog(db, (error) => logger.error('事件订阅者抛错', error));

    // per-CLI 适配器与进程监督者（SPEC §6）。三家 CLI 的差异全被 registry 吸收，
    // 内核这一层只认厂商中立的会话与归一化事件。
    const registry = createAdapterRegistry({
      scratchDir: config.paths.agentScratch,
      claudeCode: {
        command: config.agents.vendors.claudeCode.command,
        commandArgs: config.agents.vendors.claudeCode.commandArgs,
        settingSources: config.agents.vendors.claudeCode.settingSources,
      },
      codex: {
        command: config.agents.vendors.codex.command,
        commandArgs: config.agents.vendors.codex.commandArgs,
        windowsSandbox: config.agents.vendors.codex.windowsSandbox,
        ignoreUserConfig: config.agents.vendors.codex.ignoreUserConfig,
      },
      kimi: {
        command: config.agents.vendors.kimi.command,
        commandArgs: config.agents.vendors.kimi.commandArgs,
        noSandbox: config.agents.vendors.kimi.noSandbox,
      },
      onLog: (message) => logger.info(message),
    });
    // 内核工具面的地址要等 API 真的 listen 之后才知道（端口可以是 0 = 系统分配），
    // 所以先留一个空壳，listen 成功后再填。填之前不会有任何 Agent 被拉起——
    // 拉 Agent 的唯一入口是 REST，而 REST 还没上线。
    let mcpBaseUrl: string | null = null;
    /**
     * 动态层提示词的事实来源（SPEC §9.2 第三层）。
     *
     * 与 mcpBaseUrl 同款的"先留空壳、就绪后再填"：这些事实分布在团队域、空间域、
     * 任务域，而那三个服务的构造要排在 supervisor 之后（它们各自都要用到它）。
     * 填之前不可能有 Agent 被拉起——拉 Agent 的唯一入口是 REST，而 REST 还没上线。
     */
    let dynamicSources: DynamicFactSources | null = null;
    const agentStore = new AgentStore(db);

    // 逐操作审批（15 号票；SPEC §2 约束 5）。**必须排在监督者之前**：
    // 监督者拉进程时要问网关「这次传不传 --permission-prompt-tool」，而 MCP 工具面
    // 问的是同一个对象——两边各判各的就会出现「传了旗标、工具没注册」的分叉，
    // 实测形态是 CLI 第一次要审批时那步操作直接失败，且原因看起来与审批毫无关系。
    const approvalService = new ApprovalService({
      eventLog,
      timeoutMs: config.agents.approvalTimeoutMs,
      onLog: (message) => logger.info(message),
      onError: (error) => logger.error('逐操作审批出错', error),
    });
    const approvalGate = createApprovalGate({
      policy: config.agents.approvalMode,
      service: approvalService,
      // 能力矩阵取自适配器自己的声明，不在这里另抄一份「哪家支持审批」
      capabilitiesOf: (vendor) => registry.get(vendor).capabilities,
      // 静态档位与逐操作审批**相乘**才等于"到底有没有人在把关"：
      // bypass 让 CLI 一次都不问，审批桥于是一次都不会被回调。
      // 这条矛盾在 loadConfig 里已经启动即报错，这里再传一次是让两个执法点同源。
      permissionMode: config.agents.permissionMode,
      serverName: MCP_SERVER_NAME,
    });
    if (config.agents.approvalMode !== 'off') {
      logger.info(
        `逐操作审批已开启（agents.approvalMode = ${config.agents.approvalMode}，` +
          `${Math.round(config.agents.approvalTimeoutMs / 60000)} 分钟无人处理按拒绝收口）。`,
      );
    }

    // 厂商分池与额度冻结（11 号票阶段一；SPEC §6）。构造在监督者之前、监控器之前：
    // 监控器的 sweep 每轮要调它的 releaseExpired，阶段二监督者与任务服务还要拿它的
    // VendorPoolGate 做派单门控。能力矩阵取自适配器自己的声明，不在这里另抄一份
    // "哪家有额度信号"（与 approvalGate 的 capabilitiesOf 同款理由）。
    const quotaPools = new VendorPools({
      eventLog,
      maxConcurrent: {
        'claude-code': config.agents.vendors.claudeCode.maxConcurrentTurns,
        codex: config.agents.vendors.codex.maxConcurrentTurns,
        kimi: config.agents.vendors.kimi.maxConcurrentTurns,
      },
      capabilitiesOf: (vendor) => registry.get(vendor).capabilities,
      onLog: (message) => logger.info(message),
      onError: (error) => logger.error('厂商额度池出错', error),
    });
    // 冻结消费者上线：agent.quota.limited（exhausted）→ 冻结该厂商池并通知人
    const detachQuotaPools = quotaPools.attach();

    // 内核观察者（09 号票；SPEC §8.2、§8.5）。构造在 supervisor 之前，因为回合
    // 边界钩子要在它装配时就位。
    //
    // 两者依赖的都是 **Store（数据）而不是领域服务**：TaskService 需要 DAG 闸门，
    // ProjectService 又必须在 TaskService 之后构造（升格链条要经任务域），挂到领域
    // 服务上就成了三角循环。挂到 store 上依赖方向依旧单向——观察者只读行，
    // 它没有任何办法迁移状态。
    const dagObserver = new ProjectDagObserver({
      events: eventLog,
      projects: new ProjectStore(db),
      tasks: new TaskStore(db),
    });
    const ownershipObserver = new TaskDirOwnershipObserver({
      events: eventLog,
      tasks: new TaskStore(db),
    });

    const supervisor = new AgentSupervisor({
      db,
      eventLog,
      registry,
      // 厂商池闸门（11 号票阶段二）：回合并发上限与冻结停派的唯一执法点。
      // 必填——缺了它"上限与冻结不生效且不报错"。
      pools: quotaPools,
      // 09 号票：回合边界是观察者的观察点。**为什么不架 fs.watch** 见
      // observers/ownership.ts 抬头——一句话是 watch 说不出改文件的人是谁。
      turnObserver: {
        onTurnStart: (agentId) => ownershipObserver.onTurnStart(agentId),
        onTurnEnd: async (agentId) => {
          // 两个观察者互不相干，**各自独立跑完**：串成一条 await 链的话，所有权
          // 观察里的一次抛错（任务目录回合中途被删、权限变了）会让下面那一整轮
          // DAG 观察不执行——环依赖、坏依赖、漂移警告集体缺席，而现场只有
          // onError 一行日志，时间流上一点痕迹都没有，症状与"观察者静默失效"
          // 一模一样。allSettled 之后仍把失败冒出去，让 onError 照样记账。
          const results = await Promise.allSettled([
            ownershipObserver.onTurnEnd(agentId),
            // plan.md 只可能在它当 Leader 的回合里被重写
            dagObserver.observeProjectsLedBy(agentId),
          ]);
          const failures = results.filter(
            (result): result is PromiseRejectedResult => result.status === 'rejected',
          );
          // 第一条冒出去，由监督者的 onError 记账；其余的在这里各记一行——
          // 不记的话，第二个观察者的失败连一行日志都不会有。
          for (const failure of failures.slice(1)) logger.error('回合边界观察者出错', failure.reason);
          if (failures.length > 0) throw failures[0]!.reason;
        },
        forgetTurn: (agentId) => ownershipObserver.forget(agentId),
      },
      settings: {
        maxResumeRetries: config.agents.maxResumeRetries,
        resumeBackoffMs: config.agents.resumeBackoffMs,
        defaultPermission: { mode: config.agents.permissionMode },
        defaultModelByVendor: {
          'claude-code': config.agents.vendors.claudeCode.model,
          codex: config.agents.vendors.codex.model,
          kimi: config.agents.vendors.kimi.model,
        },
        idleTimeoutMs: config.agents.idleTimeoutMs,
        // 回合看门狗复用"任务停滞"的阈值：两者量的都是**静默时长**（这个 Agent
        // 有多久没出过声），只是一个看任务线程、一个看归一化事件流。
        // 两个独立的数字只会让人调错那一个。
        turnWatchdogMs: config.agents.taskStallTimeoutMs,
        // 任务目录根 + worktrees 根（07 号票路线 C：worktree 经 additionalDirectories
        // 放行，粒度是根——K4 的既有决策原样复用，逐任务收窄那笔账不重付）。
        // 理由见 SupervisorSettings.additionalDirectories。
        additionalDirectories: [config.paths.tasks, config.paths.worktrees],
      },
      // 每个 Agent 拿到指向自己那条 URL 的 MCP 配置：端点共用，身份靠 token 区分。
      mcpConfigFor: async (agent) => {
        if (mcpBaseUrl === null) {
          logger.warn(`内核工具面尚未就绪，Agent ${agent.name} 本次未注入 MCP 工具面`);
          return undefined;
        }
        // 模板作者为这个成员声明的额外 MCP 工具（SPEC §9.3：差异全在模板层——
        // 身份提示词 + **可选 MCP 工具** + 工作区类型）。现读文件：人改了
        // team.yaml 的 mcpServers，下一次拉起它就生效。
        //
        // 取不到就当没有额外工具，但**要说一声**：一个"我明明在模板里配了工具、
        // Worker 却没有"的静默失效，正是本项目的头号红线。
        let extraServers: ExtraMcpServer[] = [];
        try {
          const member = await teamService.memberOfAgent(agent);
          extraServers = (member?.mcpServers ?? []).map((server) => ({
            name: server.name,
            url: server.url,
          }));
        } catch (error) {
          logger.warn(
            `读取 Agent ${agent.name} 的团队模板失败，本次未注入模板声明的额外 MCP 工具：` +
              `${error instanceof Error ? error.message : String(error)}`,
          );
        }
        return buildMcpConfig(mcpBaseUrl, await agentStore.mcpTokenOf(agent.id), extraServers);
      },
      // 动态层（SPEC §9.2 第三层）：团队拓扑、频道、成员名单、手上的任务。
      // 每次拉进程都重新问一次——它回答的是"我此刻身处什么局面"，而那个答案
      // 在每个回合都要成立（见 prompts/dynamic.ts 顶部）。
      dynamicContextFor: async (agent) => {
        if (dynamicSources === null) {
          logger.warn(`领域服务尚未就绪，Agent ${agent.name} 本次未注入动态层提示词`);
          return undefined;
        }
        return buildDynamicContext(agent, dynamicSources);
      },
      approvals: approvalGate,
      // 07 号票路线 C：per-Agent 家目录（省略 cwd 创建时分配）要落在 paths.agents 下
      paths: config.paths,
      onLog: (message) => logger.info(message),
      onError: (error) => logger.error('Agent 监督者出错', error),
    });

    // 团队资产领域服务（SPEC §9；05 号票）。构造在 supervisor 之后：按模板实例化要
    // 经它建 Agent 记录。**没有数据库状态**，所以也没有对账——团队的当前态就是磁盘上
    // 那几个文件。
    const teamService = new TeamAssetService({
      teamsRoot: config.paths.teams,
      eventLog,
      agents: supervisor,
      // Workspace 注册表接缝（07 号票）：惰性取值、每次现读——注册表是文件资产，
      // 手改即生效；装配时读一份存起来会悄悄过期。
      workspaceRepos: () => loadWorkspaceRepoRegistry(config.paths.reposFile),
      onLog: (message) => logger.info(message),
    });
    // 内置模板随包分发（票上第 6 条）。只在目录不存在时写，此后一个字都不改——
    // 文件是真相，用户改了内置模板，改动就是生效的那一份。写出来要说一声：
    // 静默出现一个团队目录与静默不出现同样糟。
    for (const name of ensureBuiltinTeams(config.paths.teams)) {
      const notice =
        `已写出内置团队模板「${name}」到 ${path.join(config.paths.teams, name)}——` +
        '这是你的文件，直接改 team.yaml 与 prompts/ 即可，平台此后不会覆盖它。';
      logger.info(notice);
      startupNotices.push(notice);
    }

    // 协作空间领域服务（SPEC §4；24 号票）。**构造在任务域与项目域之前**：
    // 那两个域都要在自己的创建链条里开空间、同步空间状态，而空间域压根不认识它们
    // ——依赖方向严格单向，不存在环。
    const spaceService = new CollaborationSpaceService({
      db,
      eventLog,
      agents: supervisor,
      // team 成员档（05 号票）：只用来确认 `team:<name>` 这个团队目录真的存在
      teams: teamService,
      onLog: (message) => logger.info(message),
      onError: (error) => logger.error('协作空间服务出错', error),
    });

    // Workspace 仓库注册表查询服务（07 号票）。一个实例两处用：TaskService 拿它把
    // 派单里的仓库名解析成路径，REST 面拿它回答 /api/repos。本身无状态、每次现读
    // 文件资产，共享实例不存在过期问题。
    const repoService = new RepoRegistryService({
      reposFile: config.paths.reposFile,
      teamsRoot: config.paths.teams,
    });

    // 一个实例两处用（28 号票三档与 07 号票同源）：TaskService 拿它建/清现场，
    // REST 面拿它答检查器的台账与差异。台账真相在 DB，共享实例不存在过期问题。
    const worktreeService = new WorktreeService({ worktreesRoot: config.paths.worktrees, db });

    const taskService = new TaskService({
      db,
      eventLog,
      tasksRoot: config.paths.tasks,
      agents: supervisor,
      spaces: spaceService,
      teams: teamService,
      // 07 号票：编码任务的 worktree 现场与"仓库名 → 路径"解析。必填依赖——
      // 缺了的话 delegate 带 repos 会在内核里炸，而不是静默不建现场。
      worktrees: worktreeService,
      repos: repoService,
      // 同一个池实例喂两路（11 号票）：supervisor 管"回合能不能起"，taskService
      // 管"单能不能派"——判据同源，才不会出现"派单被拦、回合照跑"的分叉。
      quota: quotaPools,
      // 09 号票：strict 项目的派单拦截与依赖未就绪的顾问式警告。
      dag: dagObserver,
      // 防循环三段式的两个上限（21 号票），来自 shared/config.ts（可配置，
      // 且启动时已校验 maxNoProgressMessages > maxChainDepth）。
      loopGuard: {
        maxChainDepth: config.agents.maxChainDepth,
        maxNoProgressMessages: config.agents.maxNoProgressMessages,
      },
      onLog: (message) => logger.info(message),
      onError: (error) => logger.error('任务服务出错', error),
    });

    // 项目领域服务（SPEC §4）。构造顺序刻意在 TaskService 之后：升格链条要把任务
    // 挂进项目，而那一步必须经任务域自己的方法（ProjectTaskPort），项目域没有
    // 任何别的途径能碰任务状态。反向依赖不存在——TaskService 只读 projects 表来
    // 校验派单时的归属项目，不依赖这个服务。
    const projectService = new ProjectService({
      db,
      eventLog,
      agents: supervisor,
      tasks: taskService,
      spaces: spaceService,
      onLog: (message) => logger.info(message),
      onError: (error) => logger.error('项目服务出错', error),
    });

    const emergencyService = new EmergencyService({
      eventLog,
      tasks: taskService,
      projects: projectService,
      teams: teamService,
      agents: supervisor,
    });

    // 三个域都就位了，动态层的事实来源可以填上（在此之前不可能有 Agent 被拉起）
    dynamicSources = { teams: teamService, spaces: spaceService, tasks: taskService };

    // Manager 是 Workspace 单例（SPEC §5），默认 Claude Code——三家里唯一支持
    // 逐操作审批回调的（SPEC §2 约束 5）。**刻意不在启动时自动创建**：
    // 创建它等于拉起一个真实 CLI 进程并开始烧订阅额度，那该是人显式同意的一步。
    const managerService = createManagerService({
      registry: supervisor,
      defaults: {
        name: DEFAULT_MANAGER_NAME,
        vendor: 'claude-code',
        cwd: config.paths.manager,
        model: config.agents.vendors.claudeCode.model,
      },
      onLog: (message) => logger.info(message),
    });

    // 内核周期监控（SPEC §7）。构造在 taskService 之后：它同时要读 Agent 的进程台账
    // 与任务状态机，而这两者的依赖方向是单向的（监控 → 两个域，两个域互不知道它）。
    const monitor = new AgentMonitor({
      supervisor,
      taskService,
      eventLog,
      // 池不持有自己的定时器（唯一周期定时器纪律），到期解冻跟着 sweep 走
      quotaPools,
      settings: {
        intervalMs: config.agents.monitorIntervalMs,
        taskAckTimeoutMs: config.agents.taskAckTimeoutMs,
        taskStallTimeoutMs: config.agents.taskStallTimeoutMs,
        maxNudges: config.agents.maxNudges,
      },
      onLog: (message) => logger.info(message),
      onError: (error) => logger.error('内核监控出错', error),
    });

    // SPEC §6 的监督那一段："仍失败**任务标 blocked** + 通知你"。
    // 用订阅而不是回调，是为了不让监督者认识任务域——那条依赖一旦建立，
    // Agent 生命周期与任务状态机就绑死了（见 monitor.ts 的说明）。
    const unsubscribeAgentFailed = eventLog.subscribe((event) => {
      if (event.type !== NOTIFICATION_EVENT_TYPES.agentFailed) return;
      if (event.agentId === null) return;
      void monitor
        .blockTasksOfFailedAgent(event.agentId)
        .catch((error) => logger.error('把异常 Agent 的任务转阻塞时出错', error));
    });

    const statusProviders: Record<string, () => unknown | Promise<unknown>> = {
      tasks: () => taskService.summary(),
      projects: () => projectService.summary(),
      spaces: () => spaceService.summary(),
      teams: () => teamService.summary(),
      // 工作台摘要要说清楚"有没有 Manager"：没有的话 `coagent do` 会走直派，
      // 而人多半以为自己在跟 Manager 说话（SPEC §13：不静默）
      manager: async () => {
        const manager = await managerService.find();
        return manager === null
          ? { present: false }
          : {
              present: true,
              id: manager.id,
              name: manager.name,
              vendor: manager.vendor,
              state: manager.state,
            };
      },
      agents: async () => ({
        ...supervisor.status(),
        vendors: registry.vendors(),
        total: (await supervisor.list()).length,
      }),
      /**
       * 逐操作审批的当下状态（15 号票）。
       *
       * `pending` 必须报出来：每一条挂着的审批都**卡着一个 Agent 的一步操作**，
       * 而那个 Agent 在任何视图里看起来只是"没动静"——与进程崩溃、与回合卡死
       * 长得一模一样。`coagent status` 上有这个数字，人才知道该去看收件箱。
       */
      approvals: () => ({
        mode: config.agents.approvalMode,
        pending: approvalService.pendingCount(),
        timeoutMs: config.agents.approvalTimeoutMs,
      }),
      // 厂商池快照（11 号票）：哪几家冻着、各自的并发占用与排队数。
      // 冻结是要人知道的一等故障态，`coagent status` 上看得见才不算藏着。
      pools: () => quotaPools.poolSnapshot(),
      postgres: async () => ({
        container: pgContainer,
        url: externalPostgresUrl ? '(外部 PostgreSQL)' : postgres.displayUrl,
        storage: pgStorage,
        ...(pgContainer ? await postgresStatus(pgContainer).catch(() => ({ state: 'unknown' })) : {}),
      }),
    };

    let stopping = false;
    let running: RunningKernel;

    // 静态 GUI（16 号票）：构建产物在 <包根>/dist/gui（src 与 dist 两种运行形态
    // 距包根同深，同一个相对路径都成立）。产物不存在不是错误——开发期没跑
    // `npm run build` 就是这个形态——但必须留一行日志，"内核起来了、页面 404、
    // 谁也不知道为什么"是本项目明令禁止的静默失败。
    const guiDistDir = path.resolve(fileURLToPath(import.meta.url), '../../..', 'dist', 'gui');
    const guiAvailable = fs.existsSync(path.join(guiDistDir, 'index.html'));
    if (!guiAvailable) {
      logger.info(`GUI 静态产物不存在（${guiDistDir}），本次只提供 API 面；构建后重启即可`);
    }

    const api = createApiServer({
      ...(guiAvailable ? { gui: { distDir: guiDistDir } } : {}),
      eventLog,
      version,
      // 人这一侧的凭据。**只到这里**：它不进 buildMcpConfig、不进 Agent 的环境变量、
      // 不进 daemon.json（见 shared/kernel-token.ts 的说明）。
      auth: { token: kernelToken.token, tokenFile: kernelToken.file },
      supervisor,
      taskService,
      // 28 号票三档：任务检查器的 worktree 台账/差异只读端点
      worktreeService,
      projectService,
      // 09 号票：GET /api/projects/:ref/dag（SPEC §8.5 第 1 件感知事）
      dagObserver,
      spaceService,
      teamService,
      repoService,
      emergencyService,
      // 池的第三路出口（11 号票）：/api/quota/pools 快照 + 人工解冻入口
      quotaPools,
      agentStore,
      managerService,
      approvalGate,
      approvalService,
      turnCorrelationFor: (agentId) => supervisor.currentTurnCorrelation(agentId),
      statusProviders,
      onError: (error) => logger.error('API 内部错误', error),
      onStopRequest: async () => {
        if (stopping) return;
        await running.stop();
      },
    });
    cleanup.push(() => api.close());
    cleanup.push(async () => {
      unsubscribeAgentFailed();
      detachQuotaPools();
      await monitor.stop();
    });
    cleanup.push(() => supervisor.stopAll());

    const address = await api.listen({ host: config.host, port: config.port });
    logger.info(`内核 API 监听于 http://${address.host}:${address.port}`);

    // 工具面地址现在才确定。此前不可能有 Agent 被拉起——拉 Agent 的唯一入口是
    // REST，而 REST 到这一行才开始接请求。
    mcpBaseUrl = `http://${address.host}:${address.port}`;

    writeDaemonState(config.paths, {
      pid: process.pid,
      host: address.host,
      port: address.port,
      version,
      startedAt: new Date().toISOString(),
      pgContainer,
      pgUrl: externalPostgresUrl ? '(外部 PostgreSQL)' : postgres.displayUrl,
      pgStorage,
      ...(startupNotices.length > 0 ? { notices: startupNotices } : {}),
      logFile: config.paths.daemonLogFile,
    });

    running = {
      // 端口避让后 config.postgres 已经过期，挂出去的必须是真正生效的那一份
      config: { ...config, postgres },
      version,
      logger,
      db,
      eventLog,
      api,
      supervisor,
      monitor,
      taskService,
      projectService,
      spaceService,
      teamService,
      emergencyService,
      managerService,
      quotaPools,
      host: address.host,
      port: address.port,
      statusProviders,
      stop: async () => {
        if (stopping) return;
        stopping = true;
        logger.info('守护进程正在停止…');
        await eventLog
          .append({ type: KERNEL_EVENT_TYPES.daemonStopping, payload: { pid: process.pid } })
          .catch(() => undefined);
        await api.close().catch((e) => logger.error('关闭 API 失败', e));
        // 退订要在停监控之前：留着的话，停机过程中产生的一条 agentFailed
        // 会在连接池关掉之后发查询，症状是停机流程整个挂住。
        unsubscribeAgentFailed();
        // 额度池订阅同理：停机过程中的 quota.limited 不该再触发冻结通知的追加
        detachQuotaPools();
        // 监控器先停：它持有周期定时器且会在扫描中发查询，晚于连接池关闭就会挂住
        await monitor.stop().catch((e) => logger.error('停止内核监控失败', e));
        // Agent 子进程必须在关连接池之前停干净：留下的 CLI 进程会变成孤儿，
        // 而且监督者还在往库里写事件——顺序反了停机会挂住。
        // 挂着的审批要在停 Agent 之前收口：它们各自卡着一个在飞的 MCP 请求，
        // 不答复的话那些请求会挂到 HTTP 超时，而 Agent 侧只看到一个含糊的网络错误——
        // 它无从知道「这一步没被放行」。按拒绝答复则是一句它读得懂的话。
        await approvalService.shutdown().catch((e) => logger.error('收口逐操作审批失败', e));
        await supervisor.stopAll().catch((e) => logger.error('停止 Agent 进程失败', e));
        await pool.end().catch((e) => logger.error('关闭数据库连接池失败', e));
        clearDaemonState(config.paths);
        logger.info('守护进程已停止');
      },
    };

    // 启动对账（SPEC §6）：库里写着 active 的 Agent 在这个新进程里一个都不存在，
    // 全部降级为 sleeping 并留下事件。**刻意不自动重新拉起**——理由见 reconcile 的注释。
    // 必须在监控器上线之前跑完：否则第一轮扫描会对着一批"看着在跑其实没有进程"的
    // Agent 发催办，而那些催办一条都投不出去。
    await supervisor.reconcile('startup').catch((e) => logger.error('启动对账失败', e));
    monitor.start();

    await eventLog.append({
      type: KERNEL_EVENT_TYPES.daemonStarted,
      payload: { pid: process.pid, version, host: address.host, port: address.port },
    });
    logger.info(`CoAgenthub 守护进程已就绪（pid ${process.pid}）`);

    return running;
  } catch (error) {
    return fail(error);
  }
}
