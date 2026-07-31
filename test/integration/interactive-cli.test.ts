import assert from 'node:assert/strict';
import { execFile, spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { after, before, beforeEach, describe, it } from 'node:test';
import { cliEnv } from '../helpers/cli-env.js';
import { removeTempDir } from '../helpers/tmpdir.js';

const ROOT = path.resolve(fileURLToPath(import.meta.url), '../../..');
const CLI = path.join(ROOT, 'src', 'cli', 'index.ts');
const FORCE_TTY = path.join(ROOT, 'test', 'fixtures', 'force-tty.mjs');
const TOKEN = 't'.repeat(43);
const CONVERSATION_ID = 'cnv_interactive_one';

interface SeenRequest {
  method: string;
  url: string;
  body: Record<string, unknown> | null;
}

let server: http.Server;
let port: number;
let dataRoot: string;
let managerPresent = true;
let visibleTurn = 0;
let seen: SeenRequest[] = [];

function event(seq: number, actor: string, text: string) {
  return {
    seq,
    id: `evt_${seq}`,
    ts: new Date(seq * 1000).toISOString(),
    type: 'conversation.thread.message',
    actor,
    teamId: null,
    projectId: null,
    taskId: null,
    conversationId: CONVERSATION_ID,
    agentId: actor.startsWith('agent:') ? 'agt_manager' : null,
    payload: { text },
    idempotencyKey: null,
  };
}

const conversationEvents = [
  event(1, 'human', '第一问'),
  event(2, 'agent:agt_manager', '第一答复'),
  event(3, 'human', '第二问'),
  event(4, 'agent:agt_manager', '第二答复'),
];

async function readBody(request: http.IncomingMessage): Promise<Record<string, unknown> | null> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(Buffer.from(chunk));
  if (chunks.length === 0) return null;
  return JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
}

function statusPayload() {
  return {
    daemon: {
      status: 'running',
      version: 'test',
      pid: process.pid,
      uptimeSec: 1,
      startedAt: new Date(0).toISOString(),
    },
    events: { latestSeq: visibleTurn * 2 },
    subscribers: { websocket: 0 },
    tasks: { total: 0, byStatus: {}, inbox: 0 },
    projects: { total: 0, byStatus: {} },
    manager: managerPresent
      ? {
          present: true,
          id: 'agt_manager',
          name: 'manager',
          vendor: 'claude-code',
          state: 'running',
        }
      : { present: false },
  };
}

function writeDaemonState(): void {
  fs.writeFileSync(path.join(dataRoot, 'kernel-token'), `${TOKEN}\n`, 'utf8');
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
}

function childEnv(): Record<string, string | undefined> {
  return cliEnv({ dataRoot, pgUrl: 'postgresql://test' });
}

function runNonInteractive(args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile(
      process.execPath,
      ['--import', 'tsx', CLI, ...args],
      {
        cwd: ROOT,
        encoding: 'utf8',
        windowsHide: true,
        timeout: 10_000,
        env: childEnv(),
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

function spawnInteractive(): {
  child: ChildProcessWithoutNullStreams;
  stdout: () => string;
  stderr: () => string;
} {
  const child = spawn(
    process.execPath,
    ['--import', 'tsx', '--import', pathToFileURL(FORCE_TTY).href, CLI],
    { cwd: ROOT, windowsHide: true, env: childEnv(), stdio: 'pipe' },
  );
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk) => (stdout += String(chunk)));
  child.stderr.on('data', (chunk) => (stderr += String(chunk)));
  return { child, stdout: () => stdout, stderr: () => stderr };
}

function waitForText(
  child: ChildProcessWithoutNullStreams,
  read: () => string,
  expected: string,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const deadline = setTimeout(() => {
      cleanup();
      reject(new Error(`等待子进程输出超时：${expected}\n当前输出：\n${read()}`));
    }, 5_000);
    const inspect = () => {
      if (!read().includes(expected)) return;
      cleanup();
      resolve();
    };
    const exited = (code: number | null) => {
      cleanup();
      reject(new Error(`子进程在输出 ${expected} 前退出（${code}）：\n${read()}`));
    };
    const cleanup = () => {
      clearTimeout(deadline);
      child.stdout.off('data', inspect);
      child.off('exit', exited);
    };
    child.stdout.on('data', inspect);
    child.on('exit', exited);
    inspect();
  });
}

function waitForExit(child: ChildProcessWithoutNullStreams): Promise<number | null> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error('交互 CLI 退出超时'));
    }, 5_000);
    child.once('error', reject);
    child.once('exit', (code) => {
      clearTimeout(timer);
      resolve(code);
    });
  });
}

