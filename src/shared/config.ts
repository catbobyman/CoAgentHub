import fs from 'node:fs';
import { randomBytes } from 'node:crypto';
import os from 'node:os';
import { CoagentError } from './errors.js';
import { resolveDataPaths, ensureDataDirs, type DataPaths } from './paths.js';

/** 内核默认监听端口。改动会破坏已有 CLI/GUI 书签，只在 major 版本改。 */
export const DEFAULT_PORT = 7317;
/**
 * PostgreSQL 容器映射到宿主机的端口。
 *
 * 选值有两个硬约束，改它之前先读完：
 *
 * 1. **必须低于 49152**——那是 Windows 动态端口区间的起点（见 docker/host-port.ts 的
 *    `DEFAULT_DYNAMIC_PORT_START`）。系统会在那个区间里**动态保留**一段段端口给
 *    Hyper-V / WSL2，`netsh int ipv4 show excludedportrange protocol=tcp` 能看到，
 *    而这些区间**每次重启都变**，Docker Desktop 本身又跑在 WSL2 上。
 *    落在区间里的默认值不是"运气不好"，是结构性选错了地盘：真冷启动的第一条命令
 *    会时不时直接失败（Docker 抛一句原始英文 `bind: An attempt was made to access
 *    a socket in a way forbidden by its access permissions`），或者每次都要靠
 *    22 号票的避让逻辑救场。上一版默认值 55432 正是这么错的——本机实测撞在
 *    保留区间 55373-55472 里。
 * 2. **不能是 5432**：本机可能已经装着 PostgreSQL，撞上去会连到别人的库。
 *
 * 15432 同时满足两条，且末四位保留 5432 便于一眼认出这是"那个 PostgreSQL 端口"。
 * 下一个想改它的人：别挑一个好看的高位数字，高位数字恰恰是系统的地盘。
 */
export const DEFAULT_PG_HOST_PORT = 15432;
/**
 * PostgreSQL 镜像。
 *
 * 固定到具体大版本而不是 `postgres:alpine`：镜像 tag 漂移会让某天的 `docker pull`
 * 悄悄换掉大版本，而 PG 数据目录跨大版本不兼容——用户的数据卷会直接起不来。
 * 升级大版本必须是一次显式变更并配 pg_upgrade 方案。
 */
export const DEFAULT_PG_IMAGE = 'postgres:17-alpine';
export const DEFAULT_PG_CONTAINER = 'coagenthub-postgres';
export const DEFAULT_PG_VOLUME = 'coagenthub-pgdata';
/** 仅在配置文件尚未生成时使用；ensureConfigFile 会立刻用随机口令替换它。 */
export const FALLBACK_PG_PASSWORD = 'coagenthub-bootstrap';

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';
/** PG 数据卷策略：auto 按平台自动决定，bind 用宿主目录，volume 用 Docker 具名卷。 */
export type PgStorageMode = 'auto' | 'bind' | 'volume';

export interface PostgresConfig {
  containerName: string;
  image: string;
  hostPort: number;
  user: string;
  password: string;
  database: string;
  storage: PgStorageMode;
  volumeName: string;
  /** 完整连接串（含密码），仅用于建连接，不要打日志 */
  connectionString: string;
  /** 脱敏展示串，可安全打日志与展示给用户 */
  displayUrl: string;
}

