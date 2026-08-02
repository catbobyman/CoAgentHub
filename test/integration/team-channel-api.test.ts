import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { createApiServer, type ApiServer } from '../../src/kernel/api/server.js';
import { TEAM_EVENT_TYPES } from '../../src/kernel/teams/events.js';
import { TEST_AUTH, authFetch } from '../helpers/api-auth.js';
import { createTaskTestEnv, type TaskTestEnv } from '../helpers/task-env.js';

let env: TaskTestEnv;
let api: ApiServer;
let baseUrl: string;

beforeEach(async () => {
  env = await createTaskTestEnv();
  api = createApiServer({
    auth: TEST_AUTH,
    eventLog: env.eventLog,
    version: 'test',
    teamService: env.teamService,
  });
  const address = await api.listen({ host: '127.0.0.1', port: 0 });
  baseUrl = `http://127.0.0.1:${address.port}`;
});

afterEach(async () => {
  await api?.close();
  await env?.close();
});

async function post(route: string, body: unknown): Promise<{ status: number; body: any }> {
  const response = await authFetch(`${baseUrl}${route}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  return { status: response.status, body: await response.json() };
}

describe('POST /api/teams/:name/messages', () => {
  it('默认发布只落一条可投影的频道事件，不投递或唤醒 Agent', async () => {
    await post('/api/teams', { name: 'research' });

    const posted = await post('/api/teams/research/messages', {
      text: '周知：今晚发布',
      projectId: 'prj_release',
    });

    assert.equal(posted.status, 202, JSON.stringify(posted.body));
    assert.deepEqual(posted.body, {
      team: 'research',
      eventId: posted.body.eventId,
      mode: 'publish',
      deliveredTo: [],
      undelivered: [],
    });
    assert.match(posted.body.eventId, /^evt_/);
    assert.deepEqual(env.delivered, []);

    const events = await env.eventLog.query({
      teamId: 'research',
      types: [TEAM_EVENT_TYPES.channelMessage],
    });
    assert.equal(events.length, 1);
    assert.equal(events[0]!.actor, 'human');
    assert.equal(events[0]!.projectId, 'prj_release');
    assert.deepEqual(events[0]!.payload, { text: '周知：今晚发布', mention: null });
  });

  it('@成员按 id 或名称解析团队实例，并通过既有 dispatcher 定向唤醒一人', async () => {
    await post('/api/teams', { name: 'research', members: [{ name: 'digger' }] });
    const instantiated = await post('/api/teams/research/instantiate', {
      member: 'digger',
      cwd: env.tasksRoot,
    });
    const agentId = instantiated.body.agent.id as string;

    const posted = await post('/api/teams/research/messages', {
      text: '请复核引用',
      mention: 'research-digger',
    });

    assert.equal(posted.status, 202, JSON.stringify(posted.body));
    assert.equal(posted.body.mode, 'mention');
    assert.equal(posted.body.recipient, agentId);
    assert.deepEqual(posted.body.deliveredTo, [agentId]);
    assert.deepEqual(posted.body.undelivered, []);
    assert.equal(env.delivered.length, 1);
    assert.equal(env.delivered[0]!.agentId, agentId);
    assert.match(env.delivered[0]!.message.text, /【团队频道 @你】research/);
    assert.match(env.delivered[0]!.message.text, /不是任务指派/);

    const event = (
      await env.eventLog.query({ teamId: 'research', types: [TEAM_EVENT_TYPES.channelMessage] })
    )[0]!;
    assert.deepEqual(event.payload, {
      text: '请复核引用',
      mention: 'research-digger',
      recipient: agentId,
    });
  });

  it('@非成员不吞成成功：频道事件仍先落库，响应如实列入 undelivered', async () => {
    await post('/api/teams', { name: 'research' });
    const outsider = await env.createAgent({ name: 'outsider' });

    const posted = await post('/api/teams/research/messages', {
      text: '请处理',
      mention: outsider.id,
    });

    assert.equal(posted.status, 202, JSON.stringify(posted.body));
    assert.equal(posted.body.mode, 'mention');
    assert.deepEqual(posted.body.deliveredTo, []);
    assert.equal(posted.body.undelivered.length, 1);
    assert.equal(posted.body.undelivered[0].agentId, outsider.id);
    assert.match(posted.body.undelivered[0].reason, /不属于团队/);
    assert.deepEqual(env.delivered, []);
    assert.equal(
      (await env.eventLog.query({ teamId: 'research', types: [TEAM_EVENT_TYPES.channelMessage] }))
        .length,
      1,
    );
  });

  it('@disabled/error 成员遵循 wakesOnMessage 判据，不唤醒并如实返回原因', async () => {
    await post('/api/teams', {
      name: 'research',
      members: [{ name: 'disabled-worker' }, { name: 'error-worker' }],
    });
    const disabled = await post('/api/teams/research/instantiate', {
      member: 'disabled-worker',
      cwd: env.tasksRoot,
    });
    const errored = await post('/api/teams/research/instantiate', {
      member: 'error-worker',
      cwd: env.tasksRoot,
    });
    await env.agentStore.transitionState(disabled.body.agent.id, ['sleeping'], 'disabled');
    await env.agentStore.transitionState(errored.body.agent.id, ['sleeping'], 'error');

    for (const target of [disabled.body.agent.id, errored.body.agent.id] as string[]) {
      const posted = await post('/api/teams/research/messages', { text: '请处理', mention: target });
      assert.equal(posted.status, 202, JSON.stringify(posted.body));
      assert.deepEqual(posted.body.deliveredTo, []);
      assert.equal(posted.body.undelivered[0].agentId, target);
      assert.match(posted.body.undelivered[0].reason, /不会唤醒/);
    }
    assert.deepEqual(env.delivered, []);
    assert.equal(
      (await env.eventLog.query({ teamId: 'research', types: [TEAM_EVENT_TYPES.channelMessage] }))
        .length,
      2,
    );
  });

  it('dispatcher 投递异常不抹掉频道事件，并在 202 响应里返回失败原因', async () => {
    await post('/api/teams', { name: 'research', members: [{ name: 'digger' }] });
    const instantiated = await post('/api/teams/research/instantiate', {
      member: 'digger',
      cwd: env.tasksRoot,
    });
    const agentId = instantiated.body.agent.id as string;
    env.failNextSendTo = agentId;

    const posted = await post('/api/teams/research/messages', {
      text: '请处理',
      mention: agentId,
    });

    assert.equal(posted.status, 202, JSON.stringify(posted.body));
    assert.deepEqual(posted.body.deliveredTo, []);
    assert.equal(posted.body.undelivered[0].agentId, agentId);
    assert.match(posted.body.undelivered[0].reason, /假投递/);
    assert.equal(
      (await env.eventLog.query({ teamId: 'research', types: [TEAM_EVENT_TYPES.channelMessage] }))
        .length,
      1,
    );
  });

  it('请协调者优先解析该团队活 Leader，并把目标与解析依据写进事件', async () => {
    await post('/api/teams', {
      name: 'research',
      members: [{ name: 'lead', role: 'leader' }],
    });
    const leader = await post('/api/teams/research/instantiate', {
      member: 'lead',
      cwd: env.tasksRoot,
    });
    await env.createAgent({ name: 'manager', role: 'manager' });

    const posted = await post('/api/teams/research/messages', {
      text: '请安排人复核',
      coordinator: true,
    });

    const leaderId = leader.body.agent.id as string;
    assert.equal(posted.status, 202, JSON.stringify(posted.body));
    assert.equal(posted.body.mode, 'coordinator');
    assert.equal(posted.body.recipient, leaderId);
    assert.equal(posted.body.resolution, 'team_leader');
    assert.deepEqual(posted.body.deliveredTo, [leaderId]);
    assert.equal(env.delivered[0]!.agentId, leaderId);
    assert.match(env.delivered[0]!.message.text, /【团队频道·请协调者】research/);

    const event = (
      await env.eventLog.query({ teamId: 'research', types: [TEAM_EVENT_TYPES.channelMessage] })
    )[0]!;
    assert.deepEqual(event.payload, {
      text: '请安排人复核',
      mention: leaderId,
      coordinator: true,
      recipient: leaderId,
      resolution: 'team_leader',
    });
  });

  it('团队没有 Leader 时请协调者回落 Workspace Manager，且不受团队成员限制', async () => {
    await post('/api/teams', { name: 'research' });
    const manager = await env.createAgent({ name: 'manager', role: 'manager' });

    const posted = await post('/api/teams/research/messages', {
      text: '请决定谁来做',
      coordinator: true,
    });

    assert.equal(posted.status, 202, JSON.stringify(posted.body));
    assert.equal(posted.body.mode, 'coordinator');
    assert.equal(posted.body.recipient, manager.id);
    assert.equal(posted.body.resolution, 'team_has_no_leader_fallback_manager');
    assert.deepEqual(posted.body.deliveredTo, [manager.id]);
    assert.equal(env.delivered[0]!.agentId, manager.id);

    const event = (
      await env.eventLog.query({ teamId: 'research', types: [TEAM_EVENT_TYPES.channelMessage] })
    )[0]!;
    assert.equal(event.payload.recipient, manager.id);
    assert.equal(event.payload.resolution, 'team_has_no_leader_fallback_manager');
  });

  it('Leader 与 Manager 都不存在时仍保留协调请求，并明确返回未投递', async () => {
    await post('/api/teams', { name: 'research' });

    const posted = await post('/api/teams/research/messages', {
      text: '请协调',
      coordinator: true,
    });

    assert.equal(posted.status, 202, JSON.stringify(posted.body));
    assert.equal(posted.body.resolution, 'team_has_no_leader_fallback_manager');
    assert.deepEqual(posted.body.deliveredTo, []);
    assert.match(posted.body.undelivered[0].reason, /没有可解析的协调者/);
    const event = (
      await env.eventLog.query({ teamId: 'research', types: [TEAM_EVENT_TYPES.channelMessage] })
    )[0]!;
    assert.equal(event.payload.recipient, null);
    assert.equal(event.payload.resolution, 'team_has_no_leader_fallback_manager');
  });

  it('团队不存在时返回中文 404，不制造频道事件', async () => {
    const posted = await post('/api/teams/missing/messages', { text: 'hello' });
    assert.equal(posted.status, 404);
    assert.match(posted.body.error.message, /找不到团队.*missing/);
    assert.equal((await env.eventLog.query({ types: [TEAM_EVENT_TYPES.channelMessage] })).length, 0);
  });

  it('只接受 human actor，mention/coordinator 互斥，且 strict schema 拒绝打断与广播字段', async () => {
    await post('/api/teams', { name: 'research' });

    const both = await post('/api/teams/research/messages', {
      text: 'x',
      mention: 'someone',
      coordinator: true,
    });
    assert.equal(both.status, 400);
    assert.match(both.body.error.message, /mention.*coordinator|coordinator.*mention/);

    const agentActor = await post('/api/teams/research/messages', {
      text: 'x',
      actor: 'agent:agt_1',
    });
    assert.equal(agentActor.status, 400);
    assert.match(agentActor.body.error.message, /send_message/);

    for (const forbidden of [{ interrupt: true }, { broadcast: true }]) {
      const rejected = await post('/api/teams/research/messages', { text: 'x', ...forbidden });
      assert.equal(rejected.status, 400);
      assert.match(rejected.body.error.message, /未知字段/);
    }
  });

  it('幂等键按 post_*_message 纪律作用于 actor+team，事件与投递副作用都只发生一次', async () => {
    await post('/api/teams', { name: 'research', members: [{ name: 'digger' }] });
    const instantiated = await post('/api/teams/research/instantiate', {
      member: 'digger',
      cwd: env.tasksRoot,
    });

    const request = {
      text: '只处理一次',
      mention: instantiated.body.agent.id,
      idempotencyKey: 'retry-1',
    };
    const first = await post('/api/teams/research/messages', request);
    const second = await post('/api/teams/research/messages', request);

    assert.equal(first.status, 202, JSON.stringify(first.body));
    assert.equal(second.status, 202, JSON.stringify(second.body));
    assert.deepEqual(second.body, first.body);
    assert.equal(env.delivered.length, 1);
    assert.equal(
      (await env.eventLog.query({ teamId: 'research', types: [TEAM_EVENT_TYPES.channelMessage] }))
        .length,
      1,
    );
    assert.ok(
      await env.eventLog.findByIdempotencyKey(
        'post_human_team_channel_message:human:research:retry-1',
      ),
    );
  });
});
