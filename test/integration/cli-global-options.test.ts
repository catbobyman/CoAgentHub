import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { startFakePgServer } from '../helpers/pg-server.js';

const ROOT = path.resolve(fileURLToPath(import.meta.url), '../../..');
const CLI = path.join(ROOT, 'src', 'cli', 'index.ts');

function runCli(
  args: string[],
  dataRoot: string,
  extraEnv: Record<string, string> = {},
): Promise<{
  code: number;
  stdout: string;
  stderr: string;
}> {
  return new Promise((resolve) => {
    execFile(
      process.execPath,
      ['--import', 'tsx', CLI, ...args],
      {
        cwd: ROOT,
        encoding: 'utf8',
        windowsHide: true,
        timeout: 30_000,
        env: {
          ...process.env,
          COAGENTHUB_HOME: dataRoot,
          NO_COLOR: '1',
          ...extraEnv,
        },
      },
      (error, stdout, stderr) => {
        const rawCode = (error as unknown as { code?: unknown } | null)?.code;
        const code =
          typeof rawCode === 'number'
            ? rawCode
            : error
              ? 1
              : 0;
        resolve({ code, stdout: String(stdout), stderr: String(stderr) });
      },
    );
  });
}

describe('CLI global workspace and timeout options', () => {
  it('--workspace selects the data root before a command loads configuration', async () => {
    const environmentRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent-env-root-'));
    const selectedRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent-workspace-root-'));
    const selectedLog = path.join(selectedRoot, 'logs', 'daemon.log');
    fs.mkdirSync(path.dirname(selectedLog), { recursive: true });
    fs.writeFileSync(selectedLog, 'workspace-selected\n', 'utf8');

    for (const args of [
      ['--workspace', selectedRoot, 'daemon', 'logs', '--json'],
      ['daemon', 'logs', '--workspace', selectedRoot, '--json'],
      ['daemon', 'logs', '--workspace', `  ${selectedRoot}  `, '--json'],
    ]) {
      const result = await runCli(args, environmentRoot);
      assert.equal(result.code, 0, `${args.join(' ')} failed: ${result.stderr}`);
      const payload = JSON.parse(result.stdout) as { logFile: string; lines: string[] };
      assert.equal(path.resolve(payload.logFile), path.resolve(selectedLog));
      assert.deepEqual(payload.lines, ['workspace-selected']);
    }
  });

  it('a daemon auto-started with --workspace inherits the selected data root', async () => {
    const environmentRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent-env-root-'));
    const selectedRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent-child-workspace-root-'));
    const pgServer = await startFakePgServer();
    const env = { COAGENTHUB_PG_URL: pgServer.url, COAGENTHUB_PORT: '0' };

    try {
      const started = await runCli(
        ['--workspace', selectedRoot, 'daemon', 'start', '--timeout', '30', '--json'],
        environmentRoot,
        env,
      );
      assert.equal(started.code, 0, started.stderr || started.stdout);
      assert.ok(fs.existsSync(path.join(selectedRoot, 'daemon.json')));
      assert.ok(fs.existsSync(path.join(selectedRoot, 'kernel-token')));
      assert.ok(!fs.existsSync(path.join(environmentRoot, 'daemon.json')));
    } finally {
      await runCli(
        ['daemon', 'stop', '--workspace', selectedRoot, '--timeout', '5', '--json'],
        environmentRoot,
        env,
      );
      await pgServer.stop();
    }
  });

  it('--timeout bounds an API command and maps expiry to stable exit code 6', async () => {
    const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent-timeout-root-'));
    const server = http.createServer((request, response) => {
      response.setHeader('content-type', 'application/json');
      if (request.url === '/api/health') {
        response.end(JSON.stringify({ status: 'ok', version: 'test', pid: process.pid, uptimeSec: 0 }));
        return;
      }
      if (request.url === '/api/status') {
        setTimeout(() => {
          response.end(JSON.stringify({
            daemon: {
              status: 'running',
              version: 'test',
              pid: process.pid,
              uptimeSec: 0,
              startedAt: new Date(0).toISOString(),
            },
            events: { latestSeq: 0 },
            subscribers: { websocket: 0 },
          }));
        }, 500);
        return;
      }
      response.statusCode = 404;
      response.end('{}');
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    assert.ok(address && typeof address === 'object');

    fs.writeFileSync(path.join(dataRoot, 'kernel-token'), `${'t'.repeat(43)}\n`, 'utf8');
    fs.writeFileSync(path.join(dataRoot, 'daemon.json'), JSON.stringify({
      pid: process.pid,
      host: '127.0.0.1',
      port: address.port,
      version: 'test',
      startedAt: new Date(0).toISOString(),
      pgContainer: null,
      pgUrl: 'postgresql://test',
      logFile: path.join(dataRoot, 'logs', 'daemon.log'),
    }), 'utf8');

    try {
      const result = await runCli(
        ['--workspace', dataRoot, 'status', '--timeout', '0.05', '--no-daemon-start', '--json'],
        fs.mkdtempSync(path.join(os.tmpdir(), 'coagent-env-root-')),
      );
      assert.equal(result.code, 6, result.stderr || result.stdout);
      const payload = JSON.parse(result.stdout) as { error: { code: string } };
      assert.equal(payload.error.code, 'timeout');
    } finally {
      await new Promise<void>((resolve, reject) => {
        server.close((error) => error ? reject(error) : resolve());
      });
    }
  });

  it('--timeout also bounds the daemon probe used before an API command', async () => {
    const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent-connect-probe-timeout-root-'));
    const server = http.createServer((request, response) => {
      response.setHeader('content-type', 'application/json');
      if (request.url === '/api/health') {
        setTimeout(() => {
          response.end(
            JSON.stringify({ status: 'ok', version: 'test', pid: process.pid, uptimeSec: 0 }),
          );
        }, 500);
        return;
      }
      if (request.url === '/api/agents') {
        response.end(JSON.stringify({ agents: [] }));
        return;
      }
      response.statusCode = 404;
      response.end('{}');
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    assert.ok(address && typeof address === 'object');

    fs.writeFileSync(path.join(dataRoot, 'kernel-token'), `${'t'.repeat(43)}\n`, 'utf8');
    fs.writeFileSync(path.join(dataRoot, 'daemon.json'), JSON.stringify({
      pid: process.pid,
      host: '127.0.0.1',
      port: address.port,
      version: 'test',
      startedAt: new Date(0).toISOString(),
      pgContainer: null,
      pgUrl: 'postgresql://test',
      logFile: path.join(dataRoot, 'logs', 'daemon.log'),
    }), 'utf8');

    try {
      const result = await runCli(
        ['agent', 'list', '--workspace', dataRoot, '--timeout', '0.05', '--json'],
        fs.mkdtempSync(path.join(os.tmpdir(), 'coagent-env-root-')),
      );
      assert.equal(result.code, 6, result.stderr || result.stdout);
      assert.equal((JSON.parse(result.stdout) as { error: { code: string } }).error.code, 'timeout');
    } finally {
      await new Promise<void>((resolve, reject) => {
        server.close((error) => error ? reject(error) : resolve());
      });
    }
  });

  it('--timeout also bounds daemon status health probing', async () => {
    const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent-daemon-status-root-'));
    const server = http.createServer((_request, response) => {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.write('{"status":"ok",');
      setTimeout(() => {
        response.end(`"version":"test","pid":${process.pid},"uptimeSec":0}`);
      }, 500);
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    assert.ok(address && typeof address === 'object');
    fs.writeFileSync(path.join(dataRoot, 'daemon.json'), JSON.stringify({
      pid: process.pid,
      host: '127.0.0.1',
      port: address.port,
      version: 'test',
      startedAt: new Date(0).toISOString(),
      pgContainer: null,
      pgUrl: 'postgresql://test',
      logFile: path.join(dataRoot, 'logs', 'daemon.log'),
    }), 'utf8');

    try {
      const result = await runCli(
        ['--timeout', '0.05', 'daemon', 'status', '--workspace', dataRoot, '--json'],
        fs.mkdtempSync(path.join(os.tmpdir(), 'coagent-env-root-')),
      );
      assert.equal(result.code, 6, result.stderr || result.stdout);
      assert.equal((JSON.parse(result.stdout) as { error: { code: string } }).error.code, 'timeout');
    } finally {
      await new Promise<void>((resolve, reject) => {
        server.close((error) => error ? reject(error) : resolve());
      });
    }
  });

  it('daemon stop 与前置健康探测共享总预算，探测超时不误删活进程状态', async () => {
    const stopRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent-daemon-stop-budget-'));
    const dummy = spawn(process.execPath, ['-e', 'setInterval(() => undefined, 1000)'], {
      stdio: 'ignore',
      windowsHide: true,
    });
    assert.ok(dummy.pid);
    let stopRequests = 0;
    const server = http.createServer((request, response) => {
      response.setHeader('content-type', 'application/json');
      if (request.url === '/api/health') {
        setTimeout(() => {
          response.end(
            JSON.stringify({ status: 'ok', version: 'test', pid: dummy.pid, uptimeSec: 0 }),
          );
        }, 500);
        return;
      }
      if (request.method === 'POST' && request.url === '/api/daemon/stop') {
        stopRequests += 1;
        response.end('{}');
        return;
      }
      response.statusCode = 404;
      response.end('{}');
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    assert.ok(address && typeof address === 'object');

    const stateFile = path.join(stopRoot, 'daemon.json');
    fs.writeFileSync(path.join(stopRoot, 'kernel-token'), `${'t'.repeat(43)}\n`, 'utf8');
    fs.writeFileSync(stateFile, JSON.stringify({
      pid: dummy.pid,
      host: '127.0.0.1',
      port: address.port,
      version: 'test',
      startedAt: new Date(0).toISOString(),
      pgContainer: null,
      pgUrl: 'postgresql://test',
      logFile: path.join(stopRoot, 'logs', 'daemon.log'),
    }), 'utf8');

    try {
      const result = await runCli(
        ['daemon', 'stop', '--timeout', '0.05', '--json'],
        stopRoot,
      );
      assert.equal(result.code, 6, result.stderr || result.stdout);
      assert.equal(
        (JSON.parse(result.stdout) as { error: { code: string } }).error.code,
        'timeout',
      );
      assert.equal(stopRequests, 0, '健康探测未完成时不能继续发停机请求');
      assert.ok(fs.existsSync(stateFile), '无法确认身份时必须保留 daemon state');
      assert.equal(dummy.exitCode, null, '无法确认身份时不能按状态文件 pid 强杀进程');
    } finally {
      if (dummy.exitCode === null && dummy.signalCode === null) dummy.kill('SIGKILL');
      await new Promise<void>((resolve, reject) => {
        server.close((error) => error ? reject(error) : resolve());
      });
    }
  });

  it('daemon restart 的停止与重启阶段共享同一份用户总预算', async () => {
    const restartRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent-daemon-restart-budget-'));
    const dummy = spawn(process.execPath, ['-e', 'setInterval(() => undefined, 1000)'], {
      stdio: 'ignore',
      windowsHide: true,
    });
    assert.ok(dummy.pid);
    const server = http.createServer((request, response) => {
      response.setHeader('content-type', 'application/json');
      if (request.url === '/api/health') {
        response.end(
          JSON.stringify({ status: 'ok', version: 'test', pid: dummy.pid, uptimeSec: 0 }),
        );
        return;
      }
      if (request.method === 'POST' && request.url === '/api/daemon/stop') {
        // 故意不响应：优雅停机吃完整份预算，stop 会在确认身份后强杀旧进程。
        return;
      }
      response.statusCode = 404;
      response.end('{}');
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    assert.ok(address && typeof address === 'object');

    const logFile = path.join(restartRoot, 'logs', 'daemon.log');
    fs.writeFileSync(path.join(restartRoot, 'kernel-token'), `${'t'.repeat(43)}\n`, 'utf8');
    fs.writeFileSync(path.join(restartRoot, 'daemon.json'), JSON.stringify({
      pid: dummy.pid,
      host: '127.0.0.1',
      port: address.port,
      version: 'test',
      startedAt: new Date(0).toISOString(),
      pgContainer: null,
      pgUrl: 'postgresql://test',
      logFile,
    }), 'utf8');

    try {
      const result = await runCli(
        ['daemon', 'restart', '--timeout', '0.05', '--json'],
        restartRoot,
        { COAGENTHUB_PG_URL: 'postgresql://127.0.0.1:1/coagent_test' },
      );
      assert.equal(result.code, 6, result.stderr || result.stdout);
      assert.equal(
        (JSON.parse(result.stdout) as { error: { code: string } }).error.code,
        'timeout',
      );
      assert.ok(!fs.existsSync(logFile), '总预算耗尽后不得再进入新 daemon 的启动阶段');
    } finally {
      if (dummy.exitCode === null && dummy.signalCode === null) dummy.kill('SIGKILL');
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) => {
        server.close((error) => error ? reject(error) : resolve());
      });
    }
  });

  it('daemon restart 启动阶段的健康探测只使用剩余总预算', async () => {
    const restartRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent-daemon-restart-probe-budget-'));
    const oldDummy = spawn(process.execPath, ['-e', 'setInterval(() => undefined, 1000)'], {
      stdio: 'ignore',
      windowsHide: true,
    });
    const nextDummy = spawn(process.execPath, ['-e', 'setInterval(() => undefined, 1000)'], {
      stdio: 'ignore',
      windowsHide: true,
    });
    assert.ok(oldDummy.pid);
    assert.ok(nextDummy.pid);

    const pgSockets = new Set<net.Socket>();
    const pgBlocker = net.createServer((socket) => {
      pgSockets.add(socket);
      socket.once('close', () => pgSockets.delete(socket));
    });
    await new Promise<void>((resolve) => pgBlocker.listen(0, '127.0.0.1', resolve));
    const pgAddress = pgBlocker.address();
    assert.ok(pgAddress && typeof pgAddress === 'object');

    const stateFile = path.join(restartRoot, 'daemon.json');
    const logFile = path.join(restartRoot, 'logs', 'daemon.log');
    const stateFor = (pid: number, port: number) => JSON.stringify({
      pid,
      host: '127.0.0.1',
      port,
      version: 'test',
      startedAt: new Date(0).toISOString(),
      pgContainer: null,
      pgUrl: 'postgresql://test',
      logFile,
    });

    let healthRequests = 0;
    let stalledProbeClosedAfterMs: number | null = null;
    let publishNextState: NodeJS.Timeout | undefined;
    const server = http.createServer((request, response) => {
      response.setHeader('content-type', 'application/json');
      if (request.url === '/api/health') {
        healthRequests += 1;
        if (healthRequests === 1) {
          response.end(
            JSON.stringify({ status: 'ok', version: 'test', pid: oldDummy.pid, uptimeSec: 0 }),
          );
          return;
        }
        const probeStartedAt = Date.now();
        response.write(`{"status":"ok","version":"test","pid":${nextDummy.pid},`);
        response.once('close', () => {
          stalledProbeClosedAfterMs = Date.now() - probeStartedAt;
        });
        return;
      }
      if (request.method === 'POST' && request.url === '/api/daemon/stop') {
        response.end('{}');
        oldDummy.kill('SIGKILL');
        publishNextState = setInterval(() => {
          if (!fs.existsSync(stateFile)) {
            fs.writeFileSync(stateFile, stateFor(nextDummy.pid!, (server.address() as net.AddressInfo).port), 'utf8');
            clearInterval(publishNextState);
            publishNextState = undefined;
          }
        }, 1);
        return;
      }
      response.statusCode = 404;
      response.end('{}');
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    assert.ok(address && typeof address === 'object');

    fs.writeFileSync(path.join(restartRoot, 'kernel-token'), `${'t'.repeat(43)}\n`, 'utf8');
    fs.writeFileSync(stateFile, stateFor(oldDummy.pid, address.port), 'utf8');

    try {
      const result = await runCli(
        ['daemon', 'restart', '--timeout', '1.5', '--json'],
        restartRoot,
        {
          COAGENTHUB_PG_URL: `postgresql://test:test@127.0.0.1:${pgAddress.port}/coagent_test`,
        },
      );
      assert.equal(result.code, 6, result.stderr || result.stdout);
      assert.equal(
        (JSON.parse(result.stdout) as { error: { code: string } }).error.code,
        'timeout',
      );
      assert.ok(healthRequests >= 2, 'restart 的启动阶段应实际进入健康探测');
      assert.notEqual(stalledProbeClosedAfterMs, null, '超时应主动中止卡住的健康响应体');
      assert.ok(
        stalledProbeClosedAfterMs! < 2200,
        `健康探测不得重新获得固定 3 秒，实得 ${stalledProbeClosedAfterMs}ms`,
      );
    } finally {
      if (publishNextState !== undefined) clearInterval(publishNextState);
      if (oldDummy.exitCode === null && oldDummy.signalCode === null) oldDummy.kill('SIGKILL');
      if (nextDummy.exitCode === null && nextDummy.signalCode === null) nextDummy.kill('SIGKILL');

      if (fs.existsSync(logFile)) {
        const spawnedPid = /pid (\d+)/.exec(fs.readFileSync(logFile, 'utf8'))?.[1];
        if (spawnedPid !== undefined) {
          try {
            process.kill(Number(spawnedPid), 'SIGKILL');
          } catch {
            // 启动子进程可能已随连接关闭自行退出。
          }
        }
      }
      for (const socket of pgSockets) socket.destroy();
      await new Promise<void>((resolve, reject) => {
        pgBlocker.close((error) => error ? reject(error) : resolve());
      });
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) => {
        server.close((error) => error ? reject(error) : resolve());
      });
    }
  });

  it('--timeout rejects non-positive and malformed values before doing work', async () => {
    const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent-invalid-timeout-root-'));
    for (const args of [
      ['status', '--timeout', '0', '--json'],
      ['--timeout', '-1', 'status', '--json'],
      ['status', '--timeout', 'later', '--json'],
      ['--timeout', 'Infinity', 'status', '--json'],
      ['status', '--timeout', ' ', '--json'],
    ]) {
      const result = await runCli(args, dataRoot);
      assert.equal(result.code, 2, `${args.join(' ')} must be rejected`);
      assert.equal(result.stderr, '');
      const payload = JSON.parse(result.stdout) as { error: { code: string; message: string } };
      assert.equal(payload.error.code, 'invalid_request');
      assert.match(payload.error.message, /--timeout/);
    }
  });

  it('a leaf with no request or wait rejects --timeout instead of ignoring it', async () => {
    const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent-irrelevant-timeout-root-'));
    const logFile = path.join(dataRoot, 'logs', 'daemon.log');
    fs.mkdirSync(path.dirname(logFile), { recursive: true });
    fs.writeFileSync(logFile, 'must-not-be-read\n', 'utf8');

    for (const args of [
      ['--timeout', '1', 'daemon', 'logs', '--workspace', dataRoot, '--json'],
      ['daemon', 'logs', '--timeout', '1', '--workspace', dataRoot, '--json'],
    ]) {
      const result = await runCli(
        args,
        fs.mkdtempSync(path.join(os.tmpdir(), 'coagent-env-root-')),
      );
      assert.equal(result.code, 2);
      assert.equal(result.stderr, '');
      const payload = JSON.parse(result.stdout) as { error: { code: string; message: string } };
      assert.equal(payload.error.code, 'invalid_request');
      assert.match(payload.error.message, /daemon logs.*--timeout/);
      assert.ok(!result.stdout.includes('must-not-be-read'));
    }
  });
});