/** 单家 CLI 的调起配置。14 号票为 Kimi 加一份同形状的。 */
export interface VendorCliConfig {
  /** 可执行文件名或完整路径 */
  command: string;
  /** 前置参数。留给"实际命令是 `node xxx.js`"这类装法，正常安装用不到。 */
  commandArgs: string[];
  /** 默认模型；null = 用 CLI 自己的默认 */
  model: string | null;
  /**
   * 显式声明加载哪些设置来源（Claude Code 的 `--setting-sources`，取值
   * `user` / `project` / `local` 的逗号组合）。
   *
   * SPEC §2 约束 6：Claude Code 的 `--bare` 将成为 `-p` 的默认行为，届时设置、
   * MCP、hooks 都不再自动发现。显式传参是唯一不受这次翻转影响的做法。
   *
   * ## 默认含 `user`，意味着平台 spawn 的 Agent **会继承用户个人的全局设置**
   *
   * 包括 `~/.claude/settings.json` 里的 hooks、model、env、权限白名单。这是刻意的：
   * SPEC §1.2 的产品定位是"复用各 CLI 自己的登录态"，而对**用 apiKeyHelper 取凭据**
   * 的用户来说，凭据恰恰就写在 user 级设置里——去掉 `user` 会直接把他们的 Agent
   * 打成认证失败。（OAuth / keychain 那一路不受本参数影响，只有 `--bare` 会切断。）
   *
   * 代价是真实存在的，本机实测到过一例：用户配了 11 类 hooks，其中一个 Stop hook
   * 的 timeout 是 86400 秒。平台 spawn 的每个 Worker 都会执行它们，实测每回合
   * 产生一条 `stop-hook-error`。这类 hook 面向的是用户自己的交互式终端，
   * 挂在无人值守的平台 Worker 上既无意义又有挂起风险。
   *
   * 所以处置是**保持继承 + 让故障可见 + 留出隔离开关**，而不是默认切断：
   *   - 可见：hook 失败经 `system/notification` 归一化成 `notice` 事件入库
   *     （见 adapters/claude-code/normalize.ts），`coagent agent logs` 能看到。
   *     注意这只是**日志级**可见，还没进 Inbox——它每回合都会来一条，
   *     直接投进 Inbox 会把收件箱刷爆。要升级成"运行失败"级通知（SPEC §4）
   *     得先有去重/收敛策略，那是 09 号票（观察者）的事；
   *   - 隔离：把本项设成 `project,local`（或经 `COAGENTHUB_CLAUDE_SETTING_SOURCES`）
   *     即可让 Worker 不再继承个人 hooks，代价是同时失去 user 级的权限白名单、
   *     env 与 apiKeyHelper。**别用 `--safe-mode` 代替**：它会连 `--mcp-config`
   *     之外的定制一起关掉，波及面远大于此。
   */
  settingSources: string;
}

export interface AgentsConfig {
  /**
   * 进程意外退出后最多自动 resume 几次（SPEC §6：有限次重试，仍失败则通知人）。
   * 设 0 表示不自动重试，崩了就直接标异常。
   *
   * ## 它数的是"连续失败的回合"，与进程形态无关（10 号票裁决）
   *
   * 常驻形态下一次崩溃 = 一个进程没了；一次性形态下一次崩溃 = 一条消息没跑完。
   * 两者看着不同，但**代价的量纲是一样的**：每一次都要重新拉一个进程、重新
   * resume 一次会话、并且很可能重新烧一次额度。所以计数口径统一为"连续失败次数"，
   * 任一回合成功即清零（见 supervisor 的 turn_end 处理）。
   *
   * 刻意**不**按形态给两套上限：那会让"我的 Codex Worker 为什么比 Claude 早三倍
   * 被标异常"变成一个要翻两处配置才答得出的问题。
   */
  maxResumeRetries: number;
  /** 重试退避基数（毫秒），第 n 次等 n × 该值。 */
  resumeBackoffMs: number;
  /**
   * 空闲多久自动优雅休眠（SPEC §6：空闲超 idleTimeout 内核优雅终止进程）。
   *
   * 0 = 关闭自动休眠。默认 30 分钟：常驻 CLI 进程本身不烧额度，但它占内存、
   * 占着一份会话存档，而且**平台重启时它是孤儿的来源**。休眠是无损的——
   * 会话存档还在，下一条定向消息会把它原样唤醒并 resume 回原 cwd。
   */
  idleTimeoutMs: number;
  /**
   * 内核周期监控的扫描间隔（SPEC §7：周期监控内核化，无 Agent Heartbeat）。
   *
   * 这个定时器是**内核**在跑，不是 Agent 在轮询——Agent 只在真有事时才被唤醒，
   * 因此扫描频率高一点也不烧额度。默认 30 秒。
   */
  monitorIntervalMs: number;
  /**
   * 任务派出去多久还没被 ack 就算超时（SPEC §7：任务超时由内核定时器发现）。
   *
   * 默认 5 分钟。到点内核会构造一条带上下文的催办消息定向唤醒执行者，
   * 而不是让人对着一个停在 assigned 的任务干等到 `do --wait` 超时。
   */
  taskAckTimeoutMs: number;
  /** 任务进行中但整条线程多久没有任何动静就算停滞。默认 15 分钟。 */
  taskStallTimeoutMs: number;
  /**
   * 同一个任务最多催几次，超了就转人（进收件箱）。
   *
   * 必须有上限：一个真的卡死的 Agent 会把每一次催办都变成一次额度支出，
   * 而无限重试的症状是"账单在涨、任务没动、没人知道"。
   */
  maxNudges: number;
  /**
   * 因果链 TTL（21 号票：Agent 间 request/escalate 投递的防循环三段式之一）。
   *
   * 连续多少条投递消息算一条未重置的因果链，到顶转人。默认 6：一次"提问 → 回答"
   * 是两跳，6 等于**三个完整来回**的澄清——量级参考 `maxNudges`（催办是纯开销，
   * 上限小；这里是真协作，放宽到三倍）。人发起的消息或任务状态推进都会重开新链。
   */
  maxChainDepth: number;
  /**
   * 无进展预算（21 号票：防循环三段式的另一半）。
   *
   * 同一任务连续多少条投递消息没有任何状态推进就转人。**必须明显大于
   * `maxChainDepth`**，否则预算会先撞上、TTL 那一段永远走不到——启动时会校验
   * 这条关系并明确报错，而不是接受一个自相矛盾的配置。默认 20。
   */
  maxNoProgressMessages: number;
  /**
   * 默认静态审批策略。
   *
   * 默认 accept-edits 而不是 bypass：Worker 要能自己写文件才干得成活，
   * 但"全放行"意味着任意 shell 命令无审批执行，不该是零配置默认值。
   * 逐操作审批（仅 Claude Code 支持，SPEC §2 约束 5）由 15 号票接入。
   */
  permissionMode: 'default' | 'accept-edits' | 'plan' | 'bypass';
  vendors: {
    claudeCode: VendorCliConfig;
    codex: CodexVendorConfig;
  };
}

