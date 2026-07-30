import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createTaskTestEnv, type TaskTestEnv } from '../helpers/task-env.js';
import { createApiServer, type ApiServer } from '../../src/kernel/api/server.js';
import { TEST_AUTH, authFetch } from '../helpers/api-auth.js';

/**
 * 协作空间的 REST 面（24 号票；SPEC §13：CLI 与 GUI 共享同一套 Kernel API）。
 *
 * 这里钉住四件事：
 *   1. 人的编排面在 REST 上是完整的（建空间、增删成员、冻结/解冻、查可达性）；
 *   2. 沿用严格纪律：未知字段与未知查询参数一律报错，不静默忽略；
 *   3. **不存在整体覆盖成员名单的端点**——那样就没法回答"是谁把某个成员移出去的"；
 *   4. **不存在编辑底层 allowlist 的端点**（本票红线：单一权威，单向同步）。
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

describe('协作空间 REST：人的编排面', () => {
  it('POST /api/spaces 建空间并拉人；详情里的成员数是聚合出来的真数', async () => {
    const alice = await env.createAgent({ name: 'alice' });
    const bob = await env.createAgent({ name: 'bob' });

    const created = await call('POST', '/api/spaces', {
      title: '后端小队',
      members: [`agent:${alice.name}`, `agent:${bob.id}`],
    });
    assert.equal(created.status, 201);
    assert.match(created.body.space.id, /^spc_/);
    assert.equal(created.body.space.kind, 'conversation');
    assert.equal(created.body.space.origin, 'human');
    assert.equal(created.body.memberCount, 3);
    // 名称是便利别名（SPEC §13），落库的必须是规范 id
    assert.deepEqual(
      created.body.members.map((m: { type: string; id: string }) => `${m.type}:${m.id}`).sort(),
      [`agent:${alice.id}`, `agent:${bob.id}`, 'human:human'].sort(),
    );
    // 会话（线程）与空间（成员表）一起诞生
    assert.match(created.body.conversation.id, /^cnv_/);
    assert.equal(created.body.space.subjectId, created.body.conversation.id);
  });

  it('GET /api/spaces/:ref 既收空间 id，也收它锚定的对象', async () => {
    const worker = await env.createAgent({ name: 'w1' });
    const task = await env.taskService.delegate({
      title: '干活',
      spec: '。',
      assignee: worker.id,
      delegatedBy: 'human',
    });
    const bySubject = await call('GET', `/api/spaces/${encodeURIComponent(`task:${task.id}`)}`);
    assert.equal(bySubject.status, 200);
    assert.equal(bySubject.body.space.kind, 'task_thread');

    const byId = await call('GET', `/api/spaces/${bySubject.body.space.id}`);
    assert.equal(byId.body.space.id, bySubject.body.space.id);
  });

  it('加成员：新加返回 201，本来就在返回 200——幂等但分得开', async () => {
    const alice = await env.createAgent({ name: 'alice' });
    const created = await call('POST', '/api/spaces', { title: '小队' });
    const ref = created.body.space.id;

    const first = await call('POST', `/api/spaces/${ref}/members`, { member: `agent:${alice.id}` });
    assert.equal(first.status, 201);
    assert.equal(first.body.added, true);
    assert.equal(first.body.memberCount, 2);

    const again = await call('POST', `/api/spaces/${ref}/members`, { member: `agent:${alice.id}` });
    assert.equal(again.status, 200);
    assert.equal(again.body.added, false);
  });

  it('移除成员走 DELETE，成员引用在路径上', async () => {
    const alice = await env.createAgent({ name: 'alice' });
    const created = await call('POST', '/api/spaces', {
      title: '小队',
      members: [`agent:${alice.id}`],
    });
    const removed = await call(
      'DELETE',
      `/api/spaces/${created.body.space.id}/members/${encodeURIComponent(`agent:${alice.id}`)}`,
    );
    assert.equal(removed.status, 200);
    assert.equal(removed.body.removed, true);
    assert.equal(removed.body.memberCount, 1);
  });

  it('GET /api/spaces?member=… 只列这个成员所在的空间', async () => {
    const alice = await env.createAgent({ name: 'alice' });
    await call('POST', '/api/spaces', { title: '有 alice', members: [`agent:${alice.id}`] });
    await call('POST', '/api/spaces', { title: '没有 alice' });

    const mine = await call('GET', `/api/spaces?member=${encodeURIComponent(`agent:${alice.id}`)}`);
    assert.equal(mine.body.count, 1);
    assert.equal(mine.body.spaces[0].title, '有 alice');
  });

  it('成员枚举是 keyset 分页；游标必须成对给', async () => {
    const ids: string[] = [];
    for (let i = 0; i < 4; i += 1) ids.push((await env.createAgent({ name: `m${i}` })).id);
    const created = await call('POST', '/api/spaces', {
      title: '大空间',
      members: ids.map((id) => `agent:${id}`),
    });
    const ref = created.body.space.id;

    const page = await call('GET', `/api/spaces/${ref}/members?limit=2`);
    assert.equal(page.body.members.length, 2);
    assert.equal(page.body.memberCount, 5, '总数是聚合出来的，不是这一页的长度');
    assert.ok(page.body.nextCursor !== null);

    const next = await call(
      'GET',
      `/api/spaces/${ref}/members?limit=2&afterType=${page.body.nextCursor.type}&afterId=${encodeURIComponent(page.body.nextCursor.id)}`,
    );
    assert.ok(next.body.members.length > 0);

    const halfCursor = await call('GET', `/api/spaces/${ref}/members?afterType=agent`);
    assert.equal(halfCursor.status, 400);
    assert.match(halfCursor.body.error.message, /成对给/);
  });

  it('冻结 / 解冻只能经这两条端点；内核维护的空间会被拒并指向正确入口', async () => {
    const created = await call('POST', '/api/spaces', { title: '小队' });
    const ref = created.body.space.id;
    assert.equal((await call('POST', `/api/spaces/${ref}/freeze`, {})).body.status, 'frozen');
    assert.equal((await call('POST', `/api/spaces/${ref}/unfreeze`, {})).body.status, 'active');

    const worker = await env.createAgent({ name: 'w1' });
    const task = await env.taskService.delegate({
      title: '干活',
      spec: '。',
      assignee: worker.id,
      delegatedBy: 'human',
    });
    const rejected = await call(
      'POST',
      `/api/spaces/${encodeURIComponent(`task:${task.id}`)}/freeze`,
      {},
    );
    assert.equal(rejected.status, 409);
    assert.match(rejected.body.error.message, /由它锚定的对象决定/);
  });

  it('GET /api/spaces/reachability 回判别联合，不是布尔加字符串', async () => {
    const alice = await env.createAgent({ name: 'alice' });
    const bob = await env.createAgent({ name: 'bob' });
    await call('POST', '/api/spaces', {
      title: '小队',
      members: [`agent:${alice.id}`, `agent:${bob.id}`],
    });

    const yes = await call(
      'GET',
      `/api/spaces/reachability?from=${encodeURIComponent(`agent:${alice.id}`)}&to=${encodeURIComponent(`agent:${bob.id}`)}`,
    );
    assert.equal(yes.status, 200);
    assert.equal(yes.body.reachable, true);
    assert.equal(yes.body.via.title, '小队');

    const carol = await env.createAgent({ name: 'carol' });
    const no = await call(
      'GET',
      `/api/spaces/reachability?from=${encodeURIComponent(`agent:${alice.id}`)}&to=${encodeURIComponent(`agent:${carol.id}`)}`,
    );
    assert.equal(no.body.reachable, false);
    assert.equal(no.body.reason, 'no_shared_space');
  });
});

describe('严格校验：未知字段与未知查询参数一律报错（不静默忽略）', () => {
  it('建空间的未知字段被拒，且提示正确写法', async () => {
    const snake = await call('POST', '/api/spaces', { title: '小队', member_ids: ['agent:x'] });
    assert.equal(snake.status, 400);
    assert.match(snake.body.error.message, /未知字段/);

    const kindAttempt = await call('POST', '/api/spaces', { title: '小队', kind: 'project' });
    assert.equal(kindAttempt.status, 400, '人不能手工建"项目空间"——那会出现没有项目的项目空间');

    const statusAttempt = await call('POST', '/api/spaces', { title: '小队', status: 'frozen' });
    assert.equal(statusAttempt.status, 400, '状态只能经状态机迁移');
  });

  it('列表的未知查询参数被拒；下划线写法会被指出正确的小驼峰', async () => {
    const unknown = await call('GET', '/api/spaces?kinds=conversation');
    assert.equal(unknown.status, 400);
    assert.match(unknown.body.error.message, /未知字段 "kinds"/);

    const snake = await call('GET', '/api/spaces?after_id=spc_1');
    assert.equal(snake.status, 400);
    assert.match(snake.body.error.message, /afterId/);
  });

  it('认不出的成员引用报错，不静默当成"人"', async () => {
    const created = await call('POST', '/api/spaces', { title: '小队' });
    const bad = await call('POST', `/api/spaces/${created.body.space.id}/members`, {
      member: 'worker:agt_1',
    });
    assert.equal(bad.status, 400);
    assert.match(bad.body.error.message, /未知的成员单位/);
  });

  it('WS / 事件查询里没有 spaceId 这个投影维度，写了会被明确拒绝', async () => {
    // 空间没有自己的消息流：它的线程就是 subject 的线程，所以事件按
    // conversationId / projectId / taskId 投影。这条断言存在的意义是让下一个人
    // 一眼看到"这不是漏了"，而不是去给 events 表加一列。
    const rejected = await call('GET', '/api/events?spaceId=spc_1');
    assert.equal(rejected.status, 400);
    assert.match(rejected.body.error.message, /未知字段 "spaceId"/);
    assert.match(rejected.body.error.message, /conversationId/);
  });
});

describe('没有第二个权威：反向编辑入口一个都不存在（本票红线）', () => {
  it('PATCH / PUT /api/spaces/:ref 被明确拒绝，并指向逐个增删的入口', async () => {
    const created = await call('POST', '/api/spaces', { title: '小队' });
    for (const method of ['PATCH', 'PUT']) {
      const result = await call(method, `/api/spaces/${created.body.space.id}`, { title: '改名' });
      assert.equal(result.status, 400);
      assert.match(result.body.error.message, /不支持整体改写/);
    }
  });

  it('整体覆盖成员名单被明确拒绝——那样就没法回答"是谁移的"', async () => {
    const created = await call('POST', '/api/spaces', { title: '小队' });
    const result = await call('PUT', `/api/spaces/${created.body.space.id}/members`, {
      members: [],
    });
    assert.equal(result.status, 400);
    assert.match(result.body.error.message, /是谁把某个成员移出去/);
  });

  it('底层 allowlist 没有任何编辑入口：改会话参与者只能经空间成员', async () => {
    const alice = await env.createAgent({ name: 'alice' });
    const conversation = await call('POST', '/api/conversations', {
      title: '人机频道',
      participants: ['human', `agent:${alice.id}`],
    });
    // 既有端点保留（04 号票在用），但它写的是权威成员表，投影是同步出来的
    assert.equal(conversation.status, 201);
    const space = await call(
      'GET',
      `/api/spaces/${encodeURIComponent(`conversation:${conversation.body.id}`)}`,
    );
    assert.equal(space.body.memberCount, 2);

    // 想直接改 participants 没有任何端点
    for (const method of ['PATCH', 'PUT', 'POST']) {
      const result = await call(method, `/api/conversations/${conversation.body.id}/participants`, {
        participants: ['human'],
      });
      assert.equal(result.status, 404, `${method} 参与者名单不该有编辑入口`);
    }
  });
});
