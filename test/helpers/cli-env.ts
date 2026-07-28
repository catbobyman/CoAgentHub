import os from 'node:os';
import path from 'node:path';

/**
 * 构造跑 CLI 子进程用的环境变量，并**强制隔离**。
 *
 * 存在的理由是一条硬性安全要求：测试绝不能碰用户机器上的真实数据与真实容器。
 * 开发机上通常还跑着别的项目的容器，而 CoAgenthub 的默认容器名是固定的
 * `coagenthub-postgres`、默认数据根是 `~/.coagenthub` —— 只要哪个测试忘了覆写，
 * 它就会去动用户的真实环境，而且不会有任何报错。
 *
 * 所以这里把隔离做成**通不过就抛错**，而不是靠每个测试作者自觉：
 *   - 数据根必须是系统临时目录下的路径；
 *   - 走 Docker 托管路径（没给外部 PG 连接串）时，容器名必须显式给出，
 *     且必须带 coagenthub-test- 前缀，便于事后辨认与精确清理。
 *
 * 后续 19 张票新增涉及守护进程的测试时请一律经此构造环境变量。
 */
export interface CliEnvOptions {
  /** 数据根（COAGENTHUB_HOME），必须是临时目录 */
  dataRoot: string;
  /** 外部 PostgreSQL 连接串。给了就不会碰 Docker；不给则视为走容器托管路径 */
  pgUrl?: string | undefined;
  /** 容器名，走 Docker 路径时必填，且必须是 coagenthub-test-* */
  containerName?: string | undefined;
  /** 卷名，同样要求 coagenthub-test-* 前缀 */
  volumeName?: string | undefined;
  extraEnv?: Record<string, string | undefined>;
}

const TEST_RESOURCE_PREFIX = 'coagenthub-test-';

export function cliEnv(options: CliEnvOptions): Record<string, string | undefined> {
  const { dataRoot, pgUrl, containerName, volumeName, extraEnv = {} } = options;

  if (!dataRoot || dataRoot.trim() === '') {
    throw new Error('测试必须显式提供数据根（COAGENTHUB_HOME），否则会写进用户真实的 ~/.coagenthub');
  }
  const resolved = path.resolve(dataRoot);
  if (!resolved.toLowerCase().startsWith(path.resolve(os.tmpdir()).toLowerCase())) {
    throw new Error(`测试数据根必须位于系统临时目录下，实得 ${resolved}`);
  }

  // 判断本次是否会真的去建/连容器：给了外部 PG 连接串就不会
  const usesDocker = pgUrl === undefined || pgUrl.trim() === '';
  const overridesDocker = extraEnv.DOCKER_HOST !== undefined && extraEnv.DOCKER_HOST !== '';

  if (usesDocker && !overridesDocker) {
    if (!containerName) {
      throw new Error(
        '走 Docker 托管路径的测试必须显式指定容器名，否则会操作默认的 coagenthub-postgres —— 那是用户的真实容器',
      );
    }
    if (!containerName.startsWith(TEST_RESOURCE_PREFIX)) {
      throw new Error(`测试容器名必须以 ${TEST_RESOURCE_PREFIX} 开头，实得 ${containerName}`);
    }
    if (volumeName !== undefined && !volumeName.startsWith(TEST_RESOURCE_PREFIX)) {
      throw new Error(`测试卷名必须以 ${TEST_RESOURCE_PREFIX} 开头，实得 ${volumeName}`);
    }
  }

  return {
    ...process.env,
    COAGENTHUB_HOME: resolved,
    COAGENTHUB_PORT: '0',
    NO_COLOR: '1',
    // 空串即"未提供"（见 kernel/daemon.ts 的 normalizeExternalPgUrl）
    COAGENTHUB_PG_URL: pgUrl ?? '',
    ...(containerName !== undefined ? { COAGENTHUB_PG_CONTAINER: containerName } : {}),
    ...(volumeName !== undefined ? { COAGENTHUB_PG_VOLUME: volumeName } : {}),
    ...extraEnv,
  };
}
