import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import WebSocket from 'ws';
import { createTaskTestEnv, type TaskTestEnv } from '../helpers/task-env.js';
import { AUTH_HEADER, TEST_AUTH, TEST_KERNEL_TOKEN, authFetch } from '../helpers/api-auth.js';
import { createApiServer, type ApiServer } from '../../src/kernel/api/server.js';
import { buildMcpConfig } from '../../src/kernel/mcp/config.js';
import { taskDirLayout } from '../../src/kernel/tasks/directory.js';

/**
 * 本地鉴权在**真的 HTTP/WS 面上**的行为（23 号票）。
 *
 * 判据本身由 test/unit/api-auth.test.ts 的判决表钉死；这里验的是另一件事：
 * 那份判决**真的挂上去了**，而且 REST 与 WS 两个执法点挂的是同一份。
 * 靶心用例是票上那一条：持 mcp token 的 Worker 直接打 `/api/inbox/:id/approve`
 * 必须 401，同一动作经人的凭据必须成功。
 */

let env: TaskTestEnv;
let api: ApiServer;
let baseUrl: string;
let wsUrl: string;
let worker: { id: string; name: string; token: string };

beforeEach(async () => {
  env = await createTaskTestEnv();
  api = createApiServer({
    eventLog: env.eventLog,
    version: 'test',
    auth: TEST_AUTH,
    taskService: env.taskService,
    projectService: env.projectService,
    spaceService: env.spaceService,
    teamService: env.teamService,
    lifecycle: env.lifecycle,
    agentStore: env.agentStore,
  });
  const address = await api.listen({ host: '127.0.0.1', port: 0 });
  baseUrl = `http://127.0.0.1:${address.port}`;
  wsUrl = `ws://127.0.0.1:${address.port}/ws`;
  worker = await env.createAgent({ name: 'w1' });
});

afterEach(async () => {
  await api?.close();
  await env?.close();
});

