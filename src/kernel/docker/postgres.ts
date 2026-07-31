import fs from 'node:fs';
import { runDocker, assertDockerAvailable, type DockerRunner } from './docker-cli.js';
import {
  isContainerNameConflict,
  isPortBindFailure,
  portUnavailableSummary,
  probeHostPort,
  resolveHostPort,
  WINDOWS_PORT_TROUBLESHOOTING,
  type HostPortProbe,
  type SystemPortInfo,
} from './host-port.js';
import {
  resolvePgStorage,
  pgStorageFallbackNotice,
  withPgHostPort,
  type PostgresConfig,
  type ResolvedPgStorage,
} from '../../shared/config.js';
import { CoagentError } from '../../shared/errors.js';
import { configFilePath } from '../../shared/paths.js';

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
  /** ~/.coagenthub/config.json，仅用于"该改哪个文件的哪个字段"这类提示文案 */
  configFile?: string;
  /**
   * 端口避让后把新端口持久化。
   *
   * **不给就只告知不落盘**——端口来自 `COAGENTHUB_PG_PORT` 时正是这种情形：
   * 写回 config.json 也会被环境变量盖掉，落盘只会制造"配置写着 A、实际用 B"的假象。
   */
  persistHostPort?: (port: number) => void | Promise<void>;
  /**
   * 没给 {@link persistHostPort} 时的原因，会原样转述给用户。
   *
   * 由调用方给而不是本模块猜：本模块无从知道端口是被环境变量钉死的、还是调用方
   * 压根没打算落盘。猜一个说出来就是在对用户撒谎，而这张票整篇都在反对这件事。
   */
  persistSkipNotice?: string;
  /** 端口探测，测试注入 */
  probePort?: HostPortProbe;
  /** 本机端口保留信息；不给则现读（Windows 上会调 netsh） */
  system?: SystemPortInfo;
  /**
   * 等容器可服务。默认就是 {@link waitForReady}。
   *
   * 独立成一个注入点的理由与 `run` 相同：它走真实 TCP + 认证，脱离真 Docker
   * 就无法满足，而"复用/重建/清理"这几条判断逻辑本身不需要真数据库才能验。
   */
  awaitReady?: (pg: PostgresConfig, run: DockerRunner) => Promise<void>;
}

export interface HostPortChange {
  from: number;
  to: number;
  notice: string;
  /** 是否已写回配置文件；false = 仅本次生效 */
  persisted: boolean;
}

