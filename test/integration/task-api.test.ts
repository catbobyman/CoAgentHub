import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createTaskTestEnv, type TaskTestEnv } from '../helpers/task-env.js';
import { createApiServer, type ApiServer } from '../../src/kernel/api/server.js';
import { taskDirLayout } from '../../src/kernel/tasks/directory.js';
import { TEST_AUTH, authFetch } from '../helpers/api-auth.js';

/**
 * 任务 / 会话 / 收件箱的 REST 面。
 *
 * 这里钉住两件事：
 *   1. 沿用 01 号票的严格纪律——未知字段与未知查询参数一律报错，不静默忽略；
 *   2. **不存在绕过状态机改状态的端点**。这是 SPEC §8.1 那条"Agent 无法绕过"
 *      在 HTTP 面上的执法点：光在服务层做校验没用，只要有一个能直写 status 的
 *      端点，绕过就只是一次 curl 的距离。
 */

let env: TaskTestEnv;
let api: ApiServer;
let baseUrl: string;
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
  worker = await env.createAgent({ name: 'w1' });
});

afterEach(async () => {
  await api?.close();
  await env?.close();
});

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

describe('任务 REST 面', () => {
  it('POST /api/work 建会话 + 物化任务，并把路由理由一起返回', async () => {
    const created = await call('POST', '/api/work', { request: '写一份 X 调研报告\n要 3 条结论' });
    assert.equal(created.status, 201);
    assert.match(created.body.conversation.id, /^cnv_/);
    assert.match(created.body.task.id, /^tsk_/);
    assert.equal(created.body.task.title, '写一份 X 调研报告');
    assert.equal(created.body.routing.agentName, 'w1');
    assert.match(String(created.body.routing.reason), /w1/);
  });

  it('GET /api/tasks/:id 把 spec.md 与 result.md 一并读出来（内容落盘，客户端不必猜路径）', async () => {
    const created = await call('POST', '/api/work', { request: '写一份 X 调研报告' });
    const taskId = created.body.task.id;

    const before = await call('GET', `/api/tasks/${taskId}`);
    assert.match(String(before.body.spec), /写一份 X 调研报告/);
    assert.equal(before.body.result, null, '模板尚未被填写时不该硬凑一个结果出来');

    fs.writeFileSync(
      taskDirLayout(created.body.task.dir).result,
      '状态：SUCCESS\n\n## 摘要\n\n干完了。\n',
      'utf8',
    );
    const after = await call('GET', `/api/tasks/${taskId}`);
    assert.equal(after.body.result.status, 'SUCCESS');
    // 但任务状态没变 —— 文件不参与状态判定
    assert.equal(after.body.status, 'assigned');
    assert.equal(after.body.resultStatus, null);
  });

  it('未知字段与未知查询参数一律报错，不静默忽略', async () => {
    const unknownField = await call('POST', '/api/work', { request: 'x', assignee: 'w1' });
    assert.equal(unknownField.status, 400);
    assert.equal(unknownField.body.error.code, 'invalid_request');
    assert.match(unknownField.body.error.message, /未知字段 "assignee"/);

    const snakeCase = await call('POST', '/api/work', { request: 'x', project_id: 'prj_1' });
    assert.equal(snakeCase.status, 400);
    assert.match(snakeCase.body.error.message, /projectId/, '应当直接给出小驼峰的正确写法');

    const unknownQuery = await call('GET', '/api/tasks?statuz=assigned');
    assert.equal(unknownQuery.status, 400);
    assert.match(unknownQuery.body.error.message, /未知字段 "statuz"/);

    const unknownInboxQuery = await call('GET', '/api/inbox?resolved=true');
    assert.equal(unknownInboxQuery.status, 400);
  });

  it('打回必须给理由——不说为什么的返工只会原样再来一遍', async () => {
    const rejected = await call('POST', '/api/inbox/evt_x/reject', {});
    assert.equal(rejected.status, 400);
    assert.match(rejected.body.error.message, /reason/);
  });

  it('找不到的任务 / 收件箱条目报专用错误码', async () => {
    const task = await call('GET', '/api/tasks/tsk_不存在');
    assert.equal(task.status, 404);
    assert.equal(task.body.error.code, 'task_not_found');

    const item = await call('GET', '/api/inbox/evt_不存在');
    assert.equal(item.status, 404);
    assert.equal(item.body.error.code, 'not_found');
  });
});

