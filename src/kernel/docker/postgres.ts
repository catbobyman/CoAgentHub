import fs from 'node:fs';
import { runDocker, assertDockerAvailable } from './docker-cli.js';
import { resolvePgStorage, type PostgresConfig, type ResolvedPgStorage } from '../../shared/config.js';
import { CoagentError } from '../../shared/errors.js';

/** PostgreSQL 官方镜像固定的数据目录。 */
const CONTAINER_DATA_DIR = '/var/lib/postgresql/data';

/** 首次启动要拉镜像 + initdb，给足时间。 */
const RUN_TIMEOUT_MS = 10 * 60 * 1000;
/** 容器起来后等它接受连接的上限。 */
const READY_TIMEOUT_MS = 90 * 1000;

export function buildMountArg(storage: ResolvedPgStorage): string {
  return `${storage.source}:${CONTAINER_DATA_DIR}`;
}

/**
 * 拼 `docker run` 参数。
 *
 * 纯函数，便于把"端口只绑回环""挂载点正确""Windows 路径不被撕开"这些
 * 关键性质用单测锁死，而不必真起容器。
 */
export function buildRunArgs(pg: PostgresConfig, storage: ResolvedPgStorage): string[] {
  return [
    'run',
    '-d',
    '--name',
    pg.containerName,
    // 只绑 127.0.0.1：单机单用户平台，数据库绝不该对局域网可见
    '-p',
    `127.0.0.1:${pg.hostPort}:5432`,
    '-e',
    `POSTGRES_USER=${pg.user}`,
    '-e',
    `POSTGRES_PASSWORD=${pg.password}`,
    '-e',
    `POSTGRES_DB=${pg.database}`,
    '-v',
    buildMountArg(storage),
    // 开机/Docker 重启后自动回来，但用户显式 docker stop 后不自作主张
    '--restart',
    'unless-stopped',
    '--label',
    'app=coagenthub',
    pg.image,
  ];
}

export interface EnsurePostgresOptions {
  postgres: PostgresConfig;
  /** ~/.coagenthub/pgdata，bind 模式的挂载源 */
  pgdataDir: string;
  platform?: NodeJS.Platform;
  log?: (message: string) => void;
}

export interface EnsurePostgresResult {
  storage: ResolvedPgStorage;
  /** 本次是否新建了容器（用于日志与首次初始化提示） */
  created: boolean;
  containerName: string;
}

type ContainerState = 'missing' | 'running' | 'stopped';

async function inspectContainer(name: string): Promise<ContainerState> {
  const result = await runDocker(['inspect', '-f', '{{.State.Running}}', name], {
    allowFailure: true,
    timeoutMs: 30_000,
  });
  if (result.exitCode !== 0) return 'missing';
  return result.stdout.trim() === 'true' ? 'running' : 'stopped';
}

/**
 * 幂等地保证 PostgreSQL 容器在跑（SPEC §11：内核启动时自动拉起 Docker 容器托管）。
 *
 * 四种情形收敛到同一结果：容器不存在→建，已停→启，已在跑→不动，Docker 没起→
 * 结构化前置依赖错误。重复调用安全，这正是 `daemon start` 幂等的基础。
 */
export async function ensurePostgres(
  options: EnsurePostgresOptions,
): Promise<EnsurePostgresResult> {
  const { postgres: pg, pgdataDir } = options;
  const log = options.log ?? (() => undefined);
  const platform = options.platform ?? process.platform;

  await assertDockerAvailable();

  const storage = resolvePgStorage(pg.storage, platform, {
    pgdata: pgdataDir,
    volumeName: pg.volumeName,
  });
  log(storage.reason);

  if (storage.mode === 'bind') {
    fs.mkdirSync(storage.source, { recursive: true });
  } else {
    // volume create 本身幂等：卷已存在时直接返回同名
    await runDocker(['volume', 'create', storage.source], { timeoutMs: 30_000 });
  }

  const state = await inspectContainer(pg.containerName);

  if (state === 'running') {
    log(`PostgreSQL 容器 ${pg.containerName} 已在运行`);
    await waitForReady(pg);
    return { storage, created: false, containerName: pg.containerName };
  }

  if (state === 'stopped') {
    log(`PostgreSQL 容器 ${pg.containerName} 已存在但未运行，正在启动…`);
    await runDocker(['start', pg.containerName], { timeoutMs: 60_000 });
    await waitForReady(pg);
    return { storage, created: false, containerName: pg.containerName };
  }

  log(`首次启动：正在创建 PostgreSQL 容器 ${pg.containerName}（需要拉取镜像 ${pg.image}，请稍候）…`);
  await runDocker(buildRunArgs(pg, storage), { timeoutMs: RUN_TIMEOUT_MS });
  await waitForReady(pg);
  return { storage, created: true, containerName: pg.containerName };
}

/**
 * 等 PostgreSQL 真正可连接。
 *
 * 刻意走真实的 TCP + 认证路径（而不是 docker exec pg_isready）：端口映射、口令、
 * 数据库名任何一环错了都要在这里暴露，而不是等到内核第一次查询才炸。
 */
export async function waitForReady(pg: PostgresConfig, timeoutMs = READY_TIMEOUT_MS): Promise<void> {
  const { Client } = await import('pg');
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown;

  while (Date.now() < deadline) {
    const client = new Client({ connectionString: pg.connectionString, connectionTimeoutMillis: 5000 });
    try {
      await client.connect();
      await client.query('SELECT 1');
      await client.end();
      return;
    } catch (error) {
      lastError = error;
      await client.end().catch(() => undefined);
      await new Promise((r) => setTimeout(r, 1000));
    }
  }

  throw new CoagentError(
    'precondition_failed',
    `PostgreSQL 容器已启动但 ${Math.round(timeoutMs / 1000)} 秒内无法连接（${pg.displayUrl}）。` +
      `可用 \`docker logs ${pg.containerName}\` 查看容器日志。`,
    { details: { containerName: pg.containerName, url: pg.displayUrl }, cause: lastError },
  );
}

/** 停止容器（不删数据）。供 daemon stop --stop-db 与测试清理用。 */
export async function stopPostgres(containerName: string): Promise<void> {
  await runDocker(['stop', containerName], { allowFailure: true, timeoutMs: 60_000 });
}

/** 容器当前状态摘要，供 coagent status / daemon status 展示。 */
export async function postgresStatus(
  containerName: string,
): Promise<{ state: ContainerState; detail: string }> {
  const result = await runDocker(['inspect', '-f', '{{.State.Status}}', containerName], {
    allowFailure: true,
    timeoutMs: 20_000,
  });
  if (result.exitCode !== 0) return { state: 'missing', detail: '容器不存在' };
  const status = result.stdout.trim();
  return { state: status === 'running' ? 'running' : 'stopped', detail: status };
}