/**
 * Codex CLI 的调起配置（12 号票）。
 *
 * 刻意**不复用** {@link VendorCliConfig}：那里的 `settingSources` 是 Claude Code
 * 专有的（`--setting-sources`），Codex 没有对应物；反过来 Codex 有两个别家没有的
 * 取舍项。硬凑成一个形状会让配置文件里出现"设了但那家根本不看"的字段——
 * 而"设了没生效且不报错"正是本项目明令禁止的失败形态。
 */
export interface CodexVendorConfig {
  command: string;
  commandArgs: string[];
  model: string | null;
  /**
   * Windows 上请求沙箱时怎么办（SPEC §2 约束 1）。
   *
   * - `refuse-create`（默认）：**拒绝创建 Codex Agent**，并在错误里给出两条出路。
   *   Windows 上 Codex 拿不到任何 OS 沙箱（要拉一个需 UAC 提权的 setup helper，
   *   无头内核满足不了），而 SPEC §2 约束 1 给无沙箱配的补偿手段是 git worktree
   *   弱隔离——那是 07 号票、尚未落地。默认降级等于"你要沙箱，我给你无沙箱"，
   *   正是本项目明令禁止的失败形态。07 落地后这里改回 `bypass`。
   * - `bypass`：降级为 `--dangerously-bypass-approvals-and-sandbox`，
   *   并在事件日志里留一条说明。不降级则 Worker 每条命令都失败。
   * - `as-requested`：照原样传沙箱模式，命令会失败。要"跑不成也不放权"的人选它。
   *   **注意它与 `refuse-create` 不是一回事**：这一档 Agent 建得起来、看着在跑，
   *   只是什么都干不成。
   *
   * 判据与理由见 adapters/codex/adapter.ts 的 `windowsSandboxRefusal`。
   */
  windowsSandbox: 'refuse-create' | 'bypass' | 'as-requested';
  /**
   * 是否给 Codex Agent 加 `--ignore-user-config`（默认 false）。
   *
   * 关着时，用户 `~/.codex/config.toml` 里配的全部 MCP server 都会进 Worker 的工具面；
   * 开着时连模型、provider、skills 一起不读（认证仍走 CODEX_HOME）。
   * Codex 只有这两档，没有 Claude Code 的 `--strict-mcp-config` 那种只收紧 MCP 的做法。
   */
  ignoreUserConfig: boolean;
}

export interface KernelConfig {
  host: string;
  port: number;
  postgres: PostgresConfig;
  agents: AgentsConfig;
  logLevel: LogLevel;
  paths: DataPaths;
}

