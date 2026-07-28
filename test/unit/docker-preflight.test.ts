import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { CoagentError } from '../../src/shared/errors.js';
import {
  assertDockerAvailable,
  classifyDockerFailure,
  isDockerAvailable,
} from '../../src/kernel/docker/docker-cli.js';

describe('Docker 可用性前置检查', () => {
  /**
   * 回归：`docker info` 在守护进程连不上时**退出码仍是 0**（只把错误打到 stderr，
   * ServerVersion 为空）。用它做前置检查等于没做——失败会拖到后面某条 docker 命令
   * 才偶然暴露，错误文案也就跑偏了。检查必须以"真的问到了服务端版本"为准。
   */
  it('退出码 0 但拿不到服务端版本时，仍判定为 Docker 不可用', async () => {
    const run = async () => ({
      stdout: '\n',
      stderr: 'error during connect: dial tcp 127.0.0.1:1: connectex: refused',
      exitCode: 0,
    });

    await assert.rejects(
      () => assertDockerAvailable(run),
      (error: CoagentError) => {
        assert.equal(error.code, 'precondition_failed');
        assert.match(error.message, /Docker/);
        return true;
      },
    );
    assert.equal(await isDockerAvailable(run), false);
  });

  it('拿到服务端版本才算可用', async () => {
    const run = async () => ({ stdout: '27.4.0\n', stderr: '', exitCode: 0 });
    await assertDockerAvailable(run);
    assert.equal(await isDockerAvailable(run), true);
  });
});

describe('Docker 前置依赖错误归类 (01 票：报清晰错误而非堆栈)', () => {
  it('Docker CLI 不存在 → precondition_failed，提示去装 Docker Desktop', () => {
    const spawnError = Object.assign(new Error('spawn docker ENOENT'), { code: 'ENOENT' });
    const err = classifyDockerFailure({ kind: 'spawn-error', error: spawnError });

    assert.ok(err instanceof CoagentError);
    assert.equal(err.code, 'precondition_failed');
    assert.match(err.message, /Docker/);
    assert.match(err.message, /未(检测到|安装)|找不到/);
    assert.equal(err.details?.reason, 'docker_cli_missing');
  });

  it('Windows 命名管道连不上（Docker Desktop 未启动）→ precondition_failed，提示启动 Docker Desktop', () => {
    const stderr =
      'error during connect: Get "http://%2F%2F.%2Fpipe%2FdockerDesktopLinuxEngine/v1.48/info": ' +
      'open //./pipe/dockerDesktopLinuxEngine: The system cannot find the file specified.';
    const err = classifyDockerFailure({ kind: 'exit', code: 1, stdout: '', stderr });

    assert.equal(err.code, 'precondition_failed');
    assert.equal(err.details?.reason, 'docker_daemon_unreachable');
    assert.match(err.message, /Docker Desktop/);
    // 关键：不能把原始管道路径堆栈糊到用户脸上
    assert.ok(!err.message.includes('%2F%2F'), '用户可见文案不应含原始管道 URL');
  });

  it('Unix socket 连不上 → 同样归为 docker_daemon_unreachable', () => {
    const stderr =
      'Cannot connect to the Docker daemon at unix:///var/run/docker.sock. Is the docker daemon running?';
    const err = classifyDockerFailure({ kind: 'exit', code: 1, stdout: '', stderr });
    assert.equal(err.code, 'precondition_failed');
    assert.equal(err.details?.reason, 'docker_daemon_unreachable');
  });

  it('Docker Desktop 正在启动中 → 归为 docker_daemon_starting，文案提示稍候', () => {
    const stderr =
      'error during connect: in the default daemon configuration on Windows, ' +
      'the docker client must be run with elevated privileges to connect: ' +
      'Docker Desktop is starting...';
    const err = classifyDockerFailure({ kind: 'exit', code: 1, stdout: '', stderr });
    assert.equal(err.code, 'precondition_failed');
    assert.equal(err.details?.reason, 'docker_daemon_starting');
  });

  it('其他 docker 错误保留原始 stderr 到 details，但 code 仍是结构化的', () => {
    const err = classifyDockerFailure({
      kind: 'exit',
      code: 125,
      stdout: '',
      stderr: 'docker: Error response from daemon: port is already allocated.',
    });
    assert.ok(err instanceof CoagentError);
    assert.match(String(err.details?.stderr), /port is already allocated/);
  });
});
