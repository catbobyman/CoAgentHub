import fs from 'node:fs';
import { randomBytes } from 'node:crypto';
import os from 'node:os';
import { CoagentError } from './errors.js';
import { resolveDataPaths, type DataPaths } from './paths.js';

/** 内核默认监听端口。改动会破坏已有 CLI/GUI 书签，只在 major 版本改。 */
export const DEFAULT_PORT = 7317;
/** PostgreSQL 容器映射到宿主机的端口（避开本机可能已有的 5432）。 */
export const DEFAULT_PG_HOST_PORT = 55432;
export const DEFAULT_PG_IMAGE = 'postgres:16-alpine';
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
      // auto: Linux/macOS 用 ~/.coagenthub/pgdata，Windows 用 Docker 具名卷，
      // 原因见 resolvePgStorage 注释。可改为 "bind" / "volume" 强制。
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
 * SPEC §11 写的是"数据卷 ~/.coagenthub/pgdata"，在 Linux/macOS 上照做即可。
 * 但 Windows 上把 NTFS 目录 bind 挂进 Linux 容器，走的是 Docker Desktop 的
 * 9p/drvfs 转换层：文件权限恒为 0777 且 chmod 无效，而 initdb 强制要求数据目录
 * 权限为 0700，直接失败（"data directory has group or world access"）。
 * Windows 是首要目标平台，因此 auto 在 win32 上选 Docker 具名卷。
 * 用户可用 postgres.storage 强制覆盖。
 */
export function resolvePgStorage(
  mode: PgStorageMode,
  platform: NodeJS.Platform | string,
  locations: { pgdata: string; volumeName: string },
): ResolvedPgStorage {
  const effective: 'bind' | 'volume' =
    mode === 'auto' ? (platform === 'win32' ? 'volume' : 'bind') : mode;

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
      platform === 'win32' && mode === 'auto'
        ? `PostgreSQL 数据落在 Docker 具名卷 ${locations.volumeName}` +
          `（Windows 上 NTFS 目录 bind 挂载无法满足 initdb 的 0700 权限要求；` +
          `如需强制使用 ${locations.pgdata}，在 config.json 设 postgres.storage = "bind"）`
        : `PostgreSQL 数据落在 Docker 具名卷 ${locations.volumeName}`,
  };
}
