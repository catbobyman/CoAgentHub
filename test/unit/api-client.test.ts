import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { createApiClient } from '../../src/cli/api-client.js';
import type { DaemonState } from '../../src/kernel/daemon-state.js';
import { CoagentError } from '../../src/shared/errors.js';

async function listen(server: http.Server): Promise<number> {
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  return (server.address() as AddressInfo).port;
}

async function close(server: http.Server): Promise<void> {
  server.closeAllConnections();
  await new Promise<void>((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
  });
}

describe('CLI API client', () => {
  it('多个请求共享绝对截止时间，不会给后一个请求重新发一整份预算', async () => {
    const server = http.createServer((request, response) => {
      if (request.url === '/first') {
        setTimeout(() => {
          response.setHeader('content-type', 'application/json');
          response.end('{"ok":true}');
        }, 70);
        return;
      }
      // 第二个请求故意不响应，用它观察实际拿到的是剩余预算还是全新预算。
    });
    const port = await listen(server);
    const state: DaemonState = {
      pid: process.pid,
      host: '127.0.0.1',
      port,
      version: 'test',
      startedAt: new Date().toISOString(),
      pgContainer: null,
      pgUrl: 'postgres://unused',
      logFile: 'unused.log',
    };

    try {
      const client = createApiClient(state, {
        token: 'test-token',
        timeoutMs: 200,
        deadlineAt: Date.now() + 120,
      });
      await client.get('/first');
      const secondStartedAt = Date.now();
      await assert.rejects(client.get('/second'), (error: unknown) => {
        assert.ok(error instanceof CoagentError);
        assert.equal(error.code, 'timeout');
        return true;
      });
      assert.ok(
        Date.now() - secondStartedAt < 140,
        '第二个请求不得重新获得完整的 200ms 请求预算',
      );
    } finally {
      await close(server);
    }
  });

  it('请求超过客户端时限时映射为 timeout，并保留稳定退出码 6', async () => {
    const server = http.createServer((_request, _response) => {
      // 故意不响应：用真实 HTTP 边界验证 AbortController 的超时路径。
    });
    const port = await listen(server);
    const state: DaemonState = {
      pid: process.pid,
      host: '127.0.0.1',
      port,
      version: 'test',
      startedAt: new Date().toISOString(),
      pgContainer: null,
      pgUrl: 'postgres://unused',
      logFile: 'unused.log',
    };

    try {
      const client = createApiClient(state, { token: 'test-token', timeoutMs: 20 });
      await assert.rejects(client.get('/never-responds'), (error: unknown) => {
        assert.ok(error instanceof CoagentError);
        assert.equal(error.code, 'timeout');
        assert.equal(error.exitCode, 6);
        assert.match(error.message, /超时/);
        return true;
      });
    } finally {
      await close(server);
    }
  });

  it('收到响应头后响应体卡住时，仍由同一个请求时限收口', async () => {
    const server = http.createServer((_request, response) => {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.write('{"ok":');
      // 故意不结束 body：fetch 已经拿到响应头，真正的请求仍未完成。
    });
    const port = await listen(server);
    const state: DaemonState = {
      pid: process.pid,
      host: '127.0.0.1',
      port,
      version: 'test',
      startedAt: new Date().toISOString(),
      pgContainer: null,
      pgUrl: 'postgres://unused',
      logFile: 'unused.log',
    };

    try {
      const client = createApiClient(state, { token: 'test-token', timeoutMs: 20 });
      const outcome = await Promise.race([
        client.get('/body-never-finishes').then(
          () => 'resolved' as const,
          (error: unknown) => error,
        ),
        new Promise<'still-pending'>((resolve) =>
          setTimeout(() => resolve('still-pending'), 200),
        ),
      ]);

      assert.ok(outcome instanceof CoagentError, `请求没有按时收口：${String(outcome)}`);
      assert.equal(outcome.code, 'timeout');
      assert.equal(outcome.exitCode, 6);
    } finally {
      await close(server);
    }
  });
});