export interface EnsurePostgresResult {
  storage: ResolvedPgStorage;
  /** 本次是否新建了容器（用于日志与首次初始化提示） */
  created: boolean;
  containerName: string;
  /**
   * **实际生效**的 PG 配置。端口避让后它与传入的那份不同，
   * 调用方必须拿这一份去建连接池——用传入的那份会连到一个没人监听的端口。
   */
  postgres: PostgresConfig;
  /** 端口有变动时的说明；null = 没变 */
  hostPortChange: HostPortChange | null;
  /** 本次重建了既有容器时的原因；null = 没重建。是原因文本而不是布尔——只说"重建了"没法转述给用户 */
  recreateReason: string | null;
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

export interface ContainerInspection {
  state: ContainerState;
  /** 容器 5432 映射到的宿主端口；没有映射或读不出来则 null */
  hostPort: number | null;
  /** 宿主端口绑在哪个地址上；读不出来则 null */
  hostIp: string | null;
  /** 数据目录的挂载来源，重建时要原样保留（否则数据会被换到另一个地方） */
  storage: ResolvedPgStorage | null;
}

const MISSING_CONTAINER: ContainerInspection = {
  state: 'missing',
  hostPort: null,
  hostIp: null,
  storage: null,
};

/**
 * 从 `docker inspect` 的原始 JSON 里取出我们关心的三件事。
 *
 * 纯函数：容器复用的正确性全靠"读得准"，而读得准这件事不该非要起一个真容器才能验。
 */
export function parseContainerInspection(raw: unknown): ContainerInspection {
  const container = (raw ?? {}) as Record<string, any>;
  const state: ContainerState = container.State?.Running === true ? 'running' : 'stopped';

  const bindings = container.HostConfig?.PortBindings?.['5432/tcp'];
  const first = Array.isArray(bindings) ? bindings[0] : undefined;
  const rawPort = first?.HostPort;
  const hostPort = rawPort === undefined || rawPort === '' ? null : Number(rawPort);

  const mounts = Array.isArray(container.Mounts) ? container.Mounts : [];
  const dataMount = mounts.find((m: any) => m?.Destination === CONTAINER_DATA_DIR);

  let storage: ResolvedPgStorage | null = null;
  if (dataMount?.Type === 'volume' && typeof dataMount.Name === 'string') {
    // 具名卷要取 Name 而不是 Source：Source 是 Docker 内部的宿主路径，
    // 拿它去 `-v` 会变成一个 bind 挂载，指向一个用户根本进不去的目录。
    storage = {
      mode: 'volume',
      source: dataMount.Name,
      reason: `沿用容器原有的 Docker 具名卷 ${dataMount.Name}`,
    };
  } else if (dataMount?.Type === 'bind' && typeof dataMount.Source === 'string') {
    storage = {
      mode: 'bind',
      source: dataMount.Source,
      reason: `沿用容器原有的宿主目录 ${dataMount.Source}`,
    };
  }

  return {
    state,
    hostPort: hostPort !== null && Number.isInteger(hostPort) ? hostPort : null,
    hostIp: typeof first?.HostIp === 'string' && first.HostIp !== '' ? first.HostIp : null,
    storage,
  };
}

/** 取容器的完整状态。容器不存在时返回 {@link MISSING_CONTAINER}。 */
async function inspectContainerDetails(
  name: string,
  run: DockerRunner,
): Promise<ContainerInspection> {
  const result = await run(['inspect', '--format', '{{json .}}', name], {
    allowFailure: true,
    timeoutMs: 30_000,
  });
  if (result.exitCode !== 0) return MISSING_CONTAINER;
  try {
    return parseContainerInspection(JSON.parse(result.stdout.trim()));
  } catch {
    // 解析不了就当"存在但读不出细节"，由 decideContainerReuse 决定怎么办
    return { state: 'stopped', hostPort: null, hostIp: null, storage: null };
  }
}

export type ReuseDecision =
  | { action: 'reuse'; warning: string | null }
  /** cause 区分两类不一致：端口对不上还有救（也许该反过来采纳容器的端口），绑错地址没得商量 */
  | { action: 'recreate'; cause: 'port-mismatch' | 'bind-address'; reason: string };

/**
 * 既有容器还能不能直接用（22 号票缺陷 2）。
 *
 * 修的是这样一个失败：用户按报错把 `hostPort` 从 55432 改成 45432 后重试，
 * 报错里**仍然是 55432**——因为复用分支从不比对容器的端口绑定与当前配置。
 * "我照做了但它无视我"是最消耗信任的一类失败，而当时唯一的出路是用户自己
 * 懂得去 `docker rm`，产品没有任何地方会告诉他这一点。
 *
 * 纯函数，只回答"能不能用、不能用是为什么"，删不删由调用方执行。
 */
export function decideContainerReuse(
  pg: PostgresConfig,
  found: ContainerInspection,
): ReuseDecision {
  if (found.hostPort === null) {
    // 读不出来就不敢断言"不一致"——误判的代价是删掉一个本来好好的容器。
    // 但也不能装作校验过了：跳过校验必须留一句话。
    return {
      action: 'reuse',
      warning:
        `读不出容器 ${pg.containerName} 的 5432 端口映射，本次跳过端口一致性校验。` +
        `若连不上数据库，可用 \`docker inspect ${pg.containerName}\` 自查端口绑定。`,
    };
  }

  if (found.hostPort !== pg.hostPort) {
    return {
      action: 'recreate',
      cause: 'port-mismatch',
      reason:
        `既有容器 ${pg.containerName} 把数据库映射在宿主端口 ${found.hostPort} 上，` +
        `而当前配置要求的是 ${pg.hostPort}`,
    };
  }

  if (found.hostIp !== null && found.hostIp !== '127.0.0.1') {
    return {
      action: 'recreate',
      cause: 'bind-address',
      reason:
        `既有容器 ${pg.containerName} 把数据库端口绑在 ${found.hostIp} 上（对局域网可见），` +
        '而本平台是单机单用户的，数据库只应绑回环地址 127.0.0.1',
    };
  }

  return { action: 'reuse', warning: null };
}

async function containerLogs(name: string, run: DockerRunner, tail = 50): Promise<string> {
  const result = await run(['logs', '--tail', String(tail), name], {
    allowFailure: true,
    timeoutMs: 30_000,
  }).catch(() => null);
  return result === null ? '' : `${result.stdout}\n${result.stderr}`;
}

/**
 * 容器启动后没能进入可服务状态。带上容器日志，供上层判断原因与转述给用户。
 *
 * 导出是因为它是本模块的**契约的一部分**：bind 挂载踩到 initdb 0700 限制时要不要
 * 回退到具名卷，判据正是"这个错误是不是它、日志里写了什么"。不导出的话，
 * 那条回退分支就只能靠起一个真容器才验得了。
 */
export class ContainerStartupError extends CoagentError {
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
 * 情形收敛到同一结果：容器不存在→建，已停→启，已在跑→不动，端口对不上→重建，
 * 端口用不了→避让后再建，Docker 没起→结构化前置依赖错误。重复调用安全，
 * 这正是 `daemon start` 幂等的基础。
 *
 * ## 顺序是有意义的（22 号票）
 *
 * 1. **先看既有容器**：容器已存在且一切吻合时完全不碰存储与镜像——既快，
 *    也不会在用户机器上留下用不上的卷。
 * 2. **复用之前一定要校验端口映射**：不校验的话，用户按报错改了 `hostPort` 也没用，
 *    报错里还是旧端口（缺陷 2）。
 * 3. **确定要（重）建、并且旧容器已经删掉之后，才做端口避让**：顺序反了会出灾难——
 *    一个正在跑的容器自己就占着那个端口，先探测必然探到"占用"，于是每次启动都
 *    换一个端口，连接串、日志、用户敲惯的 psql 命令一次一个样。
 * 4. **建失败即清理**：清理是无条件保证，不是"调用方按分支决定"（缺陷 3）。
 */
export async function ensurePostgres(
  options: EnsurePostgresOptions,
): Promise<EnsurePostgresResult> {
  const { pgdataDir } = options;
  const log = options.log ?? (() => undefined);
  const run = options.run ?? runDocker;
  const probePort = options.probePort ?? probeHostPort;
  const awaitReady =
    options.awaitReady ??
    ((pg: PostgresConfig, runner: DockerRunner) =>
      waitForReady(pg, { containerName: pg.containerName, run: runner }));

  await assertDockerAvailable(run);

  let pg = options.postgres;
  const configured = resolvePgStorage(pg.storage, {
    pgdata: pgdataDir,
    volumeName: pg.volumeName,
  });

  const found = await inspectContainerDetails(pg.containerName, run);
  let storage = configured;
  let recreateReason: string | null = null;
  let hostPortChange: HostPortChange | null = null;

  /** 换到某个端口，并把"为什么换、写没写回"一次说清。 */
  const moveTo = async (port: number, why: string): Promise<void> => {
    const persist = options.persistHostPort;
    const tail =
      persist === undefined
        ? `本次仅临时生效：调用方没有提供写回配置的途径${options.persistSkipNotice === undefined ? '' : `（${options.persistSkipNotice}）`}，下次启动会重新探测。`
        : `新端口已写回${options.configFile === undefined ? '配置文件' : ` ${options.configFile}`} 的 postgres.hostPort，下次启动会直接复用它。`;
    // notice 存**完整**那句（含写没写回），调用方要原样转述给用户，
    // 拿半句去拼第二遍只会拼出两个版本
    const notice = `${why}${tail}`;
    log(notice);
    if (persist !== undefined) await persist(port);
    hostPortChange = { from: pg.hostPort, to: port, notice, persisted: persist !== undefined };
    pg = withPgHostPort(pg, port);
  };

  if (found.state !== 'missing') {
    let decision = decideContainerReuse(pg, found);

    // 配置端口现在用不了、而容器上那个端口好好的：容器上的端口本来就是上一次避让的
    // 结果，删掉重建只会把它换个地方再换回来。最典型的触发者是 COAGENTHUB_PG_PORT
    // 钉死了一个不可用端口——钉死时避让结果不写回配置，不这么处理就会**每次启动都
    // 重建一次容器**，而"启动一次一个样"正是这张票要根除的症状，只是换了个形态。
    if (decision.action === 'recreate' && decision.cause === 'port-mismatch' && found.hostPort !== null) {
      const wanted = await probePort(pg.hostPort);
      const existingUsable =
        found.state === 'running' || (await probePort(found.hostPort)).available;
      if (!wanted.available && existingUsable) {
        await moveTo(
          found.hostPort,
          `配置要求的宿主端口 ${pg.hostPort} 现在${portUnavailableSummary(wanted.reason ?? 'unknown')}，` +
            `而既有容器 ${pg.containerName} 上的 ${found.hostPort} 可用——那正是上一次自动避让的结果，` +
            '本次沿用它，不重建容器。',
        );
        decision = { action: 'reuse', warning: null };
      }
    }

    if (decision.action === 'reuse') {
      if (decision.warning !== null) log(decision.warning);

      if (found.state === 'running') {
        log(`PostgreSQL 容器 ${pg.containerName} 已在运行`);
        await awaitReady(pg, run);
        return ensureResult({ postgres: pg, storage, created: false, hostPortChange });
      }

      // 停着的容器：映射与配置一致，但它停着的这段时间里端口可能被别人拿走了。
      // 不先探一下就 `docker start`，撞墙时给出的是 Docker 的原始英文错误。
      const probe = await probePort(pg.hostPort);
      if (probe.available) {
        log(`PostgreSQL 容器 ${pg.containerName} 已存在但未运行，正在启动…`);
        await run(['start', pg.containerName], { timeoutMs: 60_000 });
        await awaitReady(pg, run);
        return ensureResult({ postgres: pg, storage, created: false, hostPortChange });
      }
      recreateReason =
        `既有容器 ${pg.containerName} 映射的宿主端口 ${pg.hostPort} 现在已不可用` +
        `（${portUnavailableSummary(probe.reason ?? 'unknown')}），无法原样启动`;
    } else {
      recreateReason = decision.reason;
    }

    // 重建要沿用容器**原来**的存储。按配置重挂的话，一个当初回退到具名卷的容器
    // 会被换成空的 bind 目录：initdb 重跑、库是空的、老数据静默留在卷里没人知道。
    storage = found.storage ?? configured;

    // **先删再探端口**，顺序不能反：一个正在跑的容器自己就占着那个端口，
    // 不先删就去探测必然探到"占用"，于是每次重建都白白换一个端口——
    // 而端口每次启动都变，正是这张票要根除的症状。
    log(
      `${recreateReason}，将删除该容器并按当前配置重建。` +
        `数据不会丢：数据目录（${storage.source}）不动，重建后原样挂回去。`,
    );
    const removed = await run(['rm', '-f', pg.containerName], {
      allowFailure: true,
      timeoutMs: 60_000,
    });
    // 删失败必须当场停下。放它过去的话，接下来的 `docker run` 会撞上容器名冲突，
    // 而名字冲突恰好是 createContainer **唯一不做清理**的分支——用户拿到的会是一句
    // 原始英文，外加一个仍然挡路的旧容器。
    if (removed.exitCode !== 0) {
      throw new CoagentError(
        'precondition_failed',
        `需要重建 PostgreSQL 容器 ${pg.containerName}（原因：${recreateReason}），但删除它失败了：` +
          `${firstLine(removed.stderr) || `docker rm 退出码 ${removed.exitCode}`}。\n` +
          `请手工执行 \`docker rm -f ${pg.containerName}\` 后重试。` +
          `数据在 ${storage.source}，不会随容器一起消失。`,
        {
          details: {
            containerName: pg.containerName,
            exitCode: removed.exitCode,
            stderr: removed.stderr,
          },
        },
      );
    }
    // 刚删掉的容器可能还占着端口一瞬间。只有它**在跑**时才需要等——停着的容器本来
    // 就没占端口，等下去只会白白拖慢启动。
    if (found.state === 'running' && found.hostPort === pg.hostPort) {
      await waitForPortRelease(pg.hostPort, probePort);
    }
  }

  // 端口避让（缺陷 1）。此刻已确定要（重）建，且旧容器已经删掉，探测不会撞上自己。
  const resolution = await resolveHostPort(pg.hostPort, {
    probe: probePort,
    ...(options.system !== undefined ? { system: options.system } : {}),
    ...(options.configFile !== undefined ? { configFile: options.configFile } : {}),
  });
  if (resolution.changed) await moveTo(resolution.port, resolution.notice);

  log(storage.reason);
  await ensureImage(pg.image, { run, log });

  log(
    found.state === 'missing'
      ? `首次启动：正在创建 PostgreSQL 容器 ${pg.containerName} 并初始化数据库…`
      : `正在重建 PostgreSQL 容器 ${pg.containerName}…`,
  );
  try {
    await createContainer(pg, storage, run, awaitReady, options.configFile);
  } catch (error) {
    // bind 挂载踩到 initdb 的 0700 权限限制（部分 Docker Desktop 后端）：
    // 回退到具名卷并把原因讲清楚，而不是把用户扔在一个反复重启的容器前面。
    // 失败的那个容器已由 createContainer 自己清理掉了，这里直接重建即可。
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
      await createContainer(pg, fallback, run, awaitReady, options.configFile);
      return ensureResult({
        postgres: pg,
        storage: fallback,
        created: true,
        hostPortChange,
        recreateReason,
      });
    }
    throw error;
  }