export interface LoadConfigOptions {
  home?: string;
  env?: Record<string, string | undefined>;
  /** 读取配置文件的钩子，返回 null 表示文件不存在。仅测试注入用。 */
  readFile?: (path: string) => string | null;
}

function readFileOrNull(filePath: string): string | null {
  try {
    return fs.readFileSync(filePath, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw new CoagentError('invalid_request', `读取配置文件 ${filePath} 失败`, { cause: error });
  }
}

/**
 * 解析端口号。
 *
 * allowEphemeral 时接受 0 = "由系统分配空闲端口"。内核监听端口允许这么用：
 * 真实端口在 listen 之后写进 daemon.json，CLI/GUI 一律从那里读而不是猜约定端口，
 * 所以 0 是完全可用的形态（测试并发、以及用户想同时跑多个实例时靠它）。
 * PostgreSQL 宿主端口不给这个待遇——它要写进连接串，必须是确定值。
 */
function parsePort(
  value: string | number | undefined,
  fallback: number,
  label: string,
  options: { allowEphemeral?: boolean } = {},
): number {
  if (value === undefined || value === '') return fallback;
  const n = typeof value === 'number' ? value : Number(value);
  const min = options.allowEphemeral ? 0 : 1;
  if (!Number.isInteger(n) || n < min || n > 65535) {
    throw new CoagentError('invalid_request', `${label} 必须是 ${min}-65535 的整数，实得 "${value}"`, {
      details: { value },
    });
  }
  return n;
}

/** 解析非负整数配置项，给出的值不合法就明确报错而不是悄悄取默认值。 */
function parseCount(value: string | number | undefined, fallback: number, label: string): number {
  if (value === undefined || value === '') return fallback;
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isInteger(n) || n < 0) {
    throw new CoagentError('invalid_request', `${label} 必须是非负整数，实得 "${value}"`, {
      details: { value },
    });
  }
  return n;
}

const PERMISSION_MODES = ['default', 'accept-edits', 'plan', 'bypass'] as const;
/** 报错时把三档全列出来：只列一两档会把人推向另一档而不是他真正想要的那一档。 */
const WINDOWS_SANDBOX_POLICIES: readonly CodexVendorConfig['windowsSandbox'][] = [
  'refuse-create',
  'bypass',
  'as-requested',
];

/**
 * 解析布尔配置项。
 *
 * **看不懂的值一律抛错，绝不当成 false。** 写 `=1` / `=yes` 却静默变成 false 是
 * "设了没生效且不报错"，而这一项恰好管着 Worker 能看到哪些 MCP server——
 * 想收紧工具面的人会以为自己收紧了。
 */
function parseBoolean(value: unknown, fallback: boolean, label: string): boolean {
  if (value === undefined || value === null || value === '') return fallback;
  if (typeof value === 'boolean') return value;
  const text = String(value).trim().toLowerCase();
  if (['true', '1', 'yes', 'on'].includes(text)) return true;
  if (['false', '0', 'no', 'off'].includes(text)) return false;
  throw new CoagentError(
    'invalid_request',
    `${label} 必须是布尔值（true / false / 1 / 0 / yes / no），实得 "${String(value)}"`,
    { details: { value } },
  );
}

/**
 * 防循环三段式的两个上限（21 号票）。
 *
 * 单独拆出来是因为它们之间有一条**跨字段**的不变量：`maxNoProgressMessages`
 * 必须明显大于 `maxChainDepth`，否则无进展预算会先撞上、因果链 TTL 那一段
 * 永远走不到，等于白写（推演 §4.6）。这条不变量只在这里校验一次。
 */
function loadLoopGuardConfig(
  file: Record<string, any>,
  env: Record<string, string | undefined>,
): Pick<AgentsConfig, 'maxChainDepth' | 'maxNoProgressMessages'> {
  const maxChainDepth = parseCount(
    env.COAGENTHUB_MESSAGE_MAX_CHAIN_DEPTH ?? file.maxChainDepth,
    6,
    'agents.maxChainDepth',
  );
  const maxNoProgressMessages = parseCount(
    env.COAGENTHUB_MESSAGE_MAX_NO_PROGRESS ?? file.maxNoProgressMessages,
    20,
    'agents.maxNoProgressMessages',
  );
  if (maxNoProgressMessages <= maxChainDepth) {
    throw new CoagentError(
      'invalid_request',
      `agents.maxNoProgressMessages（${maxNoProgressMessages}）必须大于 agents.maxChainDepth` +
        `（${maxChainDepth}）——否则无进展预算会先撞上，因果链 TTL 永远走不到，等于白配。`,
      { details: { maxChainDepth, maxNoProgressMessages } },
    );
  }
  return { maxChainDepth, maxNoProgressMessages };
}