describe('人机频道的 REST 面 (SPEC §4)', () => {
  it('会话可独立创建、可写入消息、可按 conversation_id 投影出线程', async () => {
    const created = await call('POST', '/api/conversations', {
      title: '聊聊限流',
      participants: ['human'],
    });
    assert.equal(created.status, 201);
    assert.deepEqual(created.body.participants, ['human']);

    const posted = await call('POST', `/api/conversations/${created.body.id}/messages`, {
      text: '先做单机版就行。',
    });
    assert.equal(posted.status, 202);
    // 这条会话上没有 Agent 参与者，所以没人收到——必须如实告诉客户端
    assert.deepEqual(posted.body.deliveredTo, []);

    const thread = await call('GET', `/api/conversations/${created.body.id}/events`);
    assert.equal(thread.status, 200);
    const texts = thread.body.events.map((e: any) => e.payload.text).filter(Boolean);
    assert.deepEqual(texts, ['先做单机版就行。']);
  });

  it('会话相关端点同样严格：未知字段与不存在的会话都明确报错', async () => {
    const unknown = await call('POST', '/api/conversations', { title: 't', participant: 'human' });
    assert.equal(unknown.status, 400);
    assert.match(unknown.body.error.message, /未知字段 "participant"/);

    const missing = await call('POST', '/api/conversations/cnv_不存在/messages', { text: 'x' });
    assert.equal(missing.status, 404);
    assert.equal(missing.body.error.code, 'not_found');
  });

  it('requiresHumanAcceptance 重新开放：直派也能显式要自动验收（03 号票收回的那一项）', async () => {
    const created = await call('POST', '/api/work', {
      request: '写一份 X 调研报告',
      requiresHumanAcceptance: false,
    });
    assert.equal(created.status, 201);
    assert.equal(created.body.task.requiresHumanAcceptance, false);

    // 无验收方 + 自动验收 = 内核按结构化结果关单，绝不让任务永久停在 submitted
    const task = created.body.task;
    await env.taskService.ack({ taskId: task.id, agentId: worker.id, actor: `agent:${worker.id}` });
    fs.writeFileSync(
      taskDirLayout(task.dir).result,
      '状态：SUCCESS\n\n## 摘要\n\n干完了。\n',
      'utf8',
    );
    await env.taskService.submit({
      taskId: task.id,
      agentId: worker.id,
      actor: `agent:${worker.id}`,
    });
    const after = await call('GET', `/api/tasks/${task.id}`);
    assert.equal(after.body.status, 'completed');
  });

  it('自动验收但结果不算成功时不自动关单，转人处置', async () => {
    const created = await call('POST', '/api/work', {
      request: '写一份 X 调研报告',
      requiresHumanAcceptance: false,
    });
    const task = created.body.task;
    await env.taskService.ack({ taskId: task.id, agentId: worker.id, actor: `agent:${worker.id}` });
    fs.writeFileSync(taskDirLayout(task.dir).result, '状态：REVISION_NEEDED\n\n只做了一半。', 'utf8');
    await env.taskService.submit({
      taskId: task.id,
      agentId: worker.id,
      actor: `agent:${worker.id}`,
    });

    const after = await call('GET', `/api/tasks/${task.id}`);
    assert.equal(after.body.status, 'submitted');
    const inbox = await call('GET', '/api/inbox');
    assert.equal(inbox.body.count, 1);
    assert.match(inbox.body.items[0].title, /结果不算成功/);
  });
});

describe('状态只能经受控入口迁移 (SPEC §8.1)', () => {
  it('没有任何直写任务状态的 REST 端点，尝试改写会被明确拒绝并指向正确入口', async () => {
    const created = await call('POST', '/api/work', { request: '写一份 X 调研报告' });
    const taskId = created.body.task.id;

    for (const method of ['PATCH', 'PUT']) {
      const attempt = await call(method, `/api/tasks/${taskId}`, { status: 'completed' });
      assert.equal(attempt.status, 400, `${method} 应当被拒绝`);
      assert.match(attempt.body.error.message, /ack_task|inbox/);
    }
    // POST 到任务上也不该有什么"设置状态"的隐藏端点
    const post = await call('POST', `/api/tasks/${taskId}`, { status: 'completed' });
    assert.equal(post.status, 404);

    assert.equal((await call('GET', `/api/tasks/${taskId}`)).body.status, 'assigned');
  });

  it('MCP 端点只接 POST：GET/DELETE 明确 405，而不是留一个半开的口子', async () => {
    for (const method of ['GET', 'DELETE']) {
      const attempt = await call(method, `/mcp/${worker.token}`);
      assert.equal(attempt.status, 405, `${method} 实得 ${attempt.status}`);
    }
  });

  it('MCP 端点认不出凭据时报 401，绝不默认成某个 Agent', async () => {
    // 裸 fetch：/mcp/<token> 是显式豁免项，它有自己那套 per-Agent 鉴权（23 号票）
    const response = await fetch(`${baseUrl}/mcp/不认识的凭据`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
    });
    assert.equal(response.status, 401);
  });
});

