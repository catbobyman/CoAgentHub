import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createTaskTestEnv, type TaskTestEnv } from '../helpers/task-env.js';
import { createApiServer, type ApiServer } from '../../src/kernel/api/server.js';
import { taskDirLayout } from '../../src/kernel/tasks/directory.js';
import { toInboxItem } from '../../src/kernel/inbox/projection.js';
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
  it('POST /api/tasks 只创建 unassigned 任务与可读取的目录现场', async () => {
    const created = await call('POST', '/api/tasks', {
      title: 'REST 待指派任务',
      spec: '先把任务现场建好，之后再选择 Worker。',
      requiresHumanAcceptance: true,
    });

    assert.equal(created.status, 201);
    assert.equal(created.body.status, 'unassigned');
    assert.equal(created.body.assigneeAgentId, null);
    const detail = await call('GET', `/api/tasks/${created.body.id}`);
    assert.equal(detail.status, 200);
    assert.match(String(detail.body.spec), /之后再选择 Worker/);
  });

  it('POST /api/tasks/:id/assign 首次指派；重复指派返回非法迁移', async () => {
    const created = await call('POST', '/api/tasks', {
      title: 'REST 首次指派',
      spec: '把已经建好的现场交给 w1。',
    });

    const assigned = await call('POST', `/api/tasks/${created.body.id}/assign`, {
      assignee: worker.name,
      note: '现在开始执行',
    });
    assert.equal(assigned.status, 200);
    assert.equal(assigned.body.status, 'assigned');
    assert.equal(assigned.body.assigneeAgentId, worker.id);

    const repeated = await call('POST', `/api/tasks/${created.body.id}/assign`, {
      assignee: worker.name,
    });
    assert.equal(repeated.status, 409);
    assert.equal(repeated.body.error.code, 'invalid_transition');
  });

  it('POST /api/work 建会话 + 物化任务，并把路由理由一起返回', async () => {
    const created = await call('POST', '/api/work', { request: '写一份 X 调研报告\n要 3 条结论' });
    assert.equal(created.status, 201);
    assert.match(created.body.conversation.id, /^cnv_/);
    assert.match(created.body.task.id, /^tsk_/);
    assert.equal(created.body.task.title, '写一份 X 调研报告');
    assert.equal(created.body.routing.agentName, 'w1');
    assert.match(String(created.body.routing.reason), /w1/);
  });

  it('POST /api/work 把绝对 cwd 接到 repos.yaml 团队路由；相对 cwd 在 API 边界拒绝', async () => {
    const repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent-api-route-'));
    try {
      env.writeTeam('backend', {
        'team.yaml': [
          'members:',
          '  - name: dev',
          '    role: worker',
          '    vendor: claude-code',
        ].join('\n'),
        'prompts/dev.md': '# dev\n',
        'repos.yaml': [
          'repos:',
          '  - name: orders',
          `    path: ${repoRoot.replace(/\\/g, '/')}`,
        ].join('\n'),
      });
      const teamWorker = await env.agentStore.create({
        name: 'backend-dev',
        vendor: 'claude-code',
        role: 'worker',
        cwd: repoRoot,
        teamId: 'backend',
        sessionId: 'session-backend-dev',
      });

      const created = await call('POST', '/api/work', {
        request: '修复订单服务',
        cwd: repoRoot,
        direct: true,
      });
      assert.equal(created.status, 201);
      assert.equal(created.body.routing.agentId, teamWorker.id);
      assert.equal(created.body.task.teamId, 'backend');
      assert.match(String(created.body.routing.reason), /orders/);

      const relative = await call('POST', '/api/work', {
        request: '不能按 daemon 目录猜',
        cwd: './relative',
      });
      assert.equal(relative.status, 400);
      assert.equal(relative.body.error.code, 'invalid_request');
      assert.match(String(relative.body.error.message), /cwd.*绝对路径/);
    } finally {
      fs.rmSync(repoRoot, { recursive: true, force: true });
    }
  });

  it(
    'POST /api/work 在 Windows 边界拒绝根相对 cwd，但接受完整 UNC',
    { skip: process.platform !== 'win32' },
    async () => {
      const rooted = await call('POST', '/api/work', {
        request: '不能继承 daemon 的驱动器',
        cwd: '\\repo',
        agent: worker.name,
        direct: true,
      });
      assert.equal(rooted.status, 400);
      assert.equal(rooted.body.error.code, 'invalid_request');
      assert.ok(
        rooted.body.error.details.issues.some(
          (issue: { field?: unknown }) => issue.field === 'cwd',
        ),
        'rooted cwd 应在 schema 边界被拒绝',
      );

      const unc = await call('POST', '/api/work', {
        request: '完整 UNC 不应被格式校验误杀',
        cwd: '\\\\server\\share\\repo',
        agent: worker.name,
        direct: true,
      });
      assert.equal(unc.status, 201);
      assert.equal(unc.body.routing.agentId, worker.id);
    },
  );

  it('requireManager=true 时 Manager 不可用会在建会话、建任务和投递前失败', async () => {
    const attempted = await call('POST', '/api/work', {
      request: '这句话只能交给 Manager',
      requireManager: true,
    });

    assert.equal(attempted.status, 412);
    assert.equal(attempted.body.error.code, 'precondition_failed');
    assert.match(String(attempted.body.error.message), /Manager/);

    const conversations = await call('GET', '/api/conversations');
    const tasks = await call('GET', '/api/tasks');
    assert.deepEqual(conversations.body.conversations, [], '前置条件失败不得留下空 Conversation');
    assert.deepEqual(tasks.body.tasks, [], '前置条件失败不得退化为直派并物化 Task');
    assert.deepEqual(env.delivered, [], '前置条件失败不得向任何 Agent 投递消息');
  });

  it('requireManager=true 把停用的 Manager 视为不可用，并保持零工作副作用', async () => {
    const manager = await env.createAgent({ name: 'manager', role: 'manager' });
    const disabled = await env.agentStore.transitionState(manager.id, ['sleeping'], 'disabled');
    assert.equal(disabled?.state, 'disabled', '测试前置条件：Manager 已停用');

    const attempted = await call('POST', '/api/work', {
      request: '不要写进一个无人会回复的会话',
      requireManager: true,
    });

    assert.equal(attempted.status, 412);
    assert.equal(attempted.body.error.code, 'precondition_failed');
    assert.deepEqual((await call('GET', '/api/conversations')).body.conversations, []);
    assert.deepEqual((await call('GET', '/api/tasks')).body.tasks, []);
    assert.deepEqual(env.delivered, []);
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

  it('POST /api/tasks/:id/pause 通过任务领域服务暂停任务', async () => {
    const created = await call('POST', '/api/work', { request: '先暂停这项工作' });
    const taskId = created.body.task.id;

    const paused = await call('POST', `/api/tasks/${taskId}/pause`, {
      note: '需求正在调整',
    });

    assert.equal(paused.status, 200);
    assert.equal(paused.body.status, 'paused');
    assert.equal((await call('GET', `/api/tasks/${taskId}`)).body.status, 'paused');
  });

  it('POST /api/tasks/:id/resume 恢复暂停任务并要求 Worker 重新接单', async () => {
    const created = await call('POST', '/api/work', { request: '暂停后继续这项工作' });
    const taskId = created.body.task.id;
    await call('POST', `/api/tasks/${taskId}/pause`, { note: '先暂停' });

    const resumed = await call('POST', `/api/tasks/${taskId}/resume`, {
      note: '要求已经补充完整',
    });

    assert.equal(resumed.status, 200);
    assert.equal(resumed.body.status, 'assigned');
  });

  it('POST /api/tasks/:id/retry 只把 blocked 任务重新派回 assigned', async () => {
    const created = await call('POST', '/api/work', { request: '依赖齐了以后重试' });
    const task = created.body.task;
    await env.taskService.ack({
      taskId: task.id,
      agentId: worker.id,
      actor: `agent:${worker.id}`,
    });
    fs.writeFileSync(taskDirLayout(task.dir).result, '状态：BLOCKED\n\n缺少依赖。', 'utf8');
    await env.taskService.submit({
      taskId: task.id,
      agentId: worker.id,
      actor: `agent:${worker.id}`,
    });

    const retried = await call('POST', `/api/tasks/${task.id}/retry`, {
      note: '依赖已经补齐',
    });

    assert.equal(retried.status, 200);
    assert.equal(retried.body.status, 'assigned');
  });

  it('POST /api/tasks/:id/reassign 按 Agent 名称改派并返回新的唯一执行者', async () => {
    const replacement = await env.createAgent({ name: 'w2' });
    const created = await call('POST', '/api/work', {
      request: '换人继续这项工作',
      agent: worker.id,
      direct: true,
    });
    const taskId = created.body.task.id;

    const reassigned = await call('POST', `/api/tasks/${taskId}/reassign`, {
      assignee: replacement.name,
      note: '由 w2 接手现有任务目录',
    });

    assert.equal(reassigned.status, 200);
    assert.equal(reassigned.body.status, 'assigned');
    assert.equal(reassigned.body.assigneeAgentId, replacement.id);
  });

  it('任务动作请求体严格校验，改派必须显式给 assignee', async () => {
    const created = await call('POST', '/api/work', { request: '校验动作请求体' });
    const taskId = created.body.task.id;

    const unknown = await call('POST', `/api/tasks/${taskId}/pause`, {
      reason: 'REST 只接受 note',
    });
    assert.equal(unknown.status, 400);
    assert.match(unknown.body.error.message, /未知字段 "reason"/);

    const missingAssignee = await call('POST', `/api/tasks/${taskId}/reassign`, {
      note: '没有目标 Agent',
    });
    assert.equal(missingAssignee.status, 400);
    assert.match(missingAssignee.body.error.message, /assignee/);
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
  it('默认入口可达全部未处理条目，limit 只限制窗口而 count 仍是真总数', async () => {
    const inbox = env.taskService.inboxProjection();
    const expectedIds: string[] = [];
    for (let index = 0; index < 225; index += 1) {
      const event = await env.eventLog.append({
        id: `evt_api_inbox_${String(index).padStart(3, '0')}`,
        type: 'notification.test.attention',
        payload: { title: `API 待办 ${index}` },
      });
      if (index % 19 === 0) {
        await inbox.resolve({ item: toInboxItem(event), action: 'test-resolved' });
      } else {
        expectedIds.push(event.id);
      }
    }
    const newestFirst = [...expectedIds].reverse();

    const all = await call('GET', '/api/inbox');
    assert.equal(all.status, 200);
    assert.equal(all.body.count, 213);
    assert.deepEqual(
      all.body.items.map((item: { id: string }) => item.id),
      newestFirst,
      '无 cursor 的默认入口必须让更老的 unresolved 仍然可达',
    );

    const window = await call('GET', '/api/inbox?limit=10');
    assert.equal(window.status, 200);
    assert.deepEqual(
      window.body.items.map((item: { id: string }) => item.id),
      newestFirst.slice(0, 10),
    );
    assert.equal(window.body.count, 213, 'count 是符合查询的总数，不是当前窗口长度');
  });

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