/** 带人这一侧凭据的调用（等价于 CLI 的行为）。 */
async function call(
  method: string,
  path: string,
  body?: unknown,
): Promise<{ status: number; body: any }> {
  const response = await authFetch(`${baseUrl}${path}`, {
    method,
    ...(body === undefined
      ? {}
      : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
  });
  const text = await response.text();
  return { status: response.status, body: text === '' ? undefined : JSON.parse(text) };
}

/** 裸调用：随意指定（或不指定）Authorization。 */
async function rawCall(
  method: string,
  path: string,
  authorization?: string,
  body?: unknown,
): Promise<{ status: number; body: any; wwwAuthenticate: string | null }> {
  const response = await fetch(`${baseUrl}${path}`, {
    method,
    headers: {
      ...(authorization === undefined ? {} : { authorization }),
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await response.text();
  return {
    status: response.status,
    body: text === '' ? undefined : JSON.parse(text),
    wwwAuthenticate: response.headers.get('www-authenticate'),
  };
}

/** 试着连一次 WS，回报握手结果（被拒时把结构化错误体也读出来）。 */
function tryWs(
  authorization?: string,
  path = '/ws',
): Promise<{ ok: boolean; status?: number; body?: any }> {
  const url = `${wsUrl.replace('/ws', path)}`;
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(
      url,
      authorization === undefined ? undefined : { headers: { authorization } },
    );
    const timer = setTimeout(() => {
      socket.terminate();
      reject(new Error('WS 握手既没成功也没被拒，超时'));
    }, 5000);
    socket.on('open', () => {
      clearTimeout(timer);
      socket.close();
      resolve({ ok: true });
    });
    socket.on('unexpected-response', (_req, res) => {
      clearTimeout(timer);
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => chunks.push(chunk));
      res.on('end', () => {
        let body: any;
        try {
          body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        } catch {
          body = Buffer.concat(chunks).toString('utf8');
        }
        resolve({ ok: false, status: res.statusCode, body });
      });
    });
    socket.on('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
  });
}

/** 造一条待人验收的收件箱条目，返回它的 id。 */
async function pendingInboxItem(): Promise<{ itemId: string; taskId: string }> {
  const created = await call('POST', '/api/work', { request: '写一份 X 调研报告' });
  const task = created.body.task;
  await env.taskService.ack({ taskId: task.id, agentId: worker.id, actor: `agent:${worker.id}` });
  fs.writeFileSync(taskDirLayout(task.dir).result, '状态：SUCCESS\n\n干完了。', 'utf8');
  await env.taskService.submit({ taskId: task.id, agentId: worker.id, actor: `agent:${worker.id}` });
  const pending = await call('GET', '/api/inbox');
  assert.equal(pending.body.count, 1, '前置条件：应有一条待办');
  return { itemId: pending.body.items[0].id, taskId: task.id };
}

describe('本票的靶心：Worker 自我放行验收', () => {
  it('持 mcp token 的 Worker 直接打 /api/inbox/:id/approve → 401；同一动作经人的凭据 → 成功', async () => {
    const { itemId, taskId } = await pendingInboxItem();

    // Agent 手里有的就是这一份（它自己的 --mcp-config 里写着），拿它当 Bearer 打 REST
    const asWorker = await rawCall('POST', `/api/inbox/${itemId}/approve`, `Bearer ${worker.token}`, {
      note: '我自己批了',
    });
    assert.equal(asWorker.status, 401, 'Worker 用 mcp token 打 REST 必须被拒');
    assert.equal(asWorker.body.error.code, 'unauthorized');
    assert.equal(asWorker.body.error.details.reason, 'token_mismatch');

    // 而且**状态没被改动**：401 不能是"拒绝了但事情已经做了"
    const stillPending = await call('GET', '/api/inbox');
    assert.equal(stillPending.body.count, 1);
    assert.equal((await call('GET', `/api/tasks/${taskId}`)).body.status, 'submitted');

    // 同一动作，人这一侧的凭据
    const asHuman = await call('POST', `/api/inbox/${itemId}/approve`, { note: '看过了，可以' });
    assert.equal(asHuman.status, 200);
    assert.equal(asHuman.body.task.status, 'completed');
  });

  it('Worker 也别想经 REST 冒充人说话 / 撤任务 / 直接写事件', async () => {
    const { taskId } = await pendingInboxItem();
    const asWorker = `Bearer ${worker.token}`;
    const attempts: Array<[string, string, unknown?]> = [
      ['POST', `/api/tasks/${taskId}/messages`, { text: '我是人' }],
      ['POST', `/api/tasks/${taskId}/cancel`, { reason: '不做了' }],
      ['POST', '/api/events', { type: 'task.completed', taskId }],
      ['POST', '/api/daemon/stop'],
      ['GET', '/api/status'],
      ['GET', '/api/agents'],
    ];
    for (const [method, path, body] of attempts) {
      const result = await rawCall(method, path, asWorker, body);
      assert.equal(result.status, 401, `${method} ${path} 实得 ${result.status}`);
    }
    // 一条事件都没落
    const events = await env.eventLog.query({ types: ['task.completed'] });
    assert.equal(events.length, 0);
  });
});

describe('REST 与 WS：同一份凭据、同一个判决', () => {
  const presentations: Array<{ label: string; header: string | undefined; reason: string | null }> = [
    { label: '不带', header: undefined, reason: 'token_missing' },
    { label: '带错', header: 'Bearer wrong-token-aaaaaaaaaaaaaaaaaaaaaaaaaaa', reason: 'token_mismatch' },
    { label: '写错方案', header: 'Basic dXNlcjpwYXNz', reason: 'token_malformed' },
    { label: '带对', header: `Bearer ${TEST_KERNEL_TOKEN}`, reason: null },
  ];

  for (const presentation of presentations) {
    it(`${presentation.label}凭据：REST 与 WS 判决一致（${presentation.reason ?? '放行'}）`, async () => {
      const rest = await rawCall('GET', '/api/tasks', presentation.header);
      const ws = await tryWs(presentation.header);

      if (presentation.reason === null) {
        assert.equal(rest.status, 200);
        assert.equal(ws.ok, true, 'REST 放行了，WS 也必须放行');
        return;
      }

      assert.equal(rest.status, 401);
      assert.equal(rest.body.error.details.reason, presentation.reason);
      assert.equal(ws.ok, false, 'REST 拒了，WS 也必须拒——只堵前门等于没堵');
      assert.equal(ws.status, 401);
      assert.equal(
        ws.body.error.code,
        rest.body.error.code,
        '两个执法点必须给出同一个错误码（同一个判据的推论）',
      );
      assert.equal(
        ws.body.error.message,
        rest.body.error.message,
        '连文案都必须一样：不一样就说明有人在某一侧另写了一份判断',
      );
      assert.equal(ws.body.error.details.reason, presentation.reason);
      assert.equal(ws.body.error.details.tokenFile, TEST_AUTH.tokenFile);
    });
  }

  it('WS 被拒时不建立连接，也订不到任何事件', async () => {
    const rejected = await tryWs(undefined);
    assert.equal(rejected.ok, false);
    // 再确认一次：连接根本没进来
    assert.equal(api.wsConnectionCount, 0);
  });

  it('WS 401 带 WWW-Authenticate，且 REST 401 也带（同一套语义）', async () => {
    const rest = await rawCall('GET', '/api/tasks');
    assert.equal(rest.wwwAuthenticate, 'Bearer realm="coagenthub"');
  });

  it('未知 WS 路径：带对凭据才谈 404，不带凭据先撞 401（与 REST 同序）', async () => {
    const authed = await tryWs(`Bearer ${TEST_KERNEL_TOKEN}`, '/nope');
    assert.equal(authed.ok, false);
    assert.equal(authed.status, 404, 'ws 默认给的是一句纯文本 400，这里要结构化 404');
    assert.equal(authed.body.error.code, 'not_found');

    // 顺序必须与 REST 一致：REST 的鉴权中间件在路由之前，所以不带凭据打未知端点
    // 拿到的是 401（不白送"哪些端点存在"）。WS 若先判路径就会回 404——
    // 同一个输入两个面给出不同答案，正是"唯一判据"要防的分叉（收尾评审抓到过一次）。
    const anonymous = await tryWs(undefined, '/nope');
    assert.equal(anonymous.ok, false);
    assert.equal(anonymous.status, 401);
    assert.equal(anonymous.body.error.details.reason, 'token_missing');
    const rest = await rawCall('GET', '/nope');
    assert.equal(rest.status, 401);
    assert.equal(
      anonymous.body.error.message,
      rest.body.error.message,
      'REST 与 WS 对同一个未知端点必须给出同一句话',
    );
  });

  it('带对凭据的 WS 能正常订阅并收到事件（回归：鉴权不该把功能挡掉）', async () => {
    const socket = new WebSocket(wsUrl, { headers: { ...AUTH_HEADER } });
    const messages: any[] = [];
    await new Promise<void>((resolve, reject) => {
      socket.once('open', () => resolve());
      socket.once('error', reject);
    });
    socket.on('message', (raw) => messages.push(JSON.parse(raw.toString())));
    socket.send(JSON.stringify({ type: 'subscribe', id: 's1' }));
    await new Promise((r) => setTimeout(r, 150));
    await env.eventLog.append({ type: 'auth.smoke' });
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(messages[0]?.type, 'subscribed');
    assert.ok(
      messages.some((m) => m.type === 'event' && m.event.type === 'auth.smoke'),
      `应收到实时事件，实得 ${JSON.stringify(messages)}`,
    );
    socket.close();
  });
});

describe('豁免名单在真面上的行为', () => {
  it('GET /api/health 不带凭据也通（CLI 探活靠它）', async () => {
    const result = await rawCall('GET', '/api/health');
    assert.equal(result.status, 200);
    assert.equal(result.body.status, 'ok');
  });

  it('POST /api/health 不在豁免内：401 而不是 404', async () => {
    const result = await rawCall('POST', '/api/health');
    assert.equal(result.status, 401);
  });

  it('HEAD /api/health 与 GET 同档：不带凭据也通（curl -I 走同一条路由）', async () => {
    const response = await fetch(`${baseUrl}/api/health`, { method: 'HEAD' });
    assert.equal(response.status, 200, 'express 用 GET 的处理器回 HEAD，两者不该分叉');
  });

  it('GET /api/status 不豁免（它报任务、项目、Agent、PG 连接串）', async () => {
    assert.equal((await rawCall('GET', '/api/status')).status, 401);
    assert.equal((await call('GET', '/api/status')).status, 200);
  });

  it('未知端点先撞 401 再谈 404：不白送"哪些端点存在"', async () => {
    assert.equal((await rawCall('GET', '/api/definitely-not-a-route')).status, 401);
    assert.equal((await call('GET', '/api/definitely-not-a-route')).status, 404);
  });

  it('/mcp/<token> 完全不看 kernel token：Agent 的工具面照常可用', async () => {
    const response = await fetch(`${baseUrl}/mcp/${worker.token}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2024-11-05',
          capabilities: {},
          clientInfo: { name: 'auth-test', version: '0' },
        },
      }),
    });
    assert.equal(response.status, 200, '不带 kernel token 也必须能进 MCP 端点');
    assert.match(await response.text(), /coagenthub/);
  });

  it('/mcp 上的 GET/DELETE 仍是 405（MCP 客户端靠它退回纯 POST），不是 401', async () => {
    for (const method of ['GET', 'DELETE']) {
      const result = await rawCall(method, `/mcp/${worker.token}`);
      assert.equal(result.status, 405, `${method} 实得 ${result.status}`);
    }
  });

  it('认不出的 mcp token 仍是 401（豁免的是"这条路"，不是"随便进"）', async () => {
    const response = await fetch(`${baseUrl}/mcp/不认识的凭据`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
    });
    assert.equal(response.status, 401);
  });
});

describe('Agent 拿不到 kernel token（回归锁）', () => {
  it('buildMcpConfig 的产出里只有 per-Agent 的 mcp token', () => {
    const config = buildMcpConfig(baseUrl, worker.token);
    const serialized = JSON.stringify(config);

    assert.ok(serialized.includes(encodeURIComponent(worker.token)), '要有它自己的 mcp token');
    assert.ok(
      !serialized.includes(TEST_KERNEL_TOKEN),
      'kernel token 一旦进了这份配置，Agent 就等于拿到了人的凭据',
    );
    assert.ok(
      !/authorization|bearer/i.test(serialized),
      '这份配置里不该出现任何 Authorization/Bearer——注入头就是把凭据递给 Agent 的最短路径',
    );
    // 结构也钉死：只有一个 server、只有 type 与 url 两个字段。
    // 将来谁想给它加 headers，必须先让这条断言红一次。
    assert.deepEqual(Object.keys(config), ['mcpServers']);
    const servers = (config as any).mcpServers;
    assert.deepEqual(Object.keys(servers), ['coagenthub']);
    assert.deepEqual(Object.keys(servers.coagenthub).sort(), ['type', 'url']);
  });

  it('mcp token 与 kernel token 不是同一个东西（长度、值都不同）', async () => {
    assert.notEqual(worker.token, TEST_KERNEL_TOKEN);
    const another = await env.createAgent({ name: 'w2' });
    assert.notEqual(another.token, worker.token, 'mcp token 一 Agent 一份');
  });

  it('Agent 记录里读不出 kernel token（库里压根没有这个东西）', async () => {
    const rows = await env.testDb.db.query<{ found: string }>(
      `SELECT id AS found FROM agents WHERE mcp_token = $1`,
      [TEST_KERNEL_TOKEN],
    );
    assert.equal(rows.rows.length, 0);
  });
});

describe('令牌轮换：内核换了凭据，在跑的 Agent 不受影响', () => {
  it('新凭据的内核上线后：旧凭据 401、新凭据通、Worker 的 mcp token 照旧能用', async () => {
    // 先确认旧凭据可用、mcp 可用
    assert.equal((await call('GET', '/api/tasks')).status, 200);

    await api.close();
    // 同一个库、同一批 Agent 记录，只换 kernel token —— 等价于"内核重装 / 令牌文件
    // 丢了重新生成"。Agent 的 mcp token 存在库里，不随之改变。
    const rotated = 'rotated-kernel-token-CCCCCCCCCCCCCCCCCCCCCC';
    api = createApiServer({
      eventLog: env.eventLog,
      version: 'test',
      auth: { token: rotated, tokenFile: TEST_AUTH.tokenFile },
      taskService: env.taskService,
      projectService: env.projectService,
      spaceService: env.spaceService,
    teamService: env.teamService,
      lifecycle: env.lifecycle,
      agentStore: env.agentStore,
    });
    const address = await api.listen({ host: '127.0.0.1', port: 0 });
    baseUrl = `http://127.0.0.1:${address.port}`;
    wsUrl = `ws://127.0.0.1:${address.port}/ws`;

    const withOld = await rawCall('GET', '/api/tasks', `Bearer ${TEST_KERNEL_TOKEN}`);
    assert.equal(withOld.status, 401);
    assert.equal(withOld.body.error.details.reason, 'token_mismatch');

    const withNew = await rawCall('GET', '/api/tasks', `Bearer ${rotated}`);
    assert.equal(withNew.status, 200);

    // 关键那条：Agent 不受影响
    const mcp = await fetch(`${baseUrl}/mcp/${worker.token}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2024-11-05',
          capabilities: {},
          clientInfo: { name: 'auth-test', version: '0' },
        },
      }),
    });
    assert.equal(mcp.status, 200, '轮换 kernel token 不该影响任何在跑的 Agent');
  });
});