/**
 * Agent 相关配置（SPEC §6）。
 *
 * 全部有默认值——守护进程必须在零配置下就能拉起一个 Claude Code Agent，
 * "先写配置文件才能用"是被明确否决的形态。
 */
function loadAgentsConfig(
  file: Record<string, any>,
  env: Record<string, string | undefined>,
): AgentsConfig {
  const vendors = (file.vendors ?? {}) as Record<string, any>;
  const claude = (vendors.claudeCode ?? {}) as Record<string, any>;
  const codex = (vendors.codex ?? {}) as Record<string, any>;

  const permissionMode = (env.COAGENTHUB_AGENT_PERMISSION_MODE ??
    file.permissionMode ??
    'accept-edits') as AgentsConfig['permissionMode'];
  if (!PERMISSION_MODES.includes(permissionMode)) {
    throw new CoagentError(
      'invalid_request',
      `agents.permissionMode 只能是 ${PERMISSION_MODES.join(' / ')}，实得 "${permissionMode}"`,
    );
  }

  // 前置参数用 JSON 数组表达而不是空格分隔：路径里有空格是常态，
  // 空格分隔会在 "C:\Program Files\..." 上直接劈错。
  const parseCommandArgs = (fileValue: unknown, rawArgs: string | undefined, varName: string): string[] => {
    if (rawArgs === undefined || rawArgs.trim() === '') {
      return Array.isArray(fileValue) ? (fileValue as unknown[]).map(String) : [];
    }
    try {
      const parsed = JSON.parse(rawArgs);
      if (!Array.isArray(parsed)) throw new Error('不是数组');
      return parsed.map(String);
    } catch (error) {
      throw new CoagentError(
        'invalid_request',
        `${varName} 必须是 JSON 字符串数组，例如 ["--foo"]，实得 ${rawArgs}`,
        { cause: error },
      );
    }
  };

  const commandArgs = parseCommandArgs(
    claude.commandArgs,
    env.COAGENTHUB_CLAUDE_COMMAND_ARGS,
    'COAGENTHUB_CLAUDE_COMMAND_ARGS',
  );

  const windowsSandbox = (env.COAGENTHUB_CODEX_WINDOWS_SANDBOX ??
    codex.windowsSandbox ??
    'refuse-create') as CodexVendorConfig['windowsSandbox'];
  if (!WINDOWS_SANDBOX_POLICIES.includes(windowsSandbox)) {
    throw new CoagentError(
      'invalid_request',
      `agents.vendors.codex.windowsSandbox 只能是 ${WINDOWS_SANDBOX_POLICIES.join(' / ')}，` +
        `实得 "${windowsSandbox}"`,
    );
  }

  return {
    maxResumeRetries: parseCount(
      env.COAGENTHUB_AGENT_MAX_RESUME_RETRIES ?? file.maxResumeRetries,
      3,
      'agents.maxResumeRetries',
    ),
    resumeBackoffMs: parseCount(
      env.COAGENTHUB_AGENT_RESUME_BACKOFF_MS ?? file.resumeBackoffMs,
      1000,
      'agents.resumeBackoffMs',
    ),
    idleTimeoutMs: parseCount(
      env.COAGENTHUB_AGENT_IDLE_TIMEOUT_MS ?? file.idleTimeoutMs,
      30 * 60_000,
      'agents.idleTimeoutMs',
    ),
    monitorIntervalMs: parseCount(
      env.COAGENTHUB_AGENT_MONITOR_INTERVAL_MS ?? file.monitorIntervalMs,
      30_000,
      'agents.monitorIntervalMs',
    ),
    taskAckTimeoutMs: parseCount(
      env.COAGENTHUB_TASK_ACK_TIMEOUT_MS ?? file.taskAckTimeoutMs,
      5 * 60_000,
      'agents.taskAckTimeoutMs',
    ),
    taskStallTimeoutMs: parseCount(
      env.COAGENTHUB_TASK_STALL_TIMEOUT_MS ?? file.taskStallTimeoutMs,
      15 * 60_000,
      'agents.taskStallTimeoutMs',
    ),
    maxNudges: parseCount(env.COAGENTHUB_TASK_MAX_NUDGES ?? file.maxNudges, 2, 'agents.maxNudges'),
    ...loadLoopGuardConfig(file, env),
    permissionMode,
    vendors: {
      claudeCode: {
        command: env.COAGENTHUB_CLAUDE_COMMAND ?? claude.command ?? 'claude',
        commandArgs,
        model: env.COAGENTHUB_CLAUDE_MODEL ?? claude.model ?? null,
        settingSources:
          env.COAGENTHUB_CLAUDE_SETTING_SOURCES ?? claude.settingSources ?? 'user,project,local',
      },
      codex: {
        command: env.COAGENTHUB_CODEX_COMMAND ?? codex.command ?? 'codex',
        commandArgs: parseCommandArgs(
          codex.commandArgs,
          env.COAGENTHUB_CODEX_COMMAND_ARGS,
          'COAGENTHUB_CODEX_COMMAND_ARGS',
        ),
        model: env.COAGENTHUB_CODEX_MODEL ?? codex.model ?? null,
        windowsSandbox,
        ignoreUserConfig: parseBoolean(
          env.COAGENTHUB_CODEX_IGNORE_USER_CONFIG ?? codex.ignoreUserConfig,
          false,
          'agents.vendors.codex.ignoreUserConfig',
        ),
      },
    },
  };
}

