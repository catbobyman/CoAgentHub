import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { it } from 'node:test';
import { WebSocketServer } from 'ws';
import { removeTempDir } from '../helpers/tmpdir.js';

const ROOT = path.resolve(fileURLToPath(import.meta.url), '../../..');
const CLI = path.join(ROOT, 'src', 'cli', 'index.ts');

function runCli(args: string[], dataRoot: string): Promise<{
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
        env: { ...process.env, COAGENTHUB_HOME: dataRoot, NO_COLOR: '1' },
      },
      (error, stdout, stderr) => {
        const rawCode = (error as unknown as { code?: unknown } | null)?.code;
        resolve({
          code: typeof rawCode === 'number' ? rawCode : error ? 1 : 0,
          stdout: String(stdout),
          stderr: String(stderr),
        });
      },
    );
  });
}

it('watch --json keeps a stream error as one JSON record after prior event records', async () => {
  const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent-watch-json-framing-'));
  const server = http.createServer((request, response) => {
    response.setHeader('content-type', 'application/json');
    if (request.url === '/api/health') {
      response.end(
        JSON.stringify({ status: 'ok', version: 'test', pid: process.pid, uptimeSec: 0 }),
      );
      return;
    }
    if (request.url === '/api/agents/worker') {
      response.end(JSON.stringify({ id: 'agt_worker', name: 'worker' }));
      return;
    }
    response.statusCode = 404;
    response.end(JSON.stringify({ error: { code: 'not_found', message: request.url } }));
  });
  const webSockets = new WebSocketServer({ server });
  webSockets.on('connection', (socket) => {
    socket.once('message', () => {
      socket.send(JSON.stringify({ type: 'subscribed', id: 'watch', latestSeq: 1 }));
      socket.send(
        JSON.stringify({
          type: 'event',
          event: {
            seq: 1,
            id: 'evt_before_error',
            ts: new Date(0).toISOString(),
            type: 'agent.message.text',
            actor: 'agent:agt_worker',
            teamId: null,
            projectId: null,
            taskId: null,
            conversationId: null,
            agentId: 'agt_worker',
            payload: { text: 'before error' },
            idempotencyKey: null,
          },
        }),
      );
      socket.send(
        JSON.stringify({
          type: 'error',
          error: { code: 'not_found', message: 'stream target disappeared' },
        }),
      );
    });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  fs.writeFileSync(path.join(dataRoot, 'kernel-token'), `${'t'.repeat(43)}\n`, 'utf8');
  fs.writeFileSync(
    path.join(dataRoot, 'daemon.json'),
    JSON.stringify({
      pid: process.pid,
      host: '127.0.0.1',
      port: address.port,
      version: 'test',
      startedAt: new Date(0).toISOString(),
      pgContainer: null,
      pgUrl: 'postgresql://test',
      logFile: path.join(dataRoot, 'logs', 'daemon.log'),
    }),
    'utf8',
  );

  try {
    const result = await runCli(
      ['watch', 'agent:worker', '--no-daemon-start', '--json'],
      dataRoot,
    );
    assert.equal(result.code, 3, result.stderr || result.stdout);
    assert.equal(result.stderr, '');

    const lines = result.stdout.trimEnd().split('\n');
    assert.equal(lines.length, 2, 'event and stream error must each occupy exactly one line');
    const records = lines.map((line) => JSON.parse(line)) as [
      { id: string },
      { error: { code: string; message: string } },
    ];
    assert.equal(records[0].id, 'evt_before_error');
    assert.equal(records[1].error.code, 'not_found');
    assert.equal(records[1].error.message, 'stream target disappeared');
  } finally {
    await new Promise<void>((resolve) => webSockets.close(() => resolve()));
    await new Promise<void>((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve());
    });
    removeTempDir(dataRoot);
  }
});

it('watch 的 daemon 探测、目标解析与 WS 监听共享一份总预算', async () => {
  const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent-watch-total-budget-'));
  const server = http.createServer((request, response) => {
    response.setHeader('content-type', 'application/json');
    if (request.url === '/api/health') {
      setTimeout(
        () => response.end(
          JSON.stringify({ status: 'ok', version: 'test', pid: process.pid, uptimeSec: 0 }),
        ),
        70,
      );
      return;
    }
    if (request.url === '/api/agents/worker') {
      setTimeout(
        () => response.end(JSON.stringify({ id: 'agt_worker', name: 'worker' })),
        70,
      );
      return;
    }
    response.statusCode = 404;
    response.end(JSON.stringify({ error: { code: 'not_found', message: request.url } }));
  });
  const webSockets = new WebSocketServer({ server });
  let connections = 0;
  webSockets.on('connection', () => {
    connections += 1;
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  fs.writeFileSync(path.join(dataRoot, 'kernel-token'), `${'t'.repeat(43)}\n`, 'utf8');
  fs.writeFileSync(
    path.join(dataRoot, 'daemon.json'),
    JSON.stringify({
      pid: process.pid,
      host: '127.0.0.1',
      port: address.port,
      version: 'test',
      startedAt: new Date(0).toISOString(),
      pgContainer: null,
      pgUrl: 'postgresql://test',
      logFile: path.join(dataRoot, 'logs', 'daemon.log'),
    }),
    'utf8',
  );

  try {
    const result = await runCli(
      ['watch', 'agent:worker', '--timeout', '0.12', '--no-daemon-start', '--json'],
      dataRoot,
    );
    assert.equal(result.code, 6, result.stderr || result.stdout);
    assert.equal(
      (JSON.parse(result.stdout) as { error: { code: string } }).error.code,
      'timeout',
    );
    assert.equal(
      connections,
      0,
      '目标解析已耗尽总预算时不得再建立一个拿到完整 timeout 的 WebSocket',
    );
  } finally {
    await new Promise<void>((resolve) => webSockets.close(() => resolve()));
    await new Promise<void>((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve());
    });
    removeTempDir(dataRoot);
  }
});