before(async () => {
  server = http.createServer(async (request, response) => {
    response.setHeader('content-type', 'application/json');
    if (request.url === '/api/health') {
      response.end(
        JSON.stringify({ status: 'ok', version: 'test', pid: process.pid, uptimeSec: 1 }),
      );
      return;
    }
    if (request.method === 'GET' && request.url === '/api/status') {
      response.end(JSON.stringify(statusPayload()));
      return;
    }
    if (request.method === 'POST' && request.url === '/api/work') {
      const body = await readBody(request);
      seen.push({ method: 'POST', url: request.url, body });
      visibleTurn = 1;
      response.statusCode = 201;
      response.end(
        JSON.stringify({
          conversation: { id: CONVERSATION_ID, title: '第一问' },
          task: null,
          routing: {
            mode: 'manager',
            agentId: 'agt_manager',
            agentName: 'manager',
            reason: 'Workspace Manager',
          },
        }),
      );
      return;
    }
    if (
      request.method === 'POST' &&
      request.url === `/api/conversations/${CONVERSATION_ID}/messages`
    ) {
      const body = await readBody(request);
      seen.push({ method: 'POST', url: request.url, body });
      visibleTurn = 2;
      response.statusCode = 202;
      response.end(
        JSON.stringify({
          conversationId: CONVERSATION_ID,
          eventId: 'evt_human_2',
          deliveredTo: ['agt_manager'],
        }),
      );
      return;
    }
    if (
      request.method === 'GET' &&
      request.url?.startsWith(`/api/conversations/${CONVERSATION_ID}/events`)
    ) {
      const url = new URL(request.url, `http://127.0.0.1:${port}`);
      const since = Number(url.searchParams.get('since') ?? '0');
      const events = conversationEvents.filter(
        (item) => item.seq > since && item.seq <= visibleTurn * 2,
      );
      response.end(JSON.stringify({ conversationId: CONVERSATION_ID, events, count: events.length }));
      return;
    }
    response.statusCode = 404;
    response.end(
      JSON.stringify({ error: { code: 'not_found', message: String(request.url) } }),
    );
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  port = address.port;
});

after(async () => {
  await new Promise<void>((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
  });
});

beforeEach(() => {
  dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent-interactive-cli-'));
  writeDaemonState();
  managerPresent = true;
  visibleTurn = 0;
  seen = [];
});

describe('裸 coagent 的轻量 Manager 对话（SPEC §13）', () => {
  it('首行经 /api/work 建会话，后续行始终写回同一会话，且只渲染 Manager 新回复', async () => {
    const run = spawnInteractive();
    try {
      await waitForText(run.child, run.stdout, '你> ');
      run.child.stdin.write('第一问\n');
      await waitForText(run.child, run.stdout, 'Manager：第一答复');
      run.child.stdin.write('第二问\n');
      await waitForText(run.child, run.stdout, 'Manager：第二答复');
      run.child.stdin.write('/exit\n');
      run.child.stdin.end();
      assert.equal(await waitForExit(run.child), 0);

      assert.deepEqual(seen, [
        {
          method: 'POST',
          url: '/api/work',
          body: { request: '第一问', requireManager: true, cwd: fs.realpathSync(ROOT) },
        },
        {
          method: 'POST',
          url: `/api/conversations/${CONVERSATION_ID}/messages`,
          body: { text: '第二问' },
        },
      ]);
      assert.equal(run.stdout().match(/Manager：第一答复/g)?.length, 1);
      assert.equal(run.stdout().match(/Manager：第二答复/g)?.length, 1);
      assert.ok(!run.stdout().includes('Manager：第一问'), '人的消息不得当成 Manager 回复回显');
      assert.ok(!run.stdout().includes('Manager：第二问'), '人的消息不得当成 Manager 回复回显');
      assert.match(run.stdout(), /CoAgenthub 工作台/);
      assert.ok(!run.stdout().includes('路由：'), '进度不得混进 stdout');
      assert.match(run.stderr(), /路由：交给 Manager manager/);
      assert.ok(!run.stderr().includes('第一答复'), 'Manager 的结果文本不得混进 stderr');
    } finally {
      if (run.child.exitCode === null) run.child.kill();
      removeTempDir(dataRoot);
    }
  });

  it('stdin/stdout 不是 TTY 时只输出工作台摘要，不等待输入也不创建会话', async () => {
    const startedAt = Date.now();
    try {
      const result = await runNonInteractive([]);
      assert.equal(result.code, 0, result.stderr);
      assert.ok(Date.now() - startedAt < 5_000, '非 TTY 裸命令不应等待 stdin');
      assert.match(result.stdout, /CoAgenthub 工作台/);
      assert.equal(result.stderr, '');
      assert.deepEqual(seen, []);
    } finally {
      removeTempDir(dataRoot);
    }
  });

  it('Ctrl-D 在首行前结束 stdin 时直接退出，不创建空会话', async () => {
    const run = spawnInteractive();
    try {
      await waitForText(run.child, run.stdout, '你> ');
      run.child.stdin.end();
      assert.equal(await waitForExit(run.child), 0);
      assert.deepEqual(seen, []);
    } finally {
      if (run.child.exitCode === null) run.child.kill();
      removeTempDir(dataRoot);
    }
  });

  it('机器输出模式不进入对话；没有 Manager 时 TTY 摘要给出 init 指引并直接退出', async () => {
    try {
      for (const args of [['--json'], ['--jsonl'], ['--quiet']]) {
        const result = await runNonInteractive(args);
        assert.equal(result.code, 0, `${args.join(' ')}: ${result.stderr}`);
        assert.equal(result.stderr, '');
        if (args[0] === '--quiet') assert.equal(result.stdout, '');
        else assert.doesNotThrow(() => JSON.parse(result.stdout));
      }
      assert.deepEqual(seen, []);

      managerPresent = false;
      const run = spawnInteractive();
      try {
        assert.equal(await waitForExit(run.child), 0);
        assert.match(run.stdout(), /Manager\s+未创建（coagent manager init）/);
        assert.match(`${run.stdout()}\n${run.stderr()}`, /coagent manager init/);
        assert.ok(!run.stdout().includes('你> '));
        assert.deepEqual(seen, []);
      } finally {
        if (run.child.exitCode === null) run.child.kill();
      }
    } finally {
      removeTempDir(dataRoot);
    }
  });
});
