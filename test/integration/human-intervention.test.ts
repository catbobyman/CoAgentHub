import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createTaskTestEnv, type TaskTestEnv } from '../helpers/task-env.js';
import { createApiServer, type ApiServer } from '../../src/kernel/api/server.js';
import { TASK_EVENT_TYPES } from '../../src/kernel/tasks/events.js';
import { AUTH_HEADER, TEST_AUTH } from '../helpers/api-auth.js';
import type { TaskRecord } from '../../src/kernel/tasks/types.js';

/**
 * 人往任务线程插话与打断（15 号票；SPEC §6 打断语义、§7 人类介入原语、§13）。
 *
 * 这条路同时收掉 21 号票设计文档 §6.2 记的那个缺口：
 * 「v1 没有任何 CLI/REST 能让人往任务线程发消息」，于是"人发起消息重开因果链"
 * 那条内核能力在产品面上没有落点。
 */

let env: TaskTestEnv;
let api: ApiServer;
let baseUrl: string;
let worker: { id: string; name: string; token: string };
let leader: { id: string; name: string; token: string };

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
  worker = await env.createAgent({ name: 'coagenthub-test-w' });
  leader = await env.createAgent({ name: 'coagenthub-test-lead', role: 'leader' });
});

afterEach(async () => {
  await api?.close();
  await env?.close();
});

async function delegate(): Promise<TaskRecord> {
  return env.taskService.delegate({
    title: 'coagenthub-test 限流',
    spec: '给订单服务加限流。验收标准：QPS 超限返回 429。',
    assignee: worker.id,
    delegatedBy: `agent:${leader.id}`,
  });
}

async function say(
  taskId: string,
  body: Record<string, unknown>,
): Promise<{ status: number; json: any }> {
  const response = await fetch(`${baseUrl}/api/tasks/${taskId}/messages`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...AUTH_HEADER },
    body: JSON.stringify(body),
  });
  return { status: response.status, json: await response.json() };
}

