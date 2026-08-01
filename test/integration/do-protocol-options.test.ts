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
let workRequests: Array<Record<string, unknown>>;
let teamSpawnRequests: Array<Record<string, unknown>>;
let taskListQueries: URLSearchParams[];
let slowBudgetMode: boolean;
let conversationDetailRequests: number;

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
  dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent-do-protocol-'));
  workRequests = [];
  teamSpawnRequests = [];
  taskListQueries = [];
  slowBudgetMode = false;
  conversationDetailRequests = 0;
  server = http.createServer((request, response) => {
    response.setHeader('content-type', 'application/json');
    if (request.url === '/api/health') {
      const reply = () => response.end(
        JSON.stringify({ status: 'ok', version: 'test', pid: process.pid, uptimeSec: 0 }),
      );
      // 延时要远小于下面的 --timeout 总预算，又远大于本机往返开销：
      // 太小会让"探测后还剩多少预算"变成毫秒级硬币（Windows 上 localhost 往返
      // 开销抖动可达几十毫秒），太大则整条用例变慢。700ms / 1.2s 留约 500ms 余量。
      if (slowBudgetMode) setTimeout(reply, 700);
      else reply();
      return;
    }
    if (request.method === 'POST' && request.url === '/api/work') {
      const chunks: Buffer[] = [];
      request.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
      request.on('end', () => {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
        workRequests.push(body);
        const reply = () => response.end(
          JSON.stringify({
            conversation: { id: 'cnv_protocol', title: String(body.request) },
            task: null,
            routing: {
              mode: 'manager',
              agentId: 'agt_manager',
              agentName: 'manager',
              reason: '测试路由',
            },
          }),
        );
        // 与 /api/health 的延时同理由：要比"探测后剩余的预算"长，让 /api/work 必然
        // 在等响应时撞上总 deadline，又不能短到探测前就把自己耗完。
        if (body.request === 'total-budget') setTimeout(reply, 700);
        else reply();
      });
      return;
    }
    if (request.method === 'POST' && request.url === '/api/teams/coding/instantiate') {
      const chunks: Buffer[] = [];
      request.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
      request.on('end', () => {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
        teamSpawnRequests.push(body);
        response.end(
          JSON.stringify({
            agent: {
              id: 'agt_spawned',
              name: 'coding-dev',
              vendor: 'codex',
              role: 'worker',
              state: 'sleeping',
              cwd: String(body.cwd),
            },
            team: 'coding',
            member: 'dev',
            promptFile: 'prompts/dev.md',
          }),
        );
      });
      return;
    }
    if (request.method === 'GET' && request.url?.startsWith('/api/projects/')) {
      const ref = decodeURIComponent(request.url.slice('/api/projects/'.length));
      const id = ref === 'release' ? 'prj_release' : ref;
      response.end(JSON.stringify({ id, name: ref }));
      return;
    }
    if (request.method === 'GET' && request.url?.startsWith('/api/agents/')) {
      const ref = decodeURIComponent(request.url.slice('/api/agents/'.length));
      const id = ref === 'worker' ? 'agt_worker' : ref;
      response.end(JSON.stringify({ id, name: ref }));
      return;
    }
    if (request.method === 'GET' && request.url?.startsWith('/api/tasks?')) {
      taskListQueries.push(new URL(request.url, 'http://localhost').searchParams);
      response.end(JSON.stringify({ tasks: [], nextCursor: null }));
      return;
    }
    if (
      request.method === 'GET' &&
      request.url?.startsWith('/api/conversations/cnv_protocol/events')
    ) {
      response.end(JSON.stringify({ events: [] }));
      return;
    }
    if (request.method === 'GET' && request.url === '/api/conversations/cnv_protocol') {
      conversationDetailRequests += 1;
      response.end(
        JSON.stringify({
          id: 'cnv_protocol',
          title: '协议测试',
          participants: ['human', 'agent:agt_manager'],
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

describe('统一脚本协议上下文选项', () => {
  it('--no-wait 明确选择派完即返，且 project/team 在根位置与命令位置语义一致', async () => {
    const beforeCount = workRequests.length;
    const rootPosition = await runCli([
      '--project',
      'project:prj_root',
      '--team',
      'team:team_root',
      '--no-wait',
      'do',
      'root-position',
      '--agent',
      'agent:worker',
      '--no-daemon-start',
      '--json',
    ]);
    const leafPosition = await runCli([
      'do',
      'leaf-position',
      '--project',
      'project:prj_leaf',
      '--team',
      'team_leaf',
      '--no-wait',
      '--no-daemon-start',
      '--json',
    ]);

    assert.equal(rootPosition.code, 0, rootPosition.stderr || rootPosition.stdout);
    assert.equal(leafPosition.code, 0, leafPosition.stderr || leafPosition.stdout);
    assert.equal(workRequests.length, beforeCount + 2);
    assert.deepEqual(workRequests.slice(-2), [
      {
        request: 'root-position',
        cwd: fs.realpathSync(ROOT),
        agent: 'worker',
        projectId: 'prj_root',
        teamId: 'team_root',
      },
      {
        request: 'leaf-position',
        cwd: fs.realpathSync(ROOT),
        projectId: 'prj_leaf',
        teamId: 'team_leaf',
      },
    ]);
  });

  it('互斥的等待选项与无关的 --yes 都以 usage exit 2 拒绝，且不发请求', async () => {
    const beforeCount = workRequests.length;
    for (const args of [
      ['do', 'conflict', '--wait', '--no-wait', '--no-daemon-start', '--json'],
      ['do', 'conflict', '--wait', '--detach', '--no-daemon-start', '--json'],
      ['status', '--yes', '--no-daemon-start', '--json'],
    ]) {
      const result = await runCli(args);
      assert.equal(result.code, 2, `${args.join(' ')}\n${result.stderr || result.stdout}`);
      assert.equal(result.stderr, '');
      assert.equal(
        (JSON.parse(result.stdout) as { error: { code: string } }).error.code,
        'invalid_request',
      );
    }
    assert.equal(workRequests.length, beforeCount);
  });

  it('Manager 在 --wait 时未物化任务，按稳定 timeout exit 6 收口', async () => {
    for (const args of [
      ['do', 'leaf-timeout', '--wait', '--timeout', '0.05', '--no-daemon-start', '--json'],
      [
        '--wait',
        '--timeout',
        '0.05',
        'do',
        'root-timeout',
        '--no-daemon-start',
        '--json',
      ],
    ]) {
      const result = await runCli(args);
      assert.equal(result.code, 6, `${args.join(' ')}\n${result.stderr || result.stdout}`);
      assert.equal(result.stderr, '');
      const payload = JSON.parse(result.stdout) as { error: { code: string; details?: unknown } };
      assert.equal(payload.error.code, 'timeout');
    }
  });

  it('do --wait 的 daemon 探测、创建工作与轮询共享一份总预算', async () => {
    slowBudgetMode = true;
    conversationDetailRequests = 0;
    try {
      const result = await runCli([
        'do',
        'total-budget',
        '--wait',
        '--timeout',
        // 总预算必须大于 /api/health 的 700ms 慢探测（否则到不了 /api/work），
        // 又小于 探测+慢响应 的 1400ms（否则等不到超时就拿到了结果）；
        // 1.2s 让两个断言各自有约 500ms 的抗抖动余量。
        '1.2',
        '--no-daemon-start',
        '--json',
      ]);
      assert.equal(result.code, 6, result.stderr || result.stdout);
      assert.equal(
        (JSON.parse(result.stdout) as { error: { code: string } }).error.code,
        'timeout',
      );
      assert.ok(
        workRequests.some((request) => request.request === 'total-budget'),
        '探测完成后应进入 /api/work，才能验证两阶段共享预算',
      );
      assert.equal(
        conversationDetailRequests,
        0,
        '创建阶段耗尽预算后不得再给 Manager 轮询发一份新预算',
      );
    } finally {
      slowBudgetMode = false;
    }
  });

  it('既有 team spawn 也能从根或叶位置读取 --project，且正确剥离类型前缀', async () => {
    for (const args of [
      [
        '--project',
        'project:prj_root',
        'team',
        'spawn',
        'coding',
        'dev',
        '--cwd',
        dataRoot,
        '--no-start',
        '--no-daemon-start',
        '--json',
      ],
      [
        'team',
        'spawn',
        'coding',
        'dev',
        '--project',
        'project:prj_leaf',
        '--cwd',
        dataRoot,
        '--no-start',
        '--no-daemon-start',
        '--json',
      ],
    ]) {
      const result = await runCli(args);
      assert.equal(result.code, 0, `${args.join(' ')}\n${result.stderr || result.stdout}`);
    }
    assert.deepEqual(
      teamSpawnRequests.slice(-2).map((request) => request.projectId),
      ['prj_root', 'prj_leaf'],
    );
  });

  it('task list 的项目名称便利别名先解析为规范 id，不拿名称假装外键', async () => {
    const result = await runCli([
      'task',
      'list',
      '--project',
      'release',
      '--no-daemon-start',
      '--json',
    ]);

    assert.equal(result.code, 0, result.stderr || result.stdout);
    assert.equal(taskListQueries.at(-1)?.get('projectId'), 'prj_release');
  });

  it('task list 的 Agent 名称便利别名先解析为规范 id', async () => {
    const result = await runCli([
      'task',
      'list',
      '--agent',
      'agent:worker',
      '--no-daemon-start',
      '--json',
    ]);

    assert.equal(result.code, 0, result.stderr || result.stdout);
    assert.equal(taskListQueries.at(-1)?.get('assigneeAgentId'), 'agt_worker');
  });

  it('task list 的派单方 Agent 名称便利别名收敛成规范 actor', async () => {
    const result = await runCli([
      'task',
      'list',
      '--delegated-by',
      'agent:worker',
      '--no-daemon-start',
      '--json',
    ]);

    assert.equal(result.code, 0, result.stderr || result.stdout);
    assert.equal(taskListQueries.at(-1)?.get('delegatedBy'), 'agent:agt_worker');
  });
});
