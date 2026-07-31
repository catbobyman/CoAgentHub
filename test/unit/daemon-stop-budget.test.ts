import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { it } from 'node:test';
import { stopDaemon } from '../../src/cli/daemon-control.js';
import { writeDaemonState } from '../../src/kernel/daemon-state.js';
import type { DockerRunner } from '../../src/kernel/docker/postgres.js';
import { loadConfig } from '../../src/shared/config.js';
import { CoagentError } from '../../src/shared/errors.js';
import { removeTempDir } from '../helpers/tmpdir.js';

it('daemon stop --stop-db 与 Docker 停止共享一份总预算并映射 exit 6', async () => {
  const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent-stop-db-budget-'));
  const config = loadConfig({ env: { COAGENTHUB_HOME: dataRoot } });
  const child = spawn(process.execPath, ['-e', 'setInterval(() => undefined, 1000)'], {
    stdio: 'ignore',
    windowsHide: true,
  });
  assert.ok(child.pid);

  const server = http.createServer((request, response) => {
    response.setHeader('content-type', 'application/json');
    if (request.url === '/api/health') {
      response.end(
        JSON.stringify({ status: 'ok', version: 'test', pid: child.pid, uptimeSec: 0 }),
      );
      return;
    }
    if (request.method === 'POST' && request.url === '/api/daemon/stop') {
      response.end('{}');
      child.kill('SIGKILL');
      return;
    }
    response.statusCode = 404;
    response.end('{}');
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  assert.ok(address && typeof address === 'object');

  fs.mkdirSync(config.paths.root, { recursive: true });
  fs.writeFileSync(config.paths.kernelTokenFile, `${'t'.repeat(43)}\n`, 'utf8');
  writeDaemonState(config.paths, {
    pid: child.pid,
    host: '127.0.0.1',
    port: address.port,
    version: 'test',
    startedAt: new Date(0).toISOString(),
    pgContainer: 'coagent-test-pg',
    pgUrl: 'postgresql://test',
    logFile: config.paths.daemonLogFile,
  });

  let dockerTimeoutMs: number | undefined;
  const stalledDocker: DockerRunner = async (_args, options) => {
    dockerTimeoutMs = options?.timeoutMs;
    return new Promise(() => undefined);
  };

  const startedAt = Date.now();
  try {
    await assert.rejects(
      stopDaemon(config, {
        stopDatabase: true,
        timeoutMs: 250,
        dockerRunner: stalledDocker,
      }),
      (error: unknown) => {
        assert.ok(error instanceof CoagentError);
        assert.equal(error.code, 'timeout');
        assert.equal(error.exitCode, 6);
        return true;
      },
    );
    assert.ok(dockerTimeoutMs !== undefined && dockerTimeoutMs > 0);
    assert.ok(dockerTimeoutMs <= 250, `Docker 不得重获新预算，实得 ${dockerTimeoutMs}ms`);
    assert.ok(Date.now() - startedAt < 1000, '总预算耗尽后应立即收口，不得沿用 Docker 的 60 秒');
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    });
    removeTempDir(dataRoot);
  }
});
