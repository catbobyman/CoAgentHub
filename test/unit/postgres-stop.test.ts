import assert from 'node:assert/strict';
import { it } from 'node:test';
import {
  stopPostgres,
  type DockerRunner,
} from '../../src/kernel/docker/postgres.js';
import { CoagentError } from '../../src/shared/errors.js';

it('stopPostgres 把调用方的剩余超时预算原样交给 Docker 边界', async () => {
  const calls: Array<{ args: string[]; timeoutMs: number | undefined }> = [];
  const run: DockerRunner = async (args, options) => {
    calls.push({ args, timeoutMs: options?.timeoutMs });
    return { stdout: '', stderr: '', exitCode: 0 };
  };

  await stopPostgres('coagent-test-pg', { timeoutMs: 37, run });

  assert.deepEqual(calls, [
    { args: ['stop', 'coagent-test-pg'], timeoutMs: 37 },
  ]);
});

it('stopPostgres 把卡住的 Docker runner 收敛成稳定 timeout / exit 6', async () => {
  const stalled: DockerRunner = async () => new Promise(() => undefined);

  const outcome = await Promise.race([
    stopPostgres('coagent-stalled-pg', { timeoutMs: 20, run: stalled }).then(
      () => 'resolved' as const,
      (error: unknown) => error,
    ),
    new Promise<'still-pending'>((resolve) =>
      setTimeout(() => resolve('still-pending'), 200),
    ),
  ]);

  assert.ok(outcome instanceof CoagentError, `Docker 停止没有按预算收口：${String(outcome)}`);
  assert.equal(outcome.code, 'timeout');
  assert.equal(outcome.exitCode, 6);
});
