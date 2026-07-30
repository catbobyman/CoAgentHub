import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createTaskTestEnv, type TaskTestEnv } from '../helpers/task-env.js';
import { createApiServer, type ApiServer } from '../../src/kernel/api/server.js';
import { TEST_AUTH, authFetch } from '../helpers/api-auth.js';

/**
 * 项目的 REST 面（SPEC §13：CLI 与 GUI 共享同一套 Kernel API）。
 *
 * 这里钉住三件事：
 *   1. 沿用 01 号票的严格纪律 —— 未知字段与未知查询参数一律报错，不静默忽略。
 *      对项目来说这条尤其要紧：`projectId` 过滤器写错若被忽略，投影就退化成全量，
 *      在 GUI 上等同于项目视图泄漏别的项目的事件，且看起来一切正常（SPEC §7）。
 *   2. **不存在绕过状态机改状态的端点**（SPEC §4：状态机入库）。
 *   3. 直接创建与升格走**同一个端点、同一个领域服务**（SPEC §4）。
 */

let env: TaskTestEnv;
let api: ApiServer;
let baseUrl: string;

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

describe('项目 REST 面：创建、查询、状态机', () => {
  it('POST /api/projects 建 draft 项目；带 activate 则一步到位', async () => {
    const draft = await call('POST', '/api/projects', { name: '结算重构', goal: '拆单体' });
    assert.equal(draft.status, 201);
    assert.match(draft.body.id, /^prj_/);
    assert.equal(draft.body.status, 'draft');

    const active = await call('POST', '/api/projects', { name: '风控', activate: true });
    assert.equal(active.body.status, 'active');
  });

  it('GET /api/projects/:ref 既收 id 也收名称，并带上任务、会话与最近活动', async () => {
    const worker = await env.createAgent({ name: 'w1' });
    const created = await call('POST', '/api/projects', { name: '结算重构' });
    await env.taskService.delegate({
      title: '拆模块',
      spec: '拆',
      assignee: worker.id,
      delegatedBy: 'human',
      projectId: created.body.id,
    });

    for (const ref of [created.body.id, '结算重构']) {
      const detail = await call('GET', `/api/projects/${encodeURIComponent(ref)}`);
      assert.equal(detail.status, 200);
      assert.equal(detail.body.id, created.body.id);
      assert.equal(detail.body.tasks.length, 1);
      assert.equal(detail.body.taskCountByStatus.assigned, 1);
      assert.ok(detail.body.activity.length > 0, '项目活动流应当有内容');
    }
  });

  it('GET /api/projects/:ref/events 就是事件按 project_id 的投影', async () => {
    const worker = await env.createAgent({ name: 'w1' });
    const created = await call('POST', '/api/projects', { name: 'p1' });
    const task = await env.taskService.delegate({
      title: '干活',
      spec: '干',
      assignee: worker.id,
      delegatedBy: 'human',
      projectId: created.body.id,
    });

    const events = await call('GET', `/api/projects/${created.body.id}/events?limit=100&order=asc`);
    assert.equal(events.status, 200);
    assert.equal(events.body.projectId, created.body.id);
    assert.ok(events.body.events.some((e: any) => e.taskId === task.id));
    // 消息只存一份：项目活动流里的行与 /api/events 全局流里的是同一批
    const global = await call('GET', `/api/events?projectId=${created.body.id}&limit=100`);
    assert.equal(global.body.count, events.body.count);
  });

  it('状态机四个动作都有端点，且都落在领域服务上', async () => {
    const created = await call('POST', '/api/projects', { name: 'p1' });
    const id = created.body.id;

    assert.equal((await call('POST', `/api/projects/${id}/resume`)).body.status, 'active');
    assert.equal((await call('POST', `/api/projects/${id}/pause`)).body.status, 'paused');
    assert.equal((await call('POST', `/api/projects/${id}/resume`)).body.status, 'active');
    assert.equal((await call('POST', `/api/projects/${id}/complete`)).body.status, 'completed');
    assert.equal((await call('POST', `/api/projects/${id}/archive`)).body.status, 'archived');
  });

  it('非法迁移回 409 + invalid_transition，客户端据此得稳定退出码', async () => {
    const created = await call('POST', '/api/projects', { name: 'p1' });
    const failed = await call('POST', `/api/projects/${created.body.id}/pause`);
    assert.equal(failed.status, 409);
    assert.equal(failed.body.error.code, 'invalid_transition');
  });

  it('找不到的项目回 404 + project_not_found', async () => {
    const missing = await call('GET', '/api/projects/prj_nope');
    assert.equal(missing.status, 404);
    assert.equal(missing.body.error.code, 'project_not_found');
  });

  it('项目下还有没完的任务时 complete 被拒，force 才放行', async () => {
    const worker = await env.createAgent({ name: 'w1' });
    const created = await call('POST', '/api/projects', { name: 'p1', activate: true });
    await env.taskService.delegate({
      title: '干活',
      spec: '干',
      assignee: worker.id,
      delegatedBy: 'human',
      projectId: created.body.id,
    });

    const refused = await call('POST', `/api/projects/${created.body.id}/complete`);
    assert.equal(refused.status, 409);
    assert.match(String(refused.body.error.message), /没收尾的任务/);

    const forced = await call('POST', `/api/projects/${created.body.id}/complete`, { force: true });
    assert.equal(forced.body.status, 'completed');
  });
});

