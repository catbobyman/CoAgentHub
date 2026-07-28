import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { loadConfig } from '../../src/shared/config.js';
import { startDaemon } from '../../src/cli/daemon-control.js';

/**
 * 01 票的真实体验问题：首次启动要拉 PostgreSQL 镜像，实测可达数分钟。
 * 若 CLI 全程静默，用户无法区分"在拉镜像"与"卡死"，多半会 Ctrl-C 掉。
 *
 * 这里不去真的制造一次慢拉取（不可控、且要动用户的 Docker 配置），而是造一个
 * **可控的慢启动**：让守护进程连一个"接受连接但迟迟不说 Postgres 协议"的假端点，
 * 它会卡上若干秒后失败退出。CLI 的等待循环在这几秒里必须持续报活。
 *
 * 与 test/unit/startup-progress.test.ts 的分工：单测锁文案与提取逻辑，
 * 本测锁"等待循环真的会周期性调用 onProgress"。
 */

/** 接受连接、静默一段时间后断开——足以让守护进程卡住又不会永久挂住。 */
function startStallingServer(stallMs: number): Promise<{ port: number; close: () => Promise<void> }> {
  const sockets = new Set<net.Socket>();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on('error', () => undefined);
    setTimeout(() => socket.destroy(), stallMs);
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      resolve({
        port: (server.address() as net.AddressInfo).port,
        close: async () => {
          for (const socket of sockets) socket.destroy();
          await new Promise<void>((done) => server.close(() => done()));
        },
      });
    });
  });
}

let dataRoot: string;
let stalling: Awaited<ReturnType<typeof startStallingServer>>;
const savedEnv: Record<string, string | undefined> = {};

before(async () => {
  dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent-hb-'));
  stalling = await startStallingServer(9000);

  for (const key of ['COAGENTHUB_HOME', 'COAGENTHUB_PORT', 'COAGENTHUB_PG_URL']) {
    savedEnv[key] = process.env[key];
  }
  // startDaemon 把 process.env 原样传给子进程，因此只能经环境变量注入
  process.env.COAGENTHUB_HOME = dataRoot;
  process.env.COAGENTHUB_PORT = '0';
  process.env.COAGENTHUB_PG_URL = `postgres://coagent:x@127.0.0.1:${stalling.port}/coagenthub`;
});

after(async () => {
  await stalling?.close();
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  fs.rmSync(dataRoot, { recursive: true, force: true });
});

describe('守护进程启动等待期间的报活 (首次拉镜像的静默问题)', () => {
  it('慢启动时周期性调用 onProgress，带已等待时长', async () => {
    const progress: string[] = [];

    await assert.rejects(
      () =>
        startDaemon({
          config: loadConfig(),
          timeoutMs: 15_000,
          onProgress: (message) => progress.push(message),
        }),
      '前置：假 PostgreSQL 会让启动失败（本测只关心失败之前有没有报活）',
    );

    assert.ok(
      progress.length >= 2,
      `等待期间应多次报活，实得 ${progress.length} 条：${JSON.stringify(progress)}`,
    );
    assert.ok(
      progress.every((m) => /已等待 \d+ 秒/.test(m)),
      `每条报活都要带已等待时长，实得：${JSON.stringify(progress)}`,
    );

    // 时长必须是递增的——否则用户看不出到底在推进还是原地打转
    const seconds = progress.map((m) => Number(/已等待 (\d+) 秒/.exec(m)![1]));
    assert.ok(
      seconds[seconds.length - 1]! > seconds[0]!,
      `报活里的已等待时长应递增，实得 ${JSON.stringify(seconds)}`,
    );
  });
});
