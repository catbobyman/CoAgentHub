import fs from 'node:fs';
import { runDocker, assertDockerAvailable, type DockerRunner } from './docker-cli.js';
import {
  resolvePgStorage,
  pgStorageFallbackNotice,
  type PostgresConfig,
  type ResolvedPgStorage,
} from '../../shared/config.js';
import { CoagentError } from '../../shared/errors.js';

/** PostgreSQL 官方镜像固定的数据目录。 */
const CONTAINER_DATA_DIR = '/var/lib/postgresql/data';

/** 拉镜像可能非常久（见 ensureImage 注释），单独给足时间。 */
const PULL_TIMEOUT_MS = 20 * 60 * 1000;
/** 首次启动要 initdb，给足时间。 */
const RUN_TIMEOUT_MS = 5 * 60 * 1000;
/** 容器起来后等它接受连接的上限。 */
const READY_TIMEOUT_MS = 90 * 1000;
/** 拉镜像期间的报活间隔。 */
const PULL_HEARTBEAT_MS = 15 * 1000;

export type { DockerRunner };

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

export interface EnsureImageOptions {
  run?: DockerRunner;
  log?: (message: string) => void;
  /** 报活间隔，测试用 */
  heartbeatMs?: number;
}

export interface EnsureImageResult {
  /** 本次是否真的拉了镜像（本地已有则为 false） */
  pulled: boolean;
}

/**
 * 保证 PostgreSQL 镜像在本地。
 *
 * 为什么要显式拆出这一步，而不是让 `docker run` 隐式拉：
 * 拉取是整个首次启动里唯一可能耗时数分钟的环节——国内环境尤甚，Docker Desktop
 * 常配了多个已失效的镜像加速器，客户端会在死源上逐个超时（实测拉一个
 * postgres:17-alpine 花了近 200 秒）。隐式拉的话，用户看到的是 `coagent daemon start`
 * 长时间毫无输出，与卡死无法区分。显式拆开后我们能：开拉前先说一声、拉的过程中
 * 周期性报活、失败时给出针对性建议。
 */
export async function ensureImage(
  image: string,
  options: EnsureImageOptions = {},
): Promise<EnsureImageResult> {
  const run = options.run ?? runDocker;
  const log = options.log ?? (() => undefined);

  const inspected = await run(['image', 'inspect', image], {
    allowFailure: true,
    timeoutMs: 30_000,
  });
  if (inspected.exitCode === 0) return { pulled: false };

  log(
    `本地没有镜像 ${image}，正在拉取（首次启动的一次性等待，视网络情况可能需要数分钟）…`,
  );

  const startedAt = Date.now();
  const heartbeat = setInterval(() => {
    log(`仍在拉取镜像 ${image}（已等待 ${Math.round((Date.now() - startedAt) / 1000)} 秒）…`);
  }, options.heartbeatMs ?? PULL_HEARTBEAT_MS);

  try {
    await run(['pull', image], { timeoutMs: PULL_TIMEOUT_MS });
  } catch (error) {
    const reason = error instanceof CoagentError ? error.message : String(error);
    throw new CoagentError(
      'precondition_failed',
      `拉取 PostgreSQL 镜像 ${image} 失败。常见原因与处理：\n` +
        `  1. Docker Desktop 配置了失效的镜像加速器（Settings → Docker Engine 的 registry-mirrors）——` +
        `失效的镜像源会让拉取长时间卡住后失败，删掉失效项或清空该配置通常即可解决；\n` +
        `  2. 网络不通或代理未对 Docker 生效；\n` +
        `  3. 可先手动执行 \`docker pull ${image}\` 观察具体卡在哪一步。\n` +
        `原始错误：${reason}`,
      { details: { image, reason }, cause: error },
    );
  } finally {
    clearInterval(heartbeat);
  }

  log(`镜像 ${image} 拉取完成（耗时 ${Math.round((Date.now() - startedAt) / 1000)} 秒）`);
  return { pulled: true };
}

/**
 * 容器日志是否是 initdb 的数据目录权限问题。
 *
 * 用途：bind 挂载在部分 Windows/Docker 后端组合下（历史上的 Hyper-V + CIFS）
 * 无法满足 initdb 要求的 0700 权限。识别出这个特征后自动回退到具名卷，
 * 而不是让用户对着一个反复重启的容器发愣。
 */
export function isInitdbPermissionFailure(containerLogs: string): boolean {
  const lower = containerLogs.toLowerCase();
  return (
    lower.includes('has group or world access') ||
    (lower.includes('initdb') && lower.includes('could not change permissions')) ||
    (lower.includes('permissions') && lower.includes('0700'))
  );
}