describe('项目 REST 面：升格与 Leader (SPEC §4)', () => {
  it('POST /api/projects 带 from 就是升格，与直接创建同一个端点', async () => {
    const conversation = await env.taskService.createConversation({ title: '聊聊' });
    const promoted = await call('POST', '/api/projects', {
      name: '结算重构',
      from: { type: 'conversation', id: conversation.id },
    });
    assert.equal(promoted.status, 201);
    assert.equal(promoted.body.status, 'active', '升格意味着活已经在干了');

    const links = await call('GET', `/api/conversations/${conversation.id}`);
    assert.deepEqual(links.body.links, [
      { targetType: 'project', targetId: promoted.body.id },
    ]);
  });

  it('POST /api/projects/:ref/leader 换与删都不影响项目存在', async () => {
    const leader = await env.createAgent({ name: 'lead1', role: 'leader' });
    const created = await call('POST', '/api/projects', { name: 'p1', activate: true });

    const attached = await call('POST', `/api/projects/${created.body.id}/leader`, {
      leaderAgentId: leader.id,
    });
    assert.equal(attached.body.leaderAgentId, leader.id);

    const removed = await call('POST', `/api/projects/${created.body.id}/leader`, {
      leaderAgentId: null,
    });
    assert.equal(removed.body.leaderAgentId, null);
    assert.equal(removed.body.status, 'active', '删 Leader 项目仍在，状态不动');
  });

  it('PATCH 只能改属性（goal / strict / planPath），改不动 status', async () => {
    const created = await call('POST', '/api/projects', { name: 'p1' });

    const patched = await call('PATCH', `/api/projects/${created.body.id}`, {
      goal: '新目标',
      strict: true,
    });
    assert.equal(patched.body.goal, '新目标');
    assert.equal(patched.body.strict, true);

    const refused = await call('PATCH', `/api/projects/${created.body.id}`, { status: 'completed' });
    assert.equal(refused.status, 400);
    assert.match(String(refused.body.error.message), /状态/);
    assert.equal((await call('GET', `/api/projects/${created.body.id}`)).body.status, 'draft');
  });
});

describe('项目 REST 面：严格纪律 (01 号票立的规矩)', () => {
  it('创建时的未知字段一律报错，下划线写法直接给出正确写法', async () => {
    const wrong = await call('POST', '/api/projects', { name: 'p1', leader_agent_id: 'agt_x' });
    assert.equal(wrong.status, 400);
    assert.equal(wrong.body.error.code, 'invalid_request');
    assert.match(String(wrong.body.error.message), /leaderAgentId/);
  });

  it('列表的未知查询参数一律报错，绝不静默退化成全量', async () => {
    const wrong = await call('GET', '/api/projects?statuss=active');
    assert.equal(wrong.status, 400);
    assert.match(String(wrong.body.error.message), /statuss/);
  });

  it('项目活动流的未知查询参数同样报错——投影被静默忽略等于视图泄漏', async () => {
    const created = await call('POST', '/api/projects', { name: 'p1' });
    const wrong = await call('GET', `/api/projects/${created.body.id}/events?project_id=prj_x`);
    assert.equal(wrong.status, 400);
    assert.match(String(wrong.body.error.message), /project_id/);
  });

  it('状态迁移端点的未知字段也报错', async () => {
    const created = await call('POST', '/api/projects', { name: 'p1' });
    const wrong = await call('POST', `/api/projects/${created.body.id}/pause`, { reasons: 'x' });
    assert.equal(wrong.status, 400);
    assert.match(String(wrong.body.error.message), /reasons/);
  });
});
