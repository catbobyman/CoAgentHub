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
let port: number;
let dataRoot: string;
let activeScenario: 'normal' | 'paged' | 'racy' | 'paused' = 'normal';
let racyRejectionReady = false;
let lastInvocationCwd: string | null = null;

const conversationId = 'cnv_rejected_do';
const task = {
  id: 'tsk_rejected_do',
  title: '危险发布',
  status: 'assigned',
  dir: path.join(os.tmpdir(), 'coagent-fake-task'),
  delegatedBy: 'human',
  assigneeAgentId: 'agt_worker',
  teamId: null,
  projectId: null,
  requiresHumanAcceptance: false,
  resultStatus: null,
  resultSummary: null,
  revisionCount: 0,
  lastNote: null,
  chainDepth: 0,
  noProgressCount: 0,
  createdAt: new Date(0).toISOString(),
  updatedAt: new Date(0).toISOString(),
};

function rejectionEvent(seq = 11) {
  return {
    seq,
    id: 'evt_approval_decided',
    ts: new Date(0).toISOString(),
    type: 'approval.request.decided',
    actor: 'human',
    teamId: null,
    projectId: null,
    taskId: null,
    conversationId,
    agentId: 'agt_worker',
    payload: {
      targetEventId: 'evt_approval_requested',
      outcome: 'rejected',
      note: '先不要执行这一步',
      agentName: 'worker',
      toolName: 'Bash',
      sourceTaskId: task.id,
      sourceMessageSeq: 7,
    },
    idempotencyKey: null,
  };
}

