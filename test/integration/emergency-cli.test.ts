import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, before, describe, it } from 'node:test';
import { removeTempDir } from '../helpers/tmpdir.js';

const ROOT = path.resolve(fileURLToPath(import.meta.url), '../../..');
const CLI = path.join(ROOT, 'src', 'cli', 'index.ts');

let server: http.Server;
let dataRoot: string;
let requests: Array<Record<string, unknown>>;

function runCli(args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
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
        },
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

before(async () => {
  dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent-emergency-cli-'));
  requests = [];
  server = http.createServer((request, response) => {
    response.setHeader('content-type', 'application/json');
    if (request.url === '/api/health') {
      response.end(
        JSON.stringify({ status: 'ok', version: 'test', pid: process.pid, uptimeSec: 0 }),
      );
      return;
    }
    if (request.method === 'POST' && request.url === '/api/emergency-stop') {
      const chunks: Buffer[] = [];
      request.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
      request.on('end', () => {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
        requests.push(body);
        response.end(
          JSON.stringify({
            target: body.all === true ? { type: 'all' } : { type: 'task', ref: 'tsk_one' },
            actor: 'human',
            reason: body.reason ?? null,
            pausedTaskIds: ['tsk_one'],
            stoppedAgentIds: ['agt_one'],
            counts: { pausedTasks: 1, stoppedAgents: 1 },
          }),
        );
      });
      return;
    }
    response.statusCode = 404;
    response.end(JSON.stringify({ error: { code: 'not_found', message: request.url } }));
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
});

after(async () => {
  await new Promise<void>((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
  });
  removeTempDir(dataRoot);
});

describe('coagent emergency-stop', () => {
  it('type:id 目标原样提交，并输出结构化汇总', async () => {
    const result = await runCli([
      'emergency-stop',
      'task:tsk_one',
      '--reason',
      'operator stop',
      '--no-daemon-start',
      '--json',
    ]);

    assert.equal(result.code, 0, result.stderr || result.stdout);
    assert.deepEqual(requests.at(-1), {
      target: 'task:tsk_one',
      reason: 'operator stop',
    });
    const body = JSON.parse(result.stdout) as {
      counts: { pausedTasks: number; stoppedAgents: number };
    };
    assert.deepEqual(body.counts, { pausedTasks: 1, stoppedAgents: 1 });
  });

  it('--all 只有和显式 --yes 成对时才提交', async () => {
    const beforeCount = requests.length;
    for (const args of [
      ['emergency-stop', '--all', '--no-daemon-start', '--json'],
      ['emergency-stop', 'task:tsk_one', '--yes', '--no-daemon-start', '--json'],
      [
        'emergency-stop',
        'task:tsk_one',
        '--all',
        '--yes',
        '--no-daemon-start',
        '--json',
      ],
    ]) {
      const result = await runCli(args);
      assert.equal(result.code, 2, `${args.join(' ')}\n${result.stderr || result.stdout}`);
      assert.equal(result.stderr, '');
      assert.equal(
        (JSON.parse(result.stdout) as { error: { code: string } }).error.code,
        'invalid_request',
      );
    }
    assert.equal(requests.length, beforeCount);

    const confirmed = await runCli([
      '--yes',
      'emergency-stop',
      '--all',
      '--reason',
      'host emergency',
      '--no-daemon-start',
      '--json',
    ]);
    assert.equal(confirmed.code, 0, confirmed.stderr || confirmed.stdout);
    assert.deepEqual(requests.at(-1), { all: true, reason: 'host emergency' });
  });

  it('拒绝无类型、空引用和不属于急停面的目标，且不发请求', async () => {
    const beforeCount = requests.length;
    for (const target of [
      'tsk_one',
      'task:',
      'conversation:cnv_one',
      'space:spc_one',
    ]) {
      const result = await runCli([
        'emergency-stop',
        target,
        '--no-daemon-start',
        '--json',
      ]);
      assert.equal(result.code, 2, `${target}\n${result.stderr || result.stdout}`);
      assert.equal(result.stderr, '');
      assert.equal(
        (JSON.parse(result.stdout) as { error: { code: string } }).error.code,
        'invalid_request',
      );
    }
    assert.equal(requests.length, beforeCount);
  });
});
