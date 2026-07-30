import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { isDockerAvailable, runDocker } from '../../src/kernel/docker/docker-cli.js';
import { cliEnv } from '../helpers/cli-env.js';
import { daemonFetch } from '../helpers/api-auth.js';

/**
 * 01 票的完整端到端验收：真 Docker 上跑一遍用户的首次使用路径。
 *
 * 这条链路 daemon-cli.test.ts 覆盖不到——那边用 COAGENTHUB_PG_URL 直连进程外 PGlite，
 * 整个「内核托管容器 + 口令管理」的路径被绕开了。而恰恰是那里藏过一个致命缺陷：
 * 容器被兜底口令初始化、配置里却存着另一个随机口令，于是**第二次 start 起永远连不上**。
 * 首次启动能成功掩盖了它，只有真的重启一次才暴露。
 *
 * ⚠️ 安全约定：只碰本测试自建的、带随机后缀的容器与卷，按精确名字清理。
 */

const ROOT = path.resolve(fileURLToPath(import.meta.url), '../../..');
const CLI = path.join(ROOT, 'src', 'cli', 'index.ts');

const SUFFIX = randomBytes(4).toString('hex');
const CONTAINER = `coagenthub-test-e2e-${SUFFIX}`;
const VOLUME = `coagenthub-test-e2e-vol-${SUFFIX}`;

let dockerReady = false;
let dataRoot: string;
let pgPort: number;

interface CliResult {
  code: number;
  stdout: string;
  stderr: string;
}

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const port = (srv.address() as net.AddressInfo).port;
      srv.close(() => resolve(port));
    });
  });
}