/**
 * 加载内核配置。优先级：环境变量 > ~/.coagenthub/config.json > 内置默认。
 *
 * 后续票新增配置项请加在这里并给出默认值——守护进程必须在零配置下可启动，
 * "必须先写配置文件才能跑"是被明确否决的形态。
 */
export function loadConfig(options: LoadConfigOptions = {}): KernelConfig {
  const env = options.env ?? process.env;
  const home = options.home ?? os.homedir();
  const paths = resolveDataPaths({ home, env });
  const read = options.readFile ?? readFileOrNull;

  const raw = read(paths.configFile);
  let file: Record<string, any> = {};
  if (raw !== null && raw.trim() !== '') {
    try {
      file = JSON.parse(raw);
    } catch (error) {
      throw new CoagentError(
        'invalid_request',
        `配置文件 ${paths.configFile} 不是合法 JSON，请修正或删除后重试`,
        { details: { configFile: paths.configFile }, cause: error },
      );
    }
  }

  const pgFile = (file.postgres ?? {}) as Record<string, any>;

  const host = env.COAGENTHUB_HOST ?? file.host ?? '127.0.0.1';
  const port = parsePort(env.COAGENTHUB_PORT ?? file.port, DEFAULT_PORT, '内核端口', {
    allowEphemeral: true,
  });
  const pgHostPort = parsePort(
    env.COAGENTHUB_PG_PORT ?? pgFile.hostPort,
    DEFAULT_PG_HOST_PORT,
    'PostgreSQL 宿主端口',
  );

  const user = env.COAGENTHUB_PG_USER ?? pgFile.user ?? 'coagent';
  // 兜底口令仅用于"配置文件还没生成"的极早期路径；正常流程由 ensureConfigFile
  // 在首次启动时生成随机口令并落盘，容器口令与配置从此绑定。
  const password = env.COAGENTHUB_PG_PASSWORD ?? pgFile.password ?? FALLBACK_PG_PASSWORD;
  const database = env.COAGENTHUB_PG_DATABASE ?? pgFile.database ?? 'coagenthub';
  const containerName = env.COAGENTHUB_PG_CONTAINER ?? pgFile.containerName ?? DEFAULT_PG_CONTAINER;
  const volumeName = env.COAGENTHUB_PG_VOLUME ?? pgFile.volumeName ?? DEFAULT_PG_VOLUME;
  const storage = (env.COAGENTHUB_PG_STORAGE ?? pgFile.storage ?? 'auto') as PgStorageMode;
  if (!['auto', 'bind', 'volume'].includes(storage)) {
    throw new CoagentError(
      'invalid_request',
      `postgres.storage 只能是 auto / bind / volume，实得 "${storage}"`,
    );
  }

  const logLevel = (env.COAGENTHUB_LOG_LEVEL ?? file.logLevel ?? 'info') as LogLevel;

  return {
    host,
    port,
    logLevel,
    paths,
    agents: loadAgentsConfig(file.agents ?? {}, env),
    postgres: {
      containerName,
      image: env.COAGENTHUB_PG_IMAGE ?? pgFile.image ?? DEFAULT_PG_IMAGE,
      hostPort: pgHostPort,
      user,
      password,
      database,
      storage,
      volumeName,
      ...pgUrls({ user, password, database, hostPort: pgHostPort }),
    },
  };
}

