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
    // 单请求上限与截止时间差着一个数量级：全新预算是 5000，剩余预算至多 400。
    // 断言看的是客户端**实际下发的**预算（错误 details.timeoutMs），不是挂钟耗时——
    // 前者在负载下只会更小（第一个请求耗得越久，剩余越少），后者会被事件循环延迟顶穿。
    const requestCapMs = 5_000;
    const totalBudgetMs = 1_000;
    const firstResponseDelayMs = 600;
    const maxRemainingMs = totalBudgetMs - firstResponseDelayMs;

    const server = http.createServer((request, response) => {
      if (request.url === '/first') {
        setTimeout(() => {
          response.setHeader('content-type', 'application/json');
          response.end('{"ok":true}');
        }, firstResponseDelayMs);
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
        timeoutMs: requestCapMs,
        deadlineAt: Date.now() + totalBudgetMs,
      });
      await client.get('/first');
      await assert.rejects(client.get('/second'), (error: unknown) => {
        assert.ok(error instanceof CoagentError);
        assert.equal(error.code, 'timeout');
        const budget = error.details?.timeoutMs;
        assert.equal(typeof budget, 'number');
        assert.ok(
          (budget as number) <= maxRemainingMs,
          `第二个请求不得重新获得完整的 ${requestCapMs}ms 请求预算，实得 ${String(budget)}ms`,
        );
        // 预算耗尽（负载重时 details.timeoutMs 为 0）同样属于"共享截止时间"的正确结果。
        assert.ok((budget as number) >= 0);
        return true;
      });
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
