import { execFile } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { it } from 'node:test';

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

it('CLI 的明显非法目标、参数与类型引用在连接守护进程前以 exit 2 拒绝', async () => {
  const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent-local-validation-'));
  let requestCount = 0;
  const server = http.createServer((_request, response) => {
    requestCount += 1;
    response.setHeader('content-type', 'application/json');
    response.end(JSON.stringify({ status: 'ok', version: 'test', pid: process.pid, uptimeSec: 0 }));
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
    for (const args of [
      ['manager', 'init', '--vendor', 'unsupported'],
      ['agent', 'create', 'demo', '--vendor', 'unsupported'],
      ['agent', 'create', 'demo', '--role', 'unsupported'],
      ['agent', 'list', '--state', 'unsupported'],
      ['agent', 'list', '--role', 'unsupported'],
      ['agent', 'list', '--vendor', 'unsupported'],
      ['project', 'list', '--status', 'unsupported'],
      ['task', 'list', '--status', 'unsupported'],
      ['task', 'list', '--order', 'unsupported'],
      ['space', 'list', '--kind', 'unsupported'],
      ['space', 'list', '--status', 'unsupported'],
      ['say', 'project:prj_1', 'hello'],
      ['say', 'conversation:cnv_1', 'hello', '--interrupt'],
      ['say', 'team:core', 'hello', '--interrupt'],
      ['say', 'agent:worker', 'hello', '--mention', 'reviewer'],
      ['say', 'task:tsk_1', 'hello', '--coordinator'],
      ['say', 'team:core', 'hello', '--mention', 'reviewer', '--coordinator'],
      ['say', 'team:core', 'hello', '--mention', 'project:wrong'],
      ['watch', 'repository:rep_1'],
      ['watch', 'agent:worker', '--since', '-1'],
      ['watch', 'agent:worker', '--max-events', '0'],
      ['agent', 'show', 'project:wrong'],
      ['agent', 'logs', 'project:wrong'],
      ['agent', 'sleep', 'project:wrong'],
      ['agent', 'wake', 'project:wrong'],
      ['agent', 'disable', 'project:wrong'],
      ['agent', 'enable', 'project:wrong'],
      ['project', 'show', 'agent:wrong'],
      ['project', 'pause', 'agent:wrong'],
      ['project', 'resume', 'agent:wrong'],
      ['project', 'archive', 'agent:wrong'],
      ['project', 'complete', 'agent:wrong'],
      ['team', 'show', 'agent:wrong'],
      ['team', 'add', 'agent:wrong', 'dev'],
      ['team', 'remove', 'agent:wrong', 'dev'],
      ['team', 'spawn', 'agent:wrong', 'dev'],
      ['team', 'spawn', 'coding', 'dev', '--project', 'agent:wrong'],
      ['space', 'create', 'demo', '--agent', 'project:wrong'],
      ['space', 'list', '--member', 'project:wrong'],
      ['space', 'show', 'agent:wrong'],
      ['space', 'add', 'agent:wrong', 'human'],
      ['space', 'add', 'space:spc_x', 'project:wrong'],
      ['space', 'remove', 'agent:wrong', 'human'],
      ['space', 'remove', 'space:spc_x', 'project:wrong'],
      ['space', 'freeze', 'agent:wrong'],
      ['space', 'unfreeze', 'agent:wrong'],
      ['space', 'reach', 'project:wrong', 'human'],
      ['space', 'reach', 'human', 'project:wrong'],
      ['do', 'demo', '--agent', 'project:wrong'],
      ['do', 'demo', '--project', 'agent:wrong'],
      ['do', 'demo', '--team', 'agent:wrong'],
      ['task', 'list', '--agent', 'project:wrong'],
      ['task', 'list', '--project', 'agent:wrong'],
      ['task', 'list', '--delegated-by', 'project:wrong'],
      ['task', 'create', '', '--spec', 'body'],
      ['task', 'create', '   ', '--spec', 'body'],
      ['task', 'create', 'demo', '--spec', ''],
      ['task', 'create', 'demo', '--spec', '   '],
      ['task', 'create', 'demo', '--spec', 'body', '--project', 'agent:wrong'],
      ['task', 'create', 'demo', '--spec', 'body', '--team', 'agent:wrong'],
      ['task', 'assign', 'task:tsk_x', '--agent', 'project:wrong'],
      ['task', 'reassign', 'task:tsk_x', '--agent', 'project:wrong'],
      ['inbox', 'show', 'project:wrong'],
      ['inbox', 'approve', 'project:wrong'],
      ['inbox', 'reject', 'project:wrong', '--reason', 'wrong target type'],
    ]) {
      requestCount = 0;
      const result = await runCli([...args, '--no-daemon-start', '--json'], dataRoot);
      assert.equal(result.code, 2, `${args.join(' ')}: ${result.stderr || result.stdout}`);
      assert.equal(requestCount, 0, `${args.join(' ')} 不应探测或访问守护进程`);
      assert.equal((JSON.parse(result.stdout) as { error: { code: string } }).error.code, 'invalid_request');
    }

    requestCount = 0;
    const bareOperand = await runCli(
      ['--no-daemon-start', '--json', '--', '--bogus'],
      dataRoot,
    );
    assert.equal(bareOperand.code, 2, bareOperand.stderr || bareOperand.stdout);
    assert.equal(requestCount, 0, '裸 coagent 的 terminator 后残留参数不应探测或访问守护进程');
    assert.equal(
      (JSON.parse(bareOperand.stdout) as { error: { code: string } }).error.code,
      'invalid_request',
    );
  } finally {
    await new Promise<void>((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    });
  }
});