function runCli(args: string[]): Promise<CliResult> {
  return new Promise((resolve) => {
    execFile(
      process.execPath,
      ['--import', 'tsx', CLI, ...args],
      {
        cwd: ROOT,
        timeout: 300_000,
        windowsHide: true,
        encoding: 'utf8',
        // 关键：不给 pgUrl，强制走内核托管 Docker 容器的真实路径。
        // 容器名/卷名的 coagenthub-test- 前缀由 cli-env 的守卫强制。
        env: cliEnv({
          dataRoot,
          containerName: CONTAINER,
          volumeName: VOLUME,
          extraEnv: { COAGENTHUB_PG_PORT: String(pgPort) },
        }),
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

function readState(): { pid: number; port: number } {
  return JSON.parse(fs.readFileSync(path.join(dataRoot, 'daemon.json'), 'utf8'));
}

before(async () => {
  dockerReady = await isDockerAvailable();
  if (!dockerReady) return;
  dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent-e2e-docker-'));
  pgPort = await freePort();
});

after(async () => {
  if (!dockerReady) return;
  await runCli(['daemon', 'stop']).catch(() => undefined);
  await runDocker(['rm', '-f', CONTAINER], { allowFailure: true, timeoutMs: 60_000 }).catch(
    () => undefined,
  );
  await runDocker(['volume', 'rm', '-f', VOLUME], { allowFailure: true, timeoutMs: 60_000 }).catch(
    () => undefined,
  );
  fs.rmSync(dataRoot, { recursive: true, force: true });
});

describe('端到端：真 Docker 上的首次启动与重启 (01 票)', () => {
  it('首次 start 建容器、落数据到 ~/.coagenthub/pgdata、内核就绪', async (t) => {
    if (!dockerReady) return t.skip('Docker 不可用，跳过真容器端到端验证');

    const started = await runCli(['daemon', 'start']);
    assert.equal(started.code, 0, `首次 start 应成功：\n${started.stderr}`);

    const state = readState();
    const health: any = await (await fetch(`http://127.0.0.1:${state.port}/api/health`)).json();
    assert.equal(health.status, 'ok');

    // SPEC §11 / 01 票：数据卷落 ~/.coagenthub/pgdata
    const pgdata = path.join(dataRoot, 'pgdata');
    if (fs.existsSync(path.join(pgdata, 'PG_VERSION'))) {
      assert.ok(true, '数据确实落在 ~/.coagenthub/pgdata');
    } else {
      // 少数 Docker 后端会触发 0700 权限回退，此时必须在日志里讲清去了哪
      const log = fs.readFileSync(path.join(dataRoot, 'logs', 'daemon.log'), 'utf8');
      assert.match(log, /具名卷/, '若回退到具名卷，必须在日志里明确告知用户');
    }
  });

  it('重复 start 幂等，不重建容器', async (t) => {
    if (!dockerReady) return t.skip('Docker 不可用，跳过真容器端到端验证');

    const before = readState();
    const again = await runCli(['daemon', 'start']);
    assert.equal(again.code, 0);
    assert.match(again.stdout + again.stderr, /已在运行/);
    assert.equal(readState().pid, before.pid);
  });

  /**
   * 回归：曾经首次启动成功、重启必败——容器用兜底口令 initdb，配置里却是随机口令。
   * 这个用例是那个缺陷的看门人。
   */
  it('停机后再启动仍能连上同一个容器，且事件不丢（口令必须稳定）', async (t) => {
    if (!dockerReady) return t.skip('Docker 不可用，跳过真容器端到端验证');

    const before = readState();
    const posted: any = await (
      await daemonFetch(dataRoot, `http://127.0.0.1:${before.port}/api/events`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          type: 'agent.message',
          teamId: 'tem_core',
          taskId: 'tsk_e2e',
          payload: { text: '重启前写入（真 PG）' },
        }),
      })
    ).json();
    assert.match(posted.id, /^evt_/);

    assert.equal((await runCli(['daemon', 'stop'])).code, 0);
    const restarted = await runCli(['daemon', 'start']);
    assert.equal(
      restarted.code,
      0,
      `重启必须成功——失败通常意味着容器口令与配置口令不一致：\n${restarted.stderr}`,
    );

    const after = readState();
    assert.notEqual(after.pid, before.pid, '应是一个新进程');

    const body: any = await (
      await daemonFetch(dataRoot, `http://127.0.0.1:${after.port}/api/events?taskId=tsk_e2e`)
    ).json();
    assert.equal(body.events.length, 1, '重启后事件必须还在（真相在 PG）');
    assert.equal(body.events[0].id, posted.id);
  });

  it('coagent status 汇报真容器的运行状态', async (t) => {
    if (!dockerReady) return t.skip('Docker 不可用，跳过真容器端到端验证');

    const res = await runCli(['status', '--json']);
    assert.equal(res.code, 0);
    const status = JSON.parse(res.stdout);
    assert.equal(status.daemon.status, 'running');
    assert.equal(status.postgres.container, CONTAINER);
    assert.equal(status.postgres.state, 'running');
  });

  /**
   * `daemon stop` 默认不停 PostgreSQL 容器（见 daemon-control.ts 的说明：
   * 保持运行让 restart 免掉一次数据库冷启动）。但**必须说出来**——
   * 否则用户以为全停了，实际还有一个容器在占内存。
   */
  it('daemon stop 默认保留 PG 容器，并明确告知用户它还在跑', async (t) => {
    if (!dockerReady) return t.skip('Docker 不可用，跳过真容器端到端验证');

    const stopped = await runCli(['daemon', 'stop']);
    assert.equal(stopped.code, 0);

    const output = stopped.stdout + stopped.stderr;
    assert.match(output, new RegExp(CONTAINER), '要说出是哪个容器还在跑');
    assert.match(output, /仍在运行|仍在后台/, '不能让用户以为全停了');
    assert.match(output, /--stop-db/, '要给出停掉它的办法');

    const state = await runDocker(['inspect', '-f', '{{.State.Running}}', CONTAINER], {
      allowFailure: true,
    });
    assert.equal(state.stdout.trim(), 'true', '默认不该停掉容器');
  });

  it('daemon stop --stop-db 会真的把 PG 容器也停掉', async (t) => {
    if (!dockerReady) return t.skip('Docker 不可用，跳过真容器端到端验证');

    await runCli(['daemon', 'start']);
    const stopped = await runCli(['daemon', 'stop', '--stop-db']);
    assert.equal(stopped.code, 0);
    assert.match(stopped.stdout + stopped.stderr, /PostgreSQL 容器.*已停止|已停止.*容器/);

    const state = await runDocker(['inspect', '-f', '{{.State.Running}}', CONTAINER], {
      allowFailure: true,
    });
    assert.equal(state.stdout.trim(), 'false', '--stop-db 应真的停掉容器');
  });

  it('容器被停掉后仍能重新启动，数据还在', async (t) => {
    if (!dockerReady) return t.skip('Docker 不可用，跳过真容器端到端验证');

    const restarted = await runCli(['daemon', 'start']);
    assert.equal(restarted.code, 0, `停掉容器后应还能拉起来：\n${restarted.stderr}`);

    const state = readState();
    const body: any = await (
      await daemonFetch(dataRoot, `http://127.0.0.1:${state.port}/api/events?taskId=tsk_e2e`)
    ).json();
    assert.equal(body.events.length, 1, '停容器不该丢数据');
  });
});