export interface EnsurePostgresOptions {
  postgres: PostgresConfig;
  /** ~/.coagenthub/pgdata，bind 模式的挂载源 */
  pgdataDir: string;
  log?: (message: string) => void;
  run?: DockerRunner;
}

export interface EnsurePostgresResult {
  storage: ResolvedPgStorage;
  /** 本次是否新建了容器（用于日志与首次初始化提示） */
  created: boolean;
  containerName: string;
}

type ContainerState = 'missing' | 'running' | 'stopped';

async function inspectContainer(name: string, run: DockerRunner): Promise<ContainerState> {
  const result = await run(['inspect', '-f', '{{.State.Running}}', name], {
    allowFailure: true,
    timeoutMs: 30_000,
  });
  if (result.exitCode !== 0) return 'missing';
  return result.stdout.trim() === 'true' ? 'running' : 'stopped';
}

async function containerLogs(name: string, run: DockerRunner, tail = 50): Promise<string> {
  const result = await run(['logs', '--tail', String(tail), name], {
    allowFailure: true,
    timeoutMs: 30_000,
  }).catch(() => null);
  return result === null ? '' : `${result.stdout}\n${result.stderr}`;
}

/** 容器启动后没能进入可服务状态。带上容器日志，供上层判断原因与转述给用户。 */
class ContainerStartupError extends CoagentError {
  constructor(
    readonly containerName: string,
    readonly containerLogText: string,
    message: string,
  ) {
    super('precondition_failed', message, {
      details: { containerName, containerLogs: containerLogText.slice(-2000) },
    });
  }
}

/**
 * 幂等地保证 PostgreSQL 容器在跑（SPEC §11：内核启动时自动拉起 Docker 容器托管）。
 *
 * 四种情形收敛到同一结果：容器不存在→建，已停→启，已在跑→不动，Docker 没起→
 * 结构化前置依赖错误。重复调用安全，这正是 `daemon start` 幂等的基础。
 *
 * 注意顺序：先看容器在不在，再决定要不要准备存储与拉镜像。容器已存在时完全不碰
 * 这两样——既快，也不会在用户机器上留下用不上的卷。
 */
export async function ensurePostgres(
  options: EnsurePostgresOptions,
): Promise<EnsurePostgresResult> {
  const { postgres: pg, pgdataDir } = options;
  const log = options.log ?? (() => undefined);
  const run = options.run ?? runDocker;

  await assertDockerAvailable(run);

  const storage = resolvePgStorage(pg.storage, {
    pgdata: pgdataDir,
    volumeName: pg.volumeName,
  });

  const state = await inspectContainer(pg.containerName, run);

  if (state === 'running') {
    log(`PostgreSQL 容器 ${pg.containerName} 已在运行`);
    await waitForReady(pg, { containerName: pg.containerName, run });
    return { storage, created: false, containerName: pg.containerName };
  }

  if (state === 'stopped') {
    log(`PostgreSQL 容器 ${pg.containerName} 已存在但未运行，正在启动…`);
    await run(['start', pg.containerName], { timeoutMs: 60_000 });
    await waitForReady(pg, { containerName: pg.containerName, run });
    return { storage, created: false, containerName: pg.containerName };
  }

  log(storage.reason);
  await ensureImage(pg.image, { run, log });

  log(`首次启动：正在创建 PostgreSQL 容器 ${pg.containerName} 并初始化数据库…`);
  try {
    await createContainer(pg, storage, run);
  } catch (error) {
    // bind 挂载踩到 initdb 的 0700 权限限制（部分 Docker Desktop 后端）：
    // 回退到具名卷并把原因讲清楚，而不是把用户扔在一个反复重启的容器前面。
    if (
      storage.mode === 'bind' &&
      error instanceof ContainerStartupError &&
      isInitdbPermissionFailure(error.containerLogText)
    ) {
      const fallback: ResolvedPgStorage = {
        mode: 'volume',
        source: pg.volumeName,
        reason: pgStorageFallbackNotice(storage.source, pg.volumeName),
      };
      log(fallback.reason);
      await run(['rm', '-f', pg.containerName], { allowFailure: true, timeoutMs: 60_000 });
      await createContainer(pg, fallback, run);
      return { storage: fallback, created: true, containerName: pg.containerName };
    }
    throw error;
  }

  return { storage, created: true, containerName: pg.containerName };
}

