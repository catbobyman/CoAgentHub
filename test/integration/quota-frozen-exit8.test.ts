import { execFile } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { it } from 'node:test';

/**
 * quota_frozen 的退出码链路（11 号票；SPEC §10、§13）：
 *
 *   内核抛 CoagentError('quota_frozen')
 *   → REST 423 + {error:{code:'quota_frozen'}}（errors.ts 已登记 423/8）
 *   → api-client 还原成同一个 CoagentError
 *   → CLI 退出码 8，stderr 出中文说明
 *
 * daemon 是假的（http.Server 直接回 423）——这条链路验的是"错误码原样穿过
 * HTTP 抵达退出码"，不是内核本身；内核侧的冻结闸见 quota-dispatch-gate.test.ts。
 */

const ROOT = path.resolve(fileURLToPath(import.meta.url), '../../..');
const CLI = path.join(ROOT, 'src', 'cli', 'index.ts');

const FROZEN_MESSAGE = '厂商 claude-code 的额度池处于冻结态（five_hour），派单已暂停。';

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

it('daemon 回 423 quota_frozen 时 CLI 以退出码 8 拒绝，stderr 带冻结说明', async () => {
  const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent-quota-frozen-cli-'));
  const server = http.createServer((request, response) => {
    response.setHeader('content-type', 'application/json');
    if (request.url === '/api/health') {
      response.end(JSON.stringify({ status: 'ok', version: 'test', pid: process.pid, uptimeSec: 0 }));
      return;
    }
    if (request.method === 'POST' && request.url === '/api/work') {
      response.statusCode = 423;
      response.end(
        JSON.stringify({
          error: {
            code: 'quota_frozen',
            message: FROZEN_MESSAGE,
            details: { vendor: 'claude-code', reason: 'five_hour', resetAtEpochSec: 1_900_000_000 },
          },
        }),
      );
      return;
    }
    response.statusCode = 404;
    response.end(JSON.stringify({ error: { code: 'not_found', message: '假 daemon：未知端点' } }));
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
    // 人类可读形态：退出码 8 + stderr 中文说明
    const human = await runCli(['do', '写一份 X 调研报告', '--direct', '--no-daemon-start'], dataRoot);
    assert.equal(human.code, 8, human.stderr || human.stdout);
    assert.match(human.stderr, /冻结/);
    assert.match(human.stderr, /claude-code/);

    // 机器可读形态：退出码同为 8，stdout 是结构化错误
    const scripted = await runCli(
      ['do', '写一份 X 调研报告', '--direct', '--no-daemon-start', '--json'],
      dataRoot,
    );
    assert.equal(scripted.code, 8, scripted.stderr || scripted.stdout);
    const payload = JSON.parse(scripted.stdout) as { error: { code: string; details?: { vendor?: string } } };
    assert.equal(payload.error.code, 'quota_frozen');
    assert.equal(payload.error.details?.vendor, 'claude-code');
  } finally {
    await new Promise<void>((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    });
  }
});