  return ensureResult({ postgres: pg, storage, created: true, hostPortChange, recreateReason });
}

/**
 * 等一个刚被删掉的容器把端口真正放开。
 *
 * Docker 删容器时会同步拆掉端口代理，正常情况下这里第一次探测就通过。
 * 留这个短窗口只为一件事：宁可多等 200 毫秒，也不要因为一瞬间的残留就
 * 判定"端口被占"、进而白换一个端口——端口一次一个样正是这张票要根除的症状。
 * 等不到就照常往下走，由避让逻辑接管，不会卡住启动。
 */
async function waitForPortRelease(
  port: number,
  probe: HostPortProbe,
  timeoutMs = 3000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if ((await probe(port)).available) return;
    if (Date.now() >= deadline) return;
    await new Promise((r) => setTimeout(r, 200));
  }
}

/** 拼返回值。容器名恒等于配置里的那个，不必让每个 return 各写一遍。 */
function ensureResult(parts: {
  postgres: PostgresConfig;
  storage: ResolvedPgStorage;
  created: boolean;
  hostPortChange: HostPortChange | null;
  recreateReason?: string | null;
}): EnsurePostgresResult {
  return {
    storage: parts.storage,
    created: parts.created,
    containerName: parts.postgres.containerName,
    postgres: parts.postgres,
    hostPortChange: parts.hostPortChange,
    recreateReason: parts.recreateReason ?? null,
  };
}