/**
 * 由 user / password / database / 端口拼出两条 URL。
 *
 * 单独拆出来只有一个理由：**端口是会在启动时被改掉的**（22 号票的自动避让），
 * 改端口就必须同时改连接串与展示串。拼串的地方一旦有两处，避让后就会出现
 * "hostPort 是新的、connectionString 还指着旧端口"这种撕裂状态——症状是连不上，
 * 而配置看起来完全正确。
 */
function pgUrls(parts: {
  user: string;
  password: string;
  database: string;
  hostPort: number;
}): Pick<PostgresConfig, 'connectionString' | 'displayUrl'> {
  const { user, password, database, hostPort } = parts;
  return {
    connectionString: `postgres://${encodeURIComponent(user)}:${encodeURIComponent(password)}@127.0.0.1:${hostPort}/${database}`,
    displayUrl: `postgres://${user}@127.0.0.1:${hostPort}/${database}`,
  };
}

/** 换一个宿主端口，连接串与展示串一并重算。返回新对象，不就地改写。 */
export function withPgHostPort(pg: PostgresConfig, hostPort: number): PostgresConfig {
  if (pg.hostPort === hostPort) return pg;
  return {
    ...pg,
    hostPort,
    ...pgUrls({ user: pg.user, password: pg.password, database: pg.database, hostPort }),
  };
}

/**
 * 把避让后的宿主端口写回 ~/.coagenthub/config.json。
 *
 * 不写回的话，每次启动都要重新探测、重新避让，而系统保留区间每次重启都在变——
 * 结果就是端口一次一个样，连接串、日志、用户敲惯的 psql 命令全部作废。
 * 写回之后这次的选择成为事实，下次启动原样复现。
 *
 * **只动 postgres.hostPort 一个字段**：口令尤其不能碰（它在容器 initdb 时被烤进
 * 数据卷，改了就永远连不上已有容器，见 bootstrapConfig 的说明）。
 */