describe('收件箱是投影 (SPEC §4)', () => {
  it('放行之后原始通知事件仍在，只是不再出现在待办里', async () => {
    const created = await call('POST', '/api/work', { request: '写一份 X 调研报告' });
    const task = created.body.task;

    await env.taskService.ack({
      taskId: task.id,
      agentId: worker.id,
      actor: `agent:${worker.id}`,
    });
    fs.writeFileSync(taskDirLayout(task.dir).result, '状态：SUCCESS\n\n干完了。', 'utf8');
    await env.taskService.submit({
      taskId: task.id,
      agentId: worker.id,
      actor: `agent:${worker.id}`,
    });

    const pending = await call('GET', '/api/inbox');
    assert.equal(pending.body.count, 1);
    const itemId = pending.body.items[0].id;

    const approved = await call('POST', `/api/inbox/${itemId}/approve`, { note: '看过了，可以' });
    assert.equal(approved.status, 200);
    assert.equal(approved.body.task.status, 'completed');

    assert.equal((await call('GET', '/api/inbox')).body.count, 0);
    // 原始记录保留：带 includeResolved 就还看得见
    const all = await call('GET', '/api/inbox?includeResolved=true');
    assert.ok(all.body.items.some((item: { id: string }) => item.id === itemId));
    // 事件本身当然也还在
    assert.ok((await env.eventLog.getById(itemId)) !== null);
  });

  it('收件箱端点接受 task:<id> 形态——解析在内核，CLI 与 GUI 都不必自己找条目', async () => {
    const created = await call('POST', '/api/work', { request: '写一份 X 调研报告' });
    const task = created.body.task;
    await env.taskService.ack({ taskId: task.id, agentId: worker.id, actor: `agent:${worker.id}` });
    fs.writeFileSync(taskDirLayout(task.dir).result, '状态：SUCCESS\n\n干完了。', 'utf8');
    await env.taskService.submit({
      taskId: task.id,
      agentId: worker.id,
      actor: `agent:${worker.id}`,
    });

    const shown = await call('GET', `/api/inbox/${encodeURIComponent(`task:${task.id}`)}`);
    assert.equal(shown.status, 200);
    assert.equal(shown.body.taskId, task.id);

    const approved = await call(
      'POST',
      `/api/inbox/${encodeURIComponent(`task:${task.id}`)}/approve`,
      {},
    );
    assert.equal(approved.status, 200);
    assert.equal(approved.body.task.status, 'completed');
  });

  it('任务没有待办条目时报 not_found，并说清它现在是什么状态', async () => {
    const created = await call('POST', '/api/work', { request: '写一份 X 调研报告' });
    const attempt = await call(
      'POST',
      `/api/inbox/${encodeURIComponent(`task:${created.body.task.id}`)}/approve`,
      {},
    );
    assert.equal(attempt.status, 404);
    assert.match(attempt.body.error.message, /assigned/);
  });

  it('阻塞的任务用 reject 解除阻塞重派，条目随之处理掉', async () => {
    const created = await call('POST', '/api/work', { request: '给订单服务加限流' });
    const task = created.body.task;
    await env.taskService.ack({ taskId: task.id, agentId: worker.id, actor: `agent:${worker.id}` });
    fs.writeFileSync(taskDirLayout(task.dir).result, '状态：BLOCKED\n\n缺上游文档。', 'utf8');
    await env.taskService.submit({
      taskId: task.id,
      agentId: worker.id,
      actor: `agent:${worker.id}`,
    });
    assert.equal((await call('GET', '/api/inbox')).body.count, 1);

    const reopened = await call(
      'POST',
      `/api/inbox/${encodeURIComponent(`task:${task.id}`)}/reject`,
      { reason: '文档已放进 input/。' },
    );
    assert.equal(reopened.status, 200, JSON.stringify(reopened.body));
    assert.equal(reopened.body.task.status, 'assigned');
    assert.equal((await call('GET', '/api/inbox')).body.count, 0);
  });

  it('结果不算成功时不给直接放行，加 force 才放行（人是最高协调者）', async () => {
    const created = await call('POST', '/api/work', { request: '写一份 X 调研报告' });
    const task = created.body.task;
    await env.taskService.ack({ taskId: task.id, agentId: worker.id, actor: `agent:${worker.id}` });
    fs.writeFileSync(taskDirLayout(task.dir).result, '状态：REVISION_NEEDED\n\n只做了一半。', 'utf8');
    await env.taskService.submit({
      taskId: task.id,
      agentId: worker.id,
      actor: `agent:${worker.id}`,
    });

    const itemId = (await call('GET', '/api/inbox')).body.items[0].id;
    const refused = await call('POST', `/api/inbox/${itemId}/approve`, {});
    assert.equal(refused.status, 409);
    assert.equal(refused.body.error.code, 'conflict');

    const forced = await call('POST', `/api/inbox/${itemId}/approve`, { force: true });
    assert.equal(forced.status, 200);
    assert.equal(forced.body.task.status, 'completed');
  });
});
