import assert from 'node:assert/strict';
import { once } from 'node:events';
import { describe, it } from 'node:test';
import { WebSocketServer } from 'ws';
import { watchEvents } from '../../src/cli/watch.js';
import { CoagentError } from '../../src/shared/errors.js';

describe('watchEvents timeout protocol', () => {
  it('rejects with the stable timeout error instead of reporting a quiet stream as success', async () => {
    const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
    await once(server, 'listening');
    const address = server.address();
    assert.ok(address && typeof address === 'object');

    try {
      await assert.rejects(
        watchEvents({
          state: {
            pid: process.pid,
            host: '127.0.0.1',
            port: address.port,
            version: 'test',
            startedAt: new Date(0).toISOString(),
            pgContainer: null,
            pgUrl: 'postgresql://test',
            logFile: 'test.log',
          },
          token: 't'.repeat(43),
          filter: { taskId: 'tsk_quiet' },
          timeoutMs: 20,
          onEvent: () => undefined,
        }),
        (error: unknown) => {
          assert.ok(error instanceof CoagentError);
          assert.equal(error.code, 'timeout');
          return true;
        },
      );
    } finally {
      await new Promise<void>((resolve, reject) => {
        server.close((error) => error ? reject(error) : resolve());
      });
    }
  });
});
