import fs from 'node:fs';
import { randomBytes } from 'node:crypto';
import os from 'node:os';
import { CoagentError } from './errors.js';
import { resolveDataPaths, ensureDataDirs, type DataPaths } from './paths.js';

/** 内核默认监听端口。改动会破坏已有 CLI/GUI 书签，只在 major 版本改。 */
export const DEFAULT_PORT = 7317;
/** PostgreSQL 容器映射到宿主机的端口（避开本机可能已有的 5432）。 */
export const DEFAULT_PG_HOST_PORT = 55432;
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

export interface KernelConfig {
  host: string;
  port: number;
  postgres: PostgresConfig;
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
    postgres: {
      containerName,
      image: env.COAGENTHUB_PG_IMAGE ?? pgFile.image ?? DEFAULT_PG_IMAGE,
      hostPort: pgHostPort,
      user,
      password,
      database,
      storage,
      volumeName,
      connectionString: `postgres://${encodeURIComponent(user)}:${encodeURIComponent(password)}@127.0.0.1:${pgHostPort}/${database}`,
      displayUrl: `postgres://${user}@127.0.0.1:${pgHostPort}/${database}`,
    },
  };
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
