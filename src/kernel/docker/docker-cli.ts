import { execFile } from 'node:child_process';
import { CoagentError } from '../../shared/errors.js';

/**
 * Docker CLI 薄封装。
 *
 * 全平台一律用 execFile + 参数数组调用（绝不拼 shell 字符串）：Windows 上路径带空格
 * （C:\Users\某某 某某\...）是常态，走 shell 会被撕成两半；而且免掉 Git Bash 的
 * POSIX 路径改写。所有需要 Docker 的模块都应经此文件，不要各自 spawn。
 */

export type DockerFailure =
  | { kind: 'spawn-error'; error: NodeJS.ErrnoException }
  | { kind: 'exit'; code: number; stdout: string; stderr: string };

export interface DockerResult {
  stdout: string;
  stderr: string;
}

const DOCKER_INSTALL_HINT =
  'CoAgenthub 用 Docker 托管 PostgreSQL，Docker Desktop 是前置依赖。' +
  '请安装并启动 Docker Desktop 后重试：https://www.docker.com/products/docker-desktop/';

/**
 * 把 docker 调用失败翻译成结构化的、给人看的中文错误。
 *
 * 纯函数，不做 I/O——这是"Docker 未运行时报清晰前置依赖错误而非堆栈"这条验收项的
 * 可测核心。原始 stderr 只进 details（会落日志），不进 message。
 */
export function classifyDockerFailure(failure: DockerFailure): CoagentError {
  if (failure.kind === 'spawn-error') {
    if (failure.error.code === 'ENOENT') {
      return new CoagentError(
        'precondition_failed',
        `未检测到 docker 命令。${DOCKER_INSTALL_HINT}`,
        { details: { reason: 'docker_cli_missing' }, cause: failure.error },
      );
    }
    return new CoagentError('precondition_failed', `调用 docker 命令失败：${failure.error.message}`, {
      details: { reason: 'docker_cli_unusable', errno: failure.error.code },
      cause: failure.error,
    });
  }

  const stderr = failure.stderr ?? '';
  const lower = stderr.toLowerCase();

  if (lower.includes('docker desktop is starting') || lower.includes('is starting up')) {
    return new CoagentError(
      'precondition_failed',
      'Docker Desktop 正在启动中，请等待其完全就绪后重试（通常需要 1-3 分钟）。',
      { details: { reason: 'docker_daemon_starting', stderr } },
    );
  }

  const unreachable =
    lower.includes('cannot connect to the docker daemon') ||
    lower.includes('error during connect') ||
    lower.includes('the system cannot find the file specified') ||
    lower.includes('docker_host') ||
    lower.includes('is the docker daemon running');

  if (unreachable) {
    return new CoagentError(
      'precondition_failed',
      `无法连接 Docker 守护进程——Docker Desktop 似乎没有运行。${DOCKER_INSTALL_HINT}`,
      { details: { reason: 'docker_daemon_unreachable', stderr } },
    );
  }

  const firstLine = stderr.split(/\r?\n/).find((line) => line.trim().length > 0) ?? '';
  return new CoagentError(
    'precondition_failed',
    `docker 命令执行失败（退出码 ${failure.code}）：${firstLine || '无错误输出'}`,
    { details: { reason: 'docker_command_failed', exitCode: failure.code, stderr } },
  );
}

export interface RunDockerOptions {
  /** 超时毫秒，默认 60s；拉镜像等慢操作自行放大 */
  timeoutMs?: number;
  /** true 时非零退出不抛错，由调用方检查 exit code */
  allowFailure?: boolean;
}

export interface RawDockerResult extends DockerResult {
  exitCode: number;
}

/** 执行一条 docker 命令。失败时抛结构化 CoagentError（除非 allowFailure）。 */
export function runDocker(
  args: string[],
  options: RunDockerOptions = {},
): Promise<RawDockerResult> {
  const timeout = options.timeoutMs ?? 60_000;
  return new Promise((resolve, reject) => {
    execFile(
      'docker',
      args,
      { timeout, windowsHide: true, maxBuffer: 16 * 1024 * 1024, encoding: 'utf8' },
      (error, stdout, stderr) => {
        if (!error) {
          resolve({ stdout, stderr, exitCode: 0 });
          return;
        }
        const errno = error as NodeJS.ErrnoException & { code?: string | number };
        // execFile 把"进程非零退出"的退出码也放在 error.code（数字）里
        if (typeof errno.code === 'number' || errno.code === undefined) {
          const exitCode = typeof errno.code === 'number' ? errno.code : 1;
          if (options.allowFailure) {
            resolve({ stdout, stderr, exitCode });
            return;
          }
          reject(classifyDockerFailure({ kind: 'exit', code: exitCode, stdout, stderr }));
          return;
        }
        reject(classifyDockerFailure({ kind: 'spawn-error', error: errno as NodeJS.ErrnoException }));
      },
    );
  });
}

/**
 * docker 调用的注入点：让依赖 Docker 的逻辑可以脱离真 Docker 做单测。
 * 所有需要注入 docker 的模块共用这一个类型，不要各自再声明同形签名。
 */
export type DockerRunner = (
  args: string[],
  options?: RunDockerOptions,
) => Promise<RawDockerResult>;

/**
 * 前置依赖检查：Docker CLI 存在且守护进程可达。
 * 守护进程启动时第一个调用它，失败即中止并把中文原因打给用户。
 *
 * 用 `docker version` 而不是 `docker info`：后者在守护进程连不上时**退出码仍为 0**，
 * 只把 "error during connect" 打到 stderr 并把 ServerVersion 留空——拿它当前置检查
 * 等于没检查，故障会拖到后续某条 docker 命令才偶然暴露，用户看到的错误也就答非所问。
 * 另外还要求真的解析出非空版本号，双保险。
 */
export async function assertDockerAvailable(
  run: DockerRunner = runDocker,
): Promise<void> {
  const result = await run(['version', '--format', '{{.Server.Version}}'], {
    timeoutMs: 30_000,
    allowFailure: true,
  });

  if (result.exitCode !== 0) {
    throw classifyDockerFailure({
      kind: 'exit',
      code: result.exitCode,
      stdout: result.stdout,
      stderr: result.stderr,
    });
  }
  if (result.stdout.trim() === '') {
    throw classifyDockerFailure({
      kind: 'exit',
      code: 1,
      stdout: result.stdout,
      // 有些版本这种情况下 stderr 也是空的，补一句让归类逻辑能落到"连不上"分支
      stderr: result.stderr.trim() === '' ? 'cannot connect to the docker daemon' : result.stderr,
    });
  }
}

/** 检查 Docker 是否可用，返回布尔而不抛错，用于 status 类只读命令。 */
export async function isDockerAvailable(
  run: DockerRunner = runDocker,
): Promise<boolean> {
  try {
    await assertDockerAvailable(run);
    return true;
  } catch {
    return false;
  }
}