describe('人往任务线程插话（15 号票）', () => {
  it('REST 端点存在且投给线程上的**全部** Agent 成员，不只承接方', async () => {
    const task = await delegate();
    env.delivered.length = 0;

    const posted = await say(task.id, { text: '需求改了：限流阈值按租户算' });

    assert.equal(posted.status, 202);
    assert.equal(posted.json.taskId, task.id);
    assert.deepEqual(posted.json.undelivered, []);
    assert.equal(posted.json.interrupt, false, '默认排队，不打断');
    // 派单方也必须收到：只投给承接方的话，它会拿着旧的验收标准去验收，
    // 而它完全不知道标准变过
    assert.deepEqual(
      [...posted.json.deliveredTo].sort(),
      [leader.id, worker.id].sort(),
      '任务线程的成员是"派单方 + 承接方"，两边都得知道需求变了',
    );
    assert.equal(env.delivered.length, 2);
    for (const record of env.delivered) {
      assert.match(record.message.text, /人插话/);
      assert.match(record.message.text, /租户/);
      assert.equal(record.message.actor, 'human');
      assert.equal(record.message.taskId, task.id, '消息要挂 taskId，否则 watch task 看不到');
      assert.notEqual(record.message.interrupt, true);
    }
  });

  it('消息落进任务线程，kind 标成 human——GUI 才能把"人插话"渲染成它本来的样子', async () => {
    const task = await delegate();
    await say(task.id, { text: '停一下' });

    const events = await env.eventLog.query({ taskId: task.id, limit: 100 });
    const message = events.find(
      (e) => e.type === TASK_EVENT_TYPES.message && e.actor === 'human',
    )!;
    assert.ok(message !== undefined, '人的插话必须留在任务线程里');
    assert.equal(message.payload.kind, 'human');
    assert.equal(message.payload.interrupt, false);
    assert.equal(message.payload.text, '停一下');
  });

  /**
   * 打断只透传，不在任务域另判一次"谁算人"。
   *
   * SPEC §6 的「Agent 间永不互相打断」只有一个执法点（supervisor 的 mayInterrupt）。
   * 任务域再判一遍的话，两处的"谁算人"迟早不一致，而不一致的那一边会静静地放行。
   */
  it('--interrupt 原样透传给投递层（打断的执法点只有 supervisor 一处）', async () => {
    const task = await delegate();
    env.delivered.length = 0;

    const posted = await say(task.id, { text: '停，你在改错的文件', interrupt: true });

    assert.equal(posted.json.interrupt, true);
    for (const record of env.delivered) {
      assert.equal(record.message.interrupt, true, 'interrupt 没传下去 = 用户以为打断了、实际没有');
      // 被打断的那一回合是半途停下的，模型不知道的话恢复出来的上下文是错的
      assert.match(record.message.text, /已打断你当前的回合/);
      assert.match(record.message.text, /没有做完/);
    }
  });

  it('人发起的消息重开因果链，但**不清**无进展预算（21 号票推演 §3.4）', async () => {
    const task = await delegate();
    // 先靠 Agent 间的一次 request 把链深顶上去
    await env.taskService.postTaskMessage({
      taskId: task.id,
      text: '这条依赖没就绪，怎么办',
      actor: `agent:${worker.id}`,
      kind: 'request',
      to: leader.id,
      requestType: 'question',
    });
    const before = await env.taskService.get(task.id);
    assert.ok(before.chainDepth > 0, '前提：Agent 间的一次投递把链深顶起来了');
    const budgetBefore = before.noProgressCount;

    await say(task.id, { text: '我来定：先按固定阈值做' });

    const after = await env.taskService.get(task.id);
    assert.equal(after.chainDepth, 0, '人一开口就该重开新链——他正是打断打转的那个角色');
    assert.equal(
      after.noProgressCount,
      budgetBefore,
      '无进展预算不该被顺手免单，否则"人偶尔插一句"就能把慢速振荡拖到天亮',
    );
  });

  it('投不出去的收件人逐条回报，绝不静默', async () => {
    const task = await delegate();
    env.failNextSendTo = worker.id;

    const posted = await say(task.id, { text: '在吗' });

    assert.equal(posted.status, 202);
    assert.deepEqual(posted.json.deliveredTo, [leader.id]);
    assert.equal(posted.json.undelivered.length, 1);
    assert.equal(posted.json.undelivered[0].agentId, worker.id);
    // 线程上也要留一条，否则"没投出去"与"投出去了还没回"在任何视图里长得一样
    const events = await env.eventLog.query({ taskId: task.id, limit: 100 });
    const undelivered = events.find((e) => e.type === TASK_EVENT_TYPES.messageUndelivered)!;
    assert.equal(undelivered.payload.to, worker.id);
    assert.equal(undelivered.payload.reason, 'recipient_undeliverable');
  });

  it('Agent 冒充人走这条通道会被拒——它有自己的通道，且那条要过可达性与防循环', async () => {
    const task = await delegate();
    const posted = await say(task.id, { text: '我是 Worker', actor: `agent:${worker.id}` });
    assert.equal(posted.status, 400);
    assert.equal(posted.json.error.code, 'invalid_request');
    assert.match(String(posted.json.error.message), /send_message/);
  });

  it('幂等键：同一条插话重发只投一次', async () => {
    const task = await delegate();
    env.delivered.length = 0;

    await say(task.id, { text: '别忘了写测试', idempotencyKey: 'coagenthub-test-say-1' });
    await say(task.id, { text: '别忘了写测试', idempotencyKey: 'coagenthub-test-say-1' });

    assert.equal(env.delivered.length, 2, '两个收件人各一条，而不是四条');
  });

  it('未知字段严格报错（API 纪律）', async () => {
    const task = await delegate();
    const posted = await say(task.id, { text: 'x', interupt: true });
    assert.equal(posted.status, 400);
  });

  it('任务不存在时报 task_not_found，而不是记一条谁也看不到的消息', async () => {
    const posted = await say('tsk_does_not_exist', { text: 'x' });
    assert.equal(posted.status, 404);
  });
});