/** 取多行输出的第一行非空内容，用于把 docker 的原始报错压成一句。 */
function firstLine(text: string): string {
  return text.split(/\r?\n/).find((line) => line.trim().length > 0)?.trim() ?? '';
}

/**
 * 准备挂载源、建容器、等就绪。
 *
 * **失败即清理，这是无条件保证**（22 号票缺陷 3）。此前这里的约定是"失败时把容器
 * 留在原地，由调用方决定清理与回退"，而调用方只在 initdb 权限那一个分支做了 `rm -f`，
 * 其余失败一律直接抛出——留下的孤儿容器正是缺陷 2 的成因：下次启动看见同名容器就
 * 走复用分支，用户改了配置也再也生效不了。
 *
 * 这条纪律项目里已经做对过一次：`delegate_task` 的原子化（建任务 → 建目录 → 开线程
 * → 投递，任一步失败全回滚），就是为根除"创建≠通知"的悬死坑。同一条搬过来。
 *
 * 唯一不清理的例外是"容器名已被占用"——那个同名容器不是我们刚建的，删它等于删别人的。
 */
async function createContainer(
  pg: PostgresConfig,
  storage: ResolvedPgStorage,
  run: DockerRunner,
  awaitReady: (pg: PostgresConfig, run: DockerRunner) => Promise<void>,
  configFile: string | undefined,
): Promise<void> {
  if (storage.mode === 'bind') {
    fs.mkdirSync(storage.source, { recursive: true });
  } else {
    // volume create 本身幂等：卷已存在时直接返回同名
    await run(['volume', 'create', storage.source], { timeoutMs: 30_000 });
  }

  let launched = false;
  try {
    await run(buildRunArgs(pg, storage), { timeoutMs: RUN_TIMEOUT_MS });
    launched = true;
    await awaitReady(pg, run);
  } catch (error) {
    if (launched || !isContainerNameConflict(dockerErrorText(error))) {
      await run(['rm', '-f', pg.containerName], { allowFailure: true, timeoutMs: 60_000 });
    }
    throw translateCreateFailure(pg, error, configFile);
  }
}