/** 准备挂载源、建容器、等就绪。失败时把容器留在原地，由调用方决定清理与回退。 */
async function createContainer(
  pg: PostgresConfig,
  storage: ResolvedPgStorage,
  run: DockerRunner,
): Promise<void> {
  if (storage.mode === 'bind') {
    fs.mkdirSync(storage.source, { recursive: true });
  } else {
    // volume create 本身幂等：卷已存在时直接返回同名
    await run(['volume', 'create', storage.source], { timeoutMs: 30_000 });
  }
  await run(buildRunArgs(pg, storage), { timeoutMs: RUN_TIMEOUT_MS });
  await waitForReady(pg, { containerName: pg.containerName, run });
}

/** PostgreSQL 的 invalid_password SQLSTATE。 */
const PG_INVALID_PASSWORD = '28P01';

/**
 * 容器口令与配置口令对不上。
 *
 * 这是个会把人卡死的组合：口令在 initdb 时被烤进数据卷，之后永远只认那一个。
 * 只要 config.json 被删/被改（或换了数据目录而容器还在），就会稳定复现，
 * 且表象只是"连不上"。所以要专门认出它，并给出两条明确的出路。
 */
export function passwordMismatchError(pg: PostgresConfig): CoagentError {
  return new CoagentError(
    'precondition_failed',
    `PostgreSQL 容器 ${pg.containerName} 拒绝了当前口令。\n` +
      `容器的口令在首次初始化时就固定在数据卷里了，而 ~/.coagenthub/config.json 里的口令与之不符` +
      `（常见于配置文件被删除或重新生成过）。二选一：\n` +
      `  1. 想保留库里已有数据：把容器初始化时用的口令填回 config.json 的 postgres.password；\n` +
      `  2. 数据可以不要：\`docker rm -f ${pg.containerName}\` 删掉容器，并清空数据目录后重新启动，` +
      `内核会用当前配置重新初始化。`,
    { details: { reason: 'pg_password_mismatch', containerName: pg.containerName } },
  );
}

export interface WaitForReadyOptions {
  timeoutMs?: number;
  /** 给了容器名就顺带盯着容器状态：容器挂了就立刻失败，不干等到超时 */
  containerName?: string;
  run?: DockerRunner;
}

/**
 * 等 PostgreSQL 真正可连接。
 *
 * 刻意走真实的 TCP + 认证路径（而不是 docker exec pg_isready）：端口映射、口令、
 * 数据库名任何一环错了都要在这里暴露，而不是等到内核第一次查询才炸。
 *
 * 同时盯着容器状态：初始化失败的容器会直接退出，此时干等 90 秒再报"连不上"
 * 既慢又答非所问——真正的原因在容器日志里，要立刻取出来带给用户。
 */
export async function waitForReady(
  pg: PostgresConfig,
  options: WaitForReadyOptions = {},
): Promise<void> {
  const timeoutMs = options.timeoutMs ?? READY_TIMEOUT_MS;
  const run = options.run ?? runDocker;
  const { Client } = await import('pg');
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown;

  while (Date.now() < deadline) {
    if (options.containerName !== undefined) {
      const state = await inspectContainer(options.containerName, run);
      if (state !== 'running') {
        const logs = await containerLogs(options.containerName, run);
        const firstError =
          logs
            .split(/\r?\n/)
            .find((line) => /error|fatal|panic/i.test(line))
            ?.trim() ?? '（容器日志为空）';
        throw new ContainerStartupError(
          options.containerName,
          logs,
          `PostgreSQL 容器 ${options.containerName} 启动后异常退出，数据库未能初始化。` +
            `容器日志显示：${firstError}。` +
            `完整日志可用 \`docker logs ${options.containerName}\` 查看。`,
        );
      }
    }

    const client = new Client({ connectionString: pg.connectionString, connectionTimeoutMillis: 5000 });
    try {
      await client.connect();
      await client.query('SELECT 1');
      await client.end();
      return;
    } catch (error) {
      lastError = error;
      await client.end().catch(() => undefined);
      // 口令不对不会因为多等一会儿就变对：立刻失败并说清怎么修
      if ((error as { code?: string }).code === PG_INVALID_PASSWORD) {
        throw passwordMismatchError(pg);
      }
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
  run: DockerRunner = runDocker,
): Promise<{ state: ContainerState; detail: string }> {
  const result = await run(['inspect', '-f', '{{.State.Status}}', containerName], {
    allowFailure: true,
    timeoutMs: 20_000,
  });
  if (result.exitCode !== 0) return { state: 'missing', detail: '容器不存在' };
  const status = result.stdout.trim();
  return { state: status === 'running' ? 'running' : 'stopped', detail: status };
}