export function persistPgHostPort(paths: DataPaths, hostPort: number): void {
  fs.mkdirSync(paths.root, { recursive: true });
  ensureConfigFile(paths);

  const raw = readFileOrNull(paths.configFile);
  let file: Record<string, any> = {};
  if (raw !== null && raw.trim() !== '') {
    try {
      file = JSON.parse(raw);
    } catch (error) {
      throw new CoagentError(
        'invalid_request',
        `配置文件 ${paths.configFile} 不是合法 JSON，无法写回避让后的端口，请修正或删除后重试`,
        { details: { configFile: paths.configFile }, cause: error },
      );
    }
  }

  file.postgres = { ...(file.postgres ?? {}), hostPort };

  // 先写临时文件再改名：写到一半断电/被杀不会留下一个半截的 config.json，
  // 而半截的 config.json 会让下一次启动连"读配置"这一步都过不去。
  const tmp = `${paths.configFile}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(file, null, 2) + '\n');
  fs.renameSync(tmp, paths.configFile);
}

/**
 * 首次启动时生成 ~/.coagenthub/config.json。
 *
 * 关键点是 PG 口令：必须一次生成、长期稳定——容器初始化时把口令烤进了数据卷，
 * 之后每次连接都得用同一个。所以这里严格幂等，已存在就原样不动。
 */
export function ensureConfigFile(paths: DataPaths): void {
  if (fs.existsSync(paths.configFile)) return;
  fs.mkdirSync(paths.root, { recursive: true });

  const initial = {
    $schema: 'https://coagenthub.dev/config.schema.json',
    host: '127.0.0.1',
    port: DEFAULT_PORT,
    logLevel: 'info',
    postgres: {
      containerName: DEFAULT_PG_CONTAINER,
      image: DEFAULT_PG_IMAGE,
      hostPort: DEFAULT_PG_HOST_PORT,
      user: 'coagent',
      password: randomBytes(18).toString('base64url'),
      database: 'coagenthub',
      // auto: 各平台一律落 ~/.coagenthub/pgdata（见 resolvePgStorage）。
      // 可改为 "bind" / "volume" 强制。
      storage: 'auto',
    },
  };
  // wx: 并发首次启动时只有一个赢家，另一个拿到 EEXIST 视为已就绪
  try {
    fs.writeFileSync(paths.configFile, JSON.stringify(initial, null, 2) + '\n', { flag: 'wx' });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  }
}

/**
 * 引导并加载配置：先把数据目录与 config.json 建好，再读。
 *
 * **顺序是有意义的，不要改回去。** PG 口令在容器 initdb 时被烤进数据卷，此后永远
 * 只能用同一个口令连接。如果先 loadConfig（此时 config.json 尚不存在，口令取
 * FALLBACK_PG_PASSWORD）再生成配置文件，容器就会被兜底口令初始化，而之后每次启动
 * 都读盘上的随机口令去连——第二次 `coagent daemon start` 起就永远连不上。
 *
 * 凡是要拿 postgres.password 去建/连容器的调用方，一律用这个函数而不是 loadConfig。
 */
export function bootstrapConfig(options: LoadConfigOptions = {}): KernelConfig {
  const env = options.env ?? process.env;
  const home = options.home ?? os.homedir();
  const paths = resolveDataPaths({ home, env });

  ensureDataDirs(paths);
  ensureConfigFile(paths);

  return loadConfig(options);
}

export interface ResolvedPgStorage {
  mode: 'bind' | 'volume';
  /** docker -v 的左半边：bind 时是宿主绝对路径，volume 时是卷名 */
  source: string;
  /** 中文说明，会打进启动日志让用户知道数据落在哪 */
  reason: string;
}

/**
 * 决定 PG 数据卷落在哪。
 *
 * SPEC §11 与 01 票都明确要求"数据卷 ~/.coagenthub/pgdata"，因此 auto 一律选 bind，
 * **含 Windows**——用户的数据要在他自己看得见、备份得了的地方。
 *
 * 关于 Windows 的历史顾虑：把 NTFS 目录 bind 挂进 Linux 容器曾因权限转换层导致
 * initdb 失败（要求数据目录 0700，而挂载点恒为 0777）。这一点在当前 Docker Desktop
 * 的 WSL2 后端上已不成立——实测 initdb 正常完成、数据文件确实落在宿主目录、
 * 容器重启后数据完好。但仍有后端组合（如旧的 Hyper-V + CIFS）会踩到，
 * 所以 ensurePostgres 保留了"bind 失败则自动回退具名卷并告知用户"的兜底路径。
 *
 * 用户可用 postgres.storage 强制 bind / volume 覆盖自动判断。
 * 刻意不再按平台分支：真正决定成败的是运行时能不能建起来，由 ensurePostgres 兜底。
 */
export function resolvePgStorage(
  mode: PgStorageMode,
  locations: { pgdata: string; volumeName: string },
): ResolvedPgStorage {
  const effective: 'bind' | 'volume' = mode === 'auto' ? 'bind' : mode;

  if (effective === 'bind') {
    return {
      mode: 'bind',
      source: locations.pgdata,
      reason: `PostgreSQL 数据落在宿主目录 ${locations.pgdata}`,
    };
  }
  return {
    mode: 'volume',
    source: locations.volumeName,
    reason:
      `PostgreSQL 数据落在 Docker 具名卷 ${locations.volumeName}` +
      `（如需改回宿主目录 ${locations.pgdata}，在 config.json 设 postgres.storage = "bind"）`,
  };
}

/** bind 挂载失败回退到具名卷时的说明文案，供日志与 CLI 转述。 */
export function pgStorageFallbackNotice(pgdata: string, volumeName: string): string {
  return (
    `宿主目录 ${pgdata} 的 bind 挂载无法满足 PostgreSQL 初始化对数据目录权限（0700）的要求，` +
    `已自动改用 Docker 具名卷 ${volumeName} 存放数据。` +
    `这通常出现在非 WSL2 的 Docker Desktop 后端上；` +
    `数据可用 \`docker volume inspect ${volumeName}\` 定位，功能不受影响。`
  );
}