/** 取出一个 docker 失败里可供归类的全部文本（message + 原始 stderr）。 */
function dockerErrorText(error: unknown): string {
  if (!(error instanceof CoagentError)) return String(error);
  return `${error.message}\n${String(error.details?.stderr ?? '')}`;
}

/**
 * 把创建失败翻译成能照做的中文。
 *
 * 目前只认"端口绑不上"这一类——它是 Windows 上最高频的首次启动失败，且 Docker 给的是
 * 一句纯英文的 `bind: An attempt was made to access a socket in a way forbidden by its
 * access permissions`，用户看了完全不知道该动哪里。其余错误原样透传，
 * 不认识就别装作认识。
 */
function translateCreateFailure(
  pg: PostgresConfig,
  error: unknown,
  configFile: string | undefined,
): unknown {
  // 容器起来了之后才失败的（initdb 崩溃等）不是端口问题，且上层要靠它的类型
  // 判断要不要回退到具名卷，不能在这里被换掉。
  if (error instanceof ContainerStartupError) return error;

  const text = dockerErrorText(error);
  if (!isPortBindFailure(text)) return error;

  return new CoagentError(
    'precondition_failed',
    `Docker 无法把 PostgreSQL 绑到宿主端口 ${pg.hostPort} 上。\n` +
      `内核启动前已探测过这个端口，说明它是在探测之后、容器创建之前被占走或被系统保留的。\n` +
      `处理办法：\n` +
      `  1. 直接重试一次 \`coagent daemon start\`——内核会重新探测并自动避让；\n` +
      `  2. 想固定用某个端口，就把它写进 ${configFile ?? configFilePath()} 的 \`postgres.hostPort\`；\n` +
      `  3. Windows 上：${WINDOWS_PORT_TROUBLESHOOTING}`,
    {
      details: { containerName: pg.containerName, hostPort: pg.hostPort, reason: 'pg_port_bind_failed' },
      cause: error,
    },
  );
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
      `容器的口令在首次初始化时就固定在数据卷里了，而 ${configFilePath()} 里的口令与之不符` +
      `（常见于配置文件被删除或重新生成过）。二选一：\n` +
      `  1. 想保留库里已有数据：把容器初始化时用的口令填回该文件的 postgres.password；\n` +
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

export interface StopPostgresOptions {
  /** 调用方剩余的总预算；默认沿用 Docker 边界的 60 秒。 */
  timeoutMs?: number;
  /** Docker 是外部系统边界；测试用可控 runner，生产默认 runDocker。 */
  run?: DockerRunner;
}

/** 停止容器（不删数据）。供 daemon stop --stop-db 与测试清理用。 */
export async function stopPostgres(
  containerName: string,
  options: StopPostgresOptions = {},
): Promise<void> {
  const timeoutMs = options.timeoutMs ?? 60_000;
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new CoagentError('timeout', `停止 PostgreSQL 容器 ${containerName} 时总预算已耗尽`, {
      details: { containerName, timeoutMs },
    });
  }
  const run = options.run ?? runDocker;

  // runner 自己也拿到同一时限，用于结束真实 docker 子进程；外层计时器负责把不同
  // runner 的超时形态统一收敛成脚本协议的 timeout / exit 6。
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(
        new CoagentError(
          'timeout',
          `停止 PostgreSQL 容器 ${containerName} 超时（${timeoutMs} 毫秒）`,
          { details: { containerName, timeoutMs } },
        ),
      );
    }, timeoutMs);

    void run(['stop', containerName], { allowFailure: true, timeoutMs }).then(
      () => {
        clearTimeout(timer);
        resolve();
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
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