function noiseEvent(seq: number) {
  return {
    seq,
    id: `evt_noise_${seq}`,
    ts: new Date(0).toISOString(),
    type: 'agent.message.text',
    actor: 'agent:agt_worker',
    teamId: null,
    projectId: null,
    taskId: task.id,
    conversationId,
    agentId: 'agt_worker',
    payload: { text: `进度 ${seq}` },
    idempotencyKey: null,
  };
}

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
  dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent-do-rejected-'));
  server = http.createServer((request, response) => {
    response.setHeader('content-type', 'application/json');
    if (request.url === '/api/health') {
      response.end(
        JSON.stringify({ status: 'ok', version: 'test', pid: process.pid, uptimeSec: 0 }),
      );
      return;
    }
    if (request.method === 'POST' && request.url === '/api/work') {
      const chunks: Buffer[] = [];
      request.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
      request.on('end', () => {
        const input = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
          request: string;
          cwd?: string;
        };
        lastInvocationCwd = input.cwd ?? null;
        activeScenario = input.request.includes('paged')
          ? 'paged'
          : input.request.includes('racy')
            ? 'racy'
            : input.request.includes('paused')
              ? 'paused'
              : 'normal';
        racyRejectionReady = false;
        const responseTask =
          activeScenario === 'paged' || activeScenario === 'racy'
            ? { ...task, status: 'submitted' }
            : task;
        response.end(
          JSON.stringify({
            conversation: { id: conversationId, title: '危险发布' },
            task: input.request.includes('manager') ? null : responseTask,
            routing: {
              mode: input.request.includes('manager') ? 'manager' : 'direct',
              agentId: 'agt_worker',
              agentName: 'worker',
              reason: '测试路由',
            },
          }),
        );
      });
      return;
    }
    if (
      request.method === 'GET' &&
      request.url?.startsWith(`/api/conversations/${conversationId}/events`)
    ) {
      const since = Number(new URL(request.url, 'http://localhost').searchParams.get('since') ?? '0');
      const events =
        activeScenario === 'paused'
          ? []
          : activeScenario === 'paged'
          ? since < 1000
            ? Array.from({ length: 1000 }, (_, index) => noiseEvent(index + 1))
            : [rejectionEvent(1001)]
          : activeScenario === 'racy'
            ? racyRejectionReady
              ? [rejectionEvent()]
              : []
            : [rejectionEvent()];
      response.end(JSON.stringify({ events }));
      return;
    }
    if (request.method === 'GET' && request.url === `/api/tasks/${task.id}`) {
      if (activeScenario === 'racy') racyRejectionReady = true;
      response.end(
        JSON.stringify(
          activeScenario === 'paused'
            ? { ...task, status: 'paused' }
            : activeScenario === 'normal'
              ? task
              : { ...task, status: 'submitted' },
        ),
      );
      return;
    }
    if (request.method === 'GET' && request.url === `/api/conversations/${conversationId}`) {
      response.end(
        JSON.stringify({
          id: conversationId,
          title: '危险发布',
          participants: ['human', 'agent:agt_worker'],
          links: [],
        }),
      );
      return;
    }
    response.statusCode = 404;
    response.end(JSON.stringify({ error: { code: 'not_found', message: request.url } }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  port = address.port;

  fs.writeFileSync(path.join(dataRoot, 'kernel-token'), `${'t'.repeat(43)}\n`, 'utf8');
  fs.writeFileSync(
    path.join(dataRoot, 'daemon.json'),
    JSON.stringify({
      pid: process.pid,
      host: '127.0.0.1',
      port,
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

describe('coagent do --wait 的审批拒绝退出码', () => {
  it('把 CLI 调用时的绝对 cwd 传给内核做 repos.yaml 路由', async () => {
    lastInvocationCwd = null;
    const result = await runCli([
      'do',
      'cwd route request',
      '--agent',
      'worker',
      '--direct',
      '--no-wait',
      '--no-daemon-start',
      '--json',
    ]);

    assert.equal(result.code, 0, result.stderr || result.stdout);
    assert.equal(lastInvocationCwd, fs.realpathSync(ROOT));
  });

  it('任务暂停时按 paused 终态收口，不误报为已提交', async () => {
    const result = await runCli([
      'do',
      'paused request',
      '--agent',
      'worker',
      '--direct',
      '--wait',
      '--timeout',
      '1',
      '--no-daemon-start',
    ]);

    assert.equal(result.code, 0, result.stderr || result.stdout);
    assert.match(result.stdout, /任务已暂停/);
    assert.doesNotMatch(result.stdout, /任务已提交/);
  });

  for (const [label, request, extra] of [
    ['任务已直接物化', 'direct request', ['--agent', 'worker', '--direct']],
    ['Manager 尚未物化任务', 'manager request', []],
  ] as const) {
    it(`${label}时，当前会话的拒绝立即以结构化结果 + exit 5 收口`, async () => {
      const result = await runCli([
        'do',
        request,
        ...extra,
        '--wait',
        '--timeout',
        '5',
        '--no-daemon-start',
        '--json',
      ]);

      assert.equal(result.code, 5, result.stderr || result.stdout);
      const body = JSON.parse(result.stdout) as {
        approval: { outcome: string; itemId: string; note: string; conversationId: string };
      };
      assert.deepEqual(body.approval, {
        outcome: 'rejected',
        itemId: 'evt_approval_requested',
        note: '先不要执行这一步',
        conversationId,
      });
      assert.ok(!result.stderr.includes('错误'), result.stderr);
    });
  }

  it('一页超过 1000 条事件时继续翻页，不因任务已 submitted 漏掉第 1001 条拒绝', async () => {
    const result = await runCli([
      'do',
      'paged direct request',
      '--agent',
      'worker',
      '--direct',
      '--wait',
      '--timeout',
      '5',
      '--no-daemon-start',
      '--json',
    ]);
    assert.equal(result.code, 5, result.stderr || result.stdout);
    assert.equal(JSON.parse(result.stdout).approval.itemId, 'evt_approval_requested');
  });

  it('先观察任务 settled、拒绝紧接着落库时，再读一次关联事件后才允许成功收口', async () => {
    const result = await runCli([
      'do',
      'racy direct request',
      '--agent',
      'worker',
      '--direct',
      '--wait',
      '--timeout',
      '5',
      '--no-daemon-start',
      '--json',
    ]);
    assert.equal(result.code, 5, result.stderr || result.stdout);
    assert.equal(JSON.parse(result.stdout).approval.itemId, 'evt_approval_requested');
  });
});
