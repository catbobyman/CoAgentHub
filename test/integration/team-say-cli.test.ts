import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { removeTempDir } from '../helpers/tmpdir.js';

const ROOT = path.resolve(fileURLToPath(import.meta.url), '../../..');
const CLI = path.join(ROOT, 'src', 'cli', 'index.ts');

interface CliResult {
  code: number;
  stdout: string;
  stderr: string;
}

interface SeenRequest {
  method: string;
  url: string;
  body: Record<string, unknown>;
}

const publishResponse = {
  team: 'core',
  eventId: 'evt_publish',
  mode: 'publish',
  deliveredTo: [],
  undelivered: [],
};

let dataRoot: string;
let server: http.Server;
const seen: SeenRequest[] = [];

function runCli(args: string[]): Promise<CliResult> {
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

async function readJson(request: http.IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(Buffer.from(chunk));
  return JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
}

before(async () => {
  dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent-team-say-cli-'));
  server = http.createServer(async (request, response) => {
    response.setHeader('content-type', 'application/json');
    if (request.method === 'GET' && request.url === '/api/health') {
      response.end(
        JSON.stringify({ status: 'ok', version: 'test', pid: process.pid, uptimeSec: 0 }),
      );
      return;
    }

    if (request.method === 'POST' && request.url === '/api/teams/core/messages') {
      const body = await readJson(request);
      seen.push({ method: request.method, url: request.url, body });
      if (body.mention !== undefined) {
        response.end(
          JSON.stringify({
            team: 'core',
            eventId: 'evt_mention',
            mode: 'mention',
            deliveredTo: ['agt_reviewer'],
            undelivered: [],
            recipient: 'agt_reviewer',
          }),
        );
        return;
      }
      if (body.coordinator === true) {
        response.end(
          JSON.stringify({
            team: 'core',
            eventId: 'evt_coordinator',
            mode: 'coordinator',
            deliveredTo: [],
            undelivered: [{ agentId: 'agt_manager', reason: 'Agent 已停用' }],
            recipient: 'agt_manager',
            resolution: 'team_has_no_leader_fallback_manager',
          }),
        );
        return;
      }
      response.end(JSON.stringify(publishResponse));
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

describe('coagent say team:<name>', () => {
  it('publishes without waking anyone and preserves the API response in JSON mode', async () => {
    const result = await runCli(['say', 'team:core', '周知：今晚发布', '--json', '--no-daemon-start']);

    assert.equal(result.code, 0, result.stderr || result.stdout);
    assert.deepEqual(JSON.parse(result.stdout), publishResponse);
    assert.deepEqual(seen.at(-1), {
      method: 'POST',
      url: '/api/teams/core/messages',
      body: { text: '周知：今晚发布' },
    });
  });

  it('mentions one member and reports successful targeted delivery', async () => {
    const result = await runCli([
      'say',
      'team:core',
      '请复核',
      '--mention',
      'agent:reviewer',
      '--no-daemon-start',
    ]);

    assert.equal(result.code, 0, result.stderr || result.stdout);
    assert.match(result.stdout, /已定向投递并唤醒：agt_reviewer/);
    assert.deepEqual(seen.at(-1)?.body, { text: '请复核', mention: 'reviewer' });
  });

  it('asks the coordinator and prints every undelivered reason', async () => {
    const result = await runCli([
      'say',
      'team:core',
      '请安排人处理',
      '--coordinator',
      '--no-daemon-start',
    ]);

    assert.equal(result.code, 0, result.stderr || result.stdout);
    assert.match(result.stdout, /本条未能唤醒目标 Agent/);
    assert.match(result.stdout, /agt_manager 没收到：Agent 已停用/);
    assert.deepEqual(seen.at(-1)?.body, { text: '请安排人处理', coordinator: true });
  });
});
