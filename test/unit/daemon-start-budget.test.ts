import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { it } from 'node:test';
import { ensureDaemon, startDaemon } from '../../src/cli/daemon-control.js';
import { writeDaemonState } from '../../src/kernel/daemon-state.js';
import { loadConfig } from '../../src/shared/config.js';
import { CoagentError } from '../../src/shared/errors.js';
import { removeTempDir } from '../helpers/tmpdir.js';

it('ensureDaemon 的慢探测与自动启动共享同一份绝对时限', async () => {
  const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent-start-budget-'));
  const config = loadConfig({ env: { COAGENTHUB_HOME: dataRoot } });
  const preload = path.join(dataRoot, 'slow-daemon-start.cjs');
  fs.writeFileSync(
    preload,
    'Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 400); process.exit(42);\n',
    'utf8',
  );

  const server = http.createServer((_request, response) => {
    // 探测确实得到一个“还活着但不健康”的回答，而不是自身先超时。
    setTimeout(() => {
      response.statusCode = 503;
      response.end('{}');
    }, 300);
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  assert.ok(address && typeof address === 'object');

  writeDaemonState(config.paths, {
    // 当前测试进程保证初检的 pid 存活；HTTP 端点再给出“不健康”。
    pid: process.pid,
    host: '127.0.0.1',
    port: address.port,
    version: 'test',
    startedAt: new Date(0).toISOString(),
    pgContainer: null,
    pgUrl: 'postgresql://test',
    logFile: config.paths.daemonLogFile,
  });

  const oldNodeOptions = process.env.NODE_OPTIONS;
  const oldDataRoot = process.env.COAGENTHUB_HOME;
  process.env.NODE_OPTIONS = `--require=${preload}`;
  process.env.COAGENTHUB_HOME = dataRoot;
  const startedAt = Date.now();
  try {
    await assert.rejects(
      ensureDaemon(config, { autoStart: true, timeoutMs: 500 }),
      (error: unknown) => {
        assert.ok(error instanceof CoagentError);
        assert.equal(error.code, 'timeout');
        return true;
      },
    );
    const elapsedMs = Date.now() - startedAt;
    assert.ok(elapsedMs >= 400, `慢探测应计入总预算，实得 ${elapsedMs}ms`);
    assert.ok(elapsedMs < 650, `自动启动不得重新获得整份预算，实得 ${elapsedMs}ms`);
  } finally {
    if (oldNodeOptions === undefined) delete process.env.NODE_OPTIONS;
    else process.env.NODE_OPTIONS = oldNodeOptions;
    if (oldDataRoot === undefined) delete process.env.COAGENTHUB_HOME;
    else process.env.COAGENTHUB_HOME = oldDataRoot;

    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    });
    // 红阶段可能已经拉起受控子进程；给它完成 400ms preload 后再清测试目录。
    await new Promise((resolve) => setTimeout(resolve, 450));
    removeTempDir(dataRoot);
  }
});


/**
 * 两个新用例共用的受控子进程 preload：被 spawn 出来就在数据根写一个 marker
 * 再立即退出。marker 存在 = 预算耗尽后仍然拉起了后台进程，正是要锁住的漏算。
 */
function writeSpawnMarkerPreload(dataRoot: string): string {
  const preload = path.join(dataRoot, 'mark-spawn.cjs');
  fs.writeFileSync(
    preload,
    [
      "const fs = require('fs');",
      "const path = require('path');",
      "fs.writeFileSync(path.join(process.env.COAGENTHUB_HOME, 'spawned.marker'), String(process.pid));",
      'process.exit(42);',
      '',
    ].join('\n'),
    'utf8',
  );
  return preload;
}

/** 临时把子进程环境指到受控 preload 与隔离数据根；返回恢复函数。 */
function overrideChildEnv(dataRoot: string, preload: string): () => void {
  const oldNodeOptions = process.env.NODE_OPTIONS;
  const oldDataRoot = process.env.COAGENTHUB_HOME;
  process.env.NODE_OPTIONS = `--require=${preload}`;
  process.env.COAGENTHUB_HOME = dataRoot;
  return () => {
    if (oldNodeOptions === undefined) delete process.env.NODE_OPTIONS;
    else process.env.NODE_OPTIONS = oldNodeOptions;
    if (oldDataRoot === undefined) delete process.env.COAGENTHUB_HOME;
    else process.env.COAGENTHUB_HOME = oldDataRoot;
  };
}

it('ensureDaemon 的阻塞 onProgress 回调同样消耗总预算（回调之后重取剩余）', async () => {
  const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent-start-budget-callback-'));
  const config = loadConfig({ env: { COAGENTHUB_HOME: dataRoot } });
  // 刻意不写 daemon.json：探测立即返回“未运行”，预算消耗全部来自回调本身。
  const preload = writeSpawnMarkerPreload(dataRoot);
  const restoreEnv = overrideChildEnv(dataRoot, preload);
  try {
    const error = await ensureDaemon(config, {
      autoStart: true,
      timeoutMs: 500,
      onProgress: () => {
        // 真实阻塞（不是 setTimeout）：把事件循环卡到绝对 deadline 之后。
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 700);
      },
    }).then(
      () => null,
      (caught: unknown) => caught,
    );
    assert.ok(
      !fs.existsSync(path.join(dataRoot, 'spawned.marker')),
      '进度回调已耗尽总预算时不应再拉起守护进程子进程',
    );
    assert.ok(error instanceof CoagentError, `应报 CoagentError，实得 ${String(error)}`);
    assert.equal(error.code, 'timeout');
  } finally {
    restoreEnv();
    // 红阶段可能已经拉起受控子进程；等它写完 marker 退出后再清测试目录。
    await new Promise((resolve) => setTimeout(resolve, 600));
    removeTempDir(dataRoot);
  }
});

it('startDaemon 的同步预备阶段耗时计入预算，耗尽则不再 spawn', async () => {
  const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent-start-budget-sync-'));
  const config = loadConfig({ env: { COAGENTHUB_HOME: dataRoot } });
  const preload = writeSpawnMarkerPreload(dataRoot);
  const restoreEnv = overrideChildEnv(dataRoot, preload);
  const stages: string[] = [];
  try {
    const error = await startDaemon({
      config,
      timeoutMs: 500,
      onSyncStage: (stage) => {
        stages.push(stage);
        if (stage === 'preflight') {
          // 模拟慢磁盘上的 mkdir/开日志/入口解析：同步阶段直接吃掉整份预算。
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 700);
        }
      },
    }).then(
      () => null,
      (caught: unknown) => caught,
    );
    assert.ok(
      !fs.existsSync(path.join(dataRoot, 'spawned.marker')),
      '同步预备阶段已耗尽预算时不应再拉起守护进程子进程',
    );
    assert.ok(error instanceof CoagentError, `应报 CoagentError，实得 ${String(error)}`);
    assert.equal(error.code, 'timeout');
    // 注入点必须真的被调到（防“设了没生效且不报错”）。
    assert.ok(stages.includes('preflight'), `同步阶段注入点未被调用，实得 ${stages.join(',')}`);
  } finally {
    restoreEnv();
    await new Promise((resolve) => setTimeout(resolve, 600));
    removeTempDir(dataRoot);
  }
});
