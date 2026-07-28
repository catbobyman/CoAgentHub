import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * 01 票验收项：「Docker 未运行时报清晰的前置依赖错误，而非堆栈」的端到端验证。
 *
 * 验证手段是**模拟**而非真的关掉 Docker：把 DOCKER_HOST 指向一个必定连不上的
 * 回环端点，docker CLI 会以「error during connect」失败——与 Docker Desktop 未启动
 * 时的失败形态同类。这样既走完了 CLI → 守护进程 → docker 前置检查 → 错误回传 CLI
 * 的完整链路，又不会干扰宿主机上正在运行的其他容器。
 *
 * 与 test/unit/docker-preflight.test.ts 的分工：单测锁 classifyDockerFailure 的
 * 归类逻辑（各种 stderr 形态 → 哪个 code），本测锁「这条中文错误真的能穿过进程边界
 * 抵达用户，且退出码稳定、不带堆栈」。
 */

const ROOT = path.resolve(fileURLToPath(import.meta.url), '../../..');
const CLI = path.join(ROOT, 'src', 'cli', 'index.ts');

/** 必定连不上的 docker endpoint：回环 1 号端口不会有人监听。 */
const DEAD_DOCKER_HOST = 'tcp://127.0.0.1:1';

let dataRoot: string;

interface CliResult {
  code: number;
  stdout: string;
  stderr: string;
}

function runCli(args: string[], extraEnv: Record<string, string> = {}): Promise<CliResult> {
  return new Promise((resolve) => {
    execFile(
      process.execPath,
      ['--import', 'tsx', CLI, ...args],
      {
        cwd: ROOT,
        timeout: 120_000,
        windowsHide: true,
        encoding: 'utf8',
        env: {
          ...process.env,
          COAGENTHUB_HOME: dataRoot,
          COAGENTHUB_PORT: '0',
          NO_COLOR: '1',
          // 刻意不设 COAGENTHUB_PG_URL：必须让内核走 Docker 托管路径才测得到前置检查
          COAGENTHUB_PG_URL: '',
          ...extraEnv,
        },
      },
      (error, stdout, stderr) => {
        const code =
          error && typeof (error as unknown as { code: unknown }).code === 'number'
            ? (error as unknown as { code: number }).code
            : error
              ? 1
              : 0;
        resolve({ code, stdout: String(stdout), stderr: String(stderr) });
      },
    );
  });
}

/** 堆栈特征：`at 文件:行:列`。用户可见输出里出现它就说明我们把内部细节甩出去了。 */
const STACK_PATTERN = /\n\s+at .+:\d+:\d+/;

beforeEach(() => {
  dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent-nodocker-'));
});

describe('Docker 不可用时的前置依赖错误 (01 票验收项，模拟 Docker 未运行)', () => {
  it('daemon start 报中文前置依赖错误，退出码 7，不打堆栈', async () => {
    const res = await runCli(['daemon', 'start'], { DOCKER_HOST: DEAD_DOCKER_HOST });

    assert.equal(res.code, 7, `前置依赖未满足应为退出码 7，实得 ${res.code}；stderr=${res.stderr}`);
    assert.match(res.stderr, /Docker/, '错误文案应点名 Docker');
    assert.match(
      res.stderr,
      /Docker Desktop|docker 命令/,
      '应告诉用户是 Docker Desktop 没起（或 docker 命令不可用），而不是只说"启动失败"',
    );
    assert.ok(!STACK_PATTERN.test(res.stderr), `不应打印堆栈，实得：\n${res.stderr}`);
    assert.ok(
      !res.stderr.includes('CoagentError:'),
      '不应把异常类名透给用户',
    );
  });

  it('启动失败后不留下 daemon.json，下次 start 走全新启动路径', async () => {
    await runCli(['daemon', 'start'], { DOCKER_HOST: DEAD_DOCKER_HOST });
    assert.ok(
      !fs.existsSync(path.join(dataRoot, 'daemon.json')),
      '启动失败不应留下半启动状态文件',
    );
  });

  it('失败原因写进守护进程日志，用户可用 daemon logs 复查', async () => {
    await runCli(['daemon', 'start'], { DOCKER_HOST: DEAD_DOCKER_HOST });
    const logs = await runCli(['daemon', 'logs']);
    assert.match(logs.stdout, /Docker/, '日志里应留有可复查的中文原因');
  });

  it('--json 时错误也是结构化的（脚本可判定 code）', async () => {
    const res = await runCli(['daemon', 'start', '--json'], { DOCKER_HOST: DEAD_DOCKER_HOST });
    assert.equal(res.code, 7);
    const parsed = JSON.parse(res.stdout);
    assert.equal(parsed.error.code, 'precondition_failed');
    assert.match(parsed.error.message, /Docker/);
  });
});

/**
 * 镜像拉不下来是本机环境下的高频真实故障：配了多个已失效的国内镜像加速器时，
 * docker 会在死源上逐个超时。这里用一个必定连不上的 registry 快速复现同一形态，
 * 验证用户拿到的是「完整的多行可操作建议」而不是半句话或堆栈。
 *
 * 需要 Docker 可用（要真的走到拉取步骤），不可用时跳过。
 */
describe('PostgreSQL 镜像拉取失败时的可操作报错', () => {
  it('给出完整多行建议（含镜像加速器排查），退出码 7，不打堆栈', async (t) => {
    const probe = await runCli(['daemon', 'logs']); // 轻量触碰一次，确保 CLI 可跑
    void probe;

    const res = await runCli(['daemon', 'start'], {
      // 127.0.0.1:1 上没有 registry，拉取会立刻以 connection refused 失败
      COAGENTHUB_PG_IMAGE: '127.0.0.1:1/coagenthub-nonexistent:0.0.0',
      // 用独立容器名，避免与用户/其他测试的容器同名
      COAGENTHUB_PG_CONTAINER: 'coagenthub-test-pullfail',
    });

    if (res.code === 7 && /Docker Desktop 似乎没有运行|未检测到 docker/.test(res.stderr)) {
      return t.skip('Docker 不可用，跳过镜像拉取失败验证');
    }

    assert.equal(res.code, 7, `实得 ${res.code}；stderr=${res.stderr}`);
    assert.match(res.stderr, /拉取 PostgreSQL 镜像/, '要说清是拉镜像这一步失败');
    assert.match(res.stderr, /镜像加速器|registry-mirrors/, '要点出失效镜像加速器这个高频原因');
    assert.match(res.stderr, /docker pull/, '要给一条用户能自己复现的命令');
    assert.ok(
      res.stderr.includes('\n  2.') || res.stderr.includes('2. 网络'),
      `多行建议必须完整送达，不能只剩第一行。实得：\n${res.stderr}`,
    );
    assert.ok(!STACK_PATTERN.test(res.stderr), `不应打印堆栈，实得：\n${res.stderr}`);
  });

});
