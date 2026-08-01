import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createTaskTestEnv, type TaskTestEnv } from '../helpers/task-env.js';
import { CoagentError } from '../../src/shared/errors.js';
import { CONVERSATION_EVENT_TYPES, TASK_EVENT_TYPES } from '../../src/kernel/tasks/events.js';
import { SPACE_EVENT_TYPES } from '../../src/kernel/spaces/events.js';

/**
 * 厂商池冻结闸：任务域消费侧（11 号票阶段二票面第 4 条；SPEC §2 约束 2、§6）。
 *
 * 上游（rate_limit 播报 → 池冻结 → 通知 → 解冻）由 quota-freeze.test.ts /
 * vendor-pools.test.ts 钉住；这里钉的是闸门下游的两条派单路：
 *
 *   - Manager 经 MCP 的 delegate_task 与人的 delegate() → 同一个 doDelegate；
 *   - 人直派（startWork --direct / 显式 --agent）→ routeWorker 选完人后的同一道闸。
 *
 * 核心性质：**冻结时的拒绝是零物化的**——任务记录、目录、空间、消息一个都不建，
 * 也不留 delegate_failed 噪音事件（那不是"派单失败"，是"压根没派"）。
 */

let env: TaskTestEnv;

beforeEach(async () => {
  env = await createTaskTestEnv();
});

afterEach(async () => {
  await env.close();
});

const RESET_AT = Math.floor(Date.now() / 1000) + 3600;

async function assertQuotaFrozen(promise: Promise<unknown>, vendor: string): Promise<void> {
  await assert.rejects(promise, (error: unknown) => {
    assert.ok(error instanceof CoagentError, `实得 ${String(error)}`);
    assert.equal(error.code, 'quota_frozen');
    assert.equal(error.details?.vendor, vendor);
    assert.equal(error.details?.resetAtEpochSec, RESET_AT);
    assert.match(error.message, /冻结/);
    return true;
  });
}

describe('冻结闸：delegate（Manager 与人共用的一道闸）', () => {
  it('冻结时 delegate 返回 quota_frozen，且零物化（先证基线查询非空）', async () => {
    const worker = await env.createAgent({ name: 'w1' });

    // 基线：先成功派一单，证明下面的"数量不变"断言查的是会动的对象——
    // 空集会说谎：对一个永远为 0 的查询断言"还是 0"什么也证明不了。
    const baseline = await env.taskService.delegate({
      title: '基线任务',
      spec: '先派一单证明链路是通的。',
      assignee: worker.id,
      delegatedBy: 'human',
    });
    assert.equal((await env.taskService.list()).length, 1);
    assert.equal(env.delivered.length, 1);
    assert.equal(fs.readdirSync(env.tasksRoot).length, 1);
    const baselineTaskEvents = (
      await env.eventLog.query({ types: [TASK_EVENT_TYPES.created] })
    ).length;
    const baselineSpaceEvents = (
      await env.eventLog.query({ types: [SPACE_EVENT_TYPES.created] })
    ).length;

    env.quota.freeze('claude-code', RESET_AT);
    await assertQuotaFrozen(
      env.taskService.delegate({
        title: '冻结期间的派单',
        spec: '这一单必须被闸门拦下。',
        assignee: worker.id,
        delegatedBy: 'human',
      }),
      'claude-code',
    );

    // 零物化：任务 / 目录 / 空间 / 消息全不多一件，也没有 delegate_failed 噪音
    assert.equal((await env.taskService.list()).length, 1, '任务记录不能多');
    assert.deepEqual(fs.readdirSync(env.tasksRoot), [baseline.dir.split(/[\\/]/).pop()!], '任务目录不能多');
    assert.equal(env.delivered.length, 1, 'Worker 不能被通知');
    assert.equal(
      (await env.eventLog.query({ types: [TASK_EVENT_TYPES.created] })).length,
      baselineTaskEvents,
      '不能多 task.lifecycle.created',
    );
    assert.equal(
      (await env.eventLog.query({ types: [SPACE_EVENT_TYPES.created] })).length,
      baselineSpaceEvents,
      '不能多空间',
    );
    assert.equal(
      (await env.eventLog.query({ types: [TASK_EVENT_TYPES.delegateFailed] })).length,
      0,
      '冻结拒绝不是"派单失败"，不留 delegate_failed',
    );
  });

  it('Manager 的派单（delegatedBy 是 Agent）过同一道闸：冻结同样 quota_frozen 零物化', async () => {
    // MCP 的 delegate_task 落在同一个 delegate()/doDelegate 上（manager-delegation.test.ts
    // 钉 MCP → service 的接线），这里钉的是"派单方是 Agent 时闸门一样拦"。
    const manager = await env.createAgent({ name: 'm1', role: 'manager' });
    const worker = await env.createAgent({ name: 'w1' });

    env.quota.freeze('claude-code', RESET_AT);
    await assertQuotaFrozen(
      env.taskService.delegate({
        title: 'Manager 的子任务',
        spec: 'Manager 拆出来的活。',
        assignee: worker.id,
        delegatedBy: `agent:${manager.id}`,
      }),
      'claude-code',
    );
    assert.equal((await env.taskService.list()).length, 0);
    assert.equal(env.delivered.length, 0);
  });

  it('解冻后同一请求成功', async () => {
    const worker = await env.createAgent({ name: 'w1' });
    const input = {
      title: '等解冻的活',
      spec: '冻结时派不出去，解冻后同一请求必须能派出去。',
      assignee: worker.id,
      delegatedBy: 'human',
    };

    env.quota.freeze('claude-code', RESET_AT);
    await assertQuotaFrozen(env.taskService.delegate(input), 'claude-code');

    env.quota.unfreeze('claude-code');
    const task = await env.taskService.delegate(input);
    assert.equal(task.status, 'assigned');
    assert.equal(env.delivered.length, 1);
  });

  it('其他厂商池冻结不影响本厂商派单（多厂商额度互独立是结构性红利）', async () => {
    const claudeWorker = await env.createAgent({ name: 'w1', vendor: 'claude-code' });
    const codexWorker = await env.createAgent({ name: 'w2', vendor: 'codex' });

    env.quota.freeze('codex', RESET_AT);

    const task = await env.taskService.delegate({
      title: 'claude 照常接单',
      spec: 'codex 池冻结与 claude 池无关。',
      assignee: claudeWorker.id,
      delegatedBy: 'human',
    });
    assert.equal(task.status, 'assigned');

    await assertQuotaFrozen(
      env.taskService.delegate({
        title: 'codex 被拦',
        spec: '这一单必须被闸门拦下。',
        assignee: codexWorker.id,
        delegatedBy: 'human',
      }),
      'codex',
    );
    assert.equal((await env.taskService.list()).length, 1, '只有 claude 那一单落了地');
  });

  it('重放命中幂等缓存时不重复判冻（重放是零副作用的结果返还）', async () => {
    const worker = await env.createAgent({ name: 'w1' });
    const input = {
      title: '带幂等键的派单',
      spec: '客户端会重试这一单。',
      assignee: worker.id,
      delegatedBy: 'human',
      idempotencyKey: 'retry-1',
    };

    const first = await env.taskService.delegate(input);
    const callsAfterFirst = env.quota.assertCalls.length;
    assert.ok(callsAfterFirst >= 1, '前提：首次派单判过冻');

    // 首次派单成功之后厂商才耗尽——这时客户端的重试（同键同内容）必须拿到
    // 第一次的结果，而不是 quota_frozen：那一单**已经派出去了**。
    env.quota.freeze('claude-code', RESET_AT);
    const replayed = await env.taskService.delegate(input);
    assert.equal(replayed.id, first.id, '重放必须命中缓存，返回同一单');
    assert.equal(
      env.quota.assertCalls.length,
      callsAfterFirst,
      '重放命中缓存不得再判冻',
    );

    //  sanity：同内容换把钥匙 = 一次新的派单，照样被闸门拦下
    await assertQuotaFrozen(
      env.taskService.delegate({ ...input, idempotencyKey: 'retry-2' }),
      'claude-code',
    );
  });
});

describe('冻结闸：人直派（routeWorker 选完人后的同一道闸）', () => {
  it('自动路由与显式 --agent 都被拦，且连会话都不建', async () => {
    const worker = await env.createAgent({ name: 'w1' });
    env.quota.freeze('claude-code', RESET_AT);

    // 自动路由（唯一可用 Worker）
    await assertQuotaFrozen(
      env.taskService.startWork({ request: '直派：自动路由到唯一 Worker', direct: true }),
      'claude-code',
    );
    // 显式指定执行者
    await assertQuotaFrozen(
      env.taskService.startWork({ request: '直派：显式指定', assignee: worker.name, direct: true }),
      'claude-code',
    );

    // 零物化延伸到会话层：routeWorker 在建 Conversation 之前，冻结拒绝后
    // 连一条空人机频道都不留
    assert.equal(
      (await env.eventLog.query({ types: [CONVERSATION_EVENT_TYPES.created] })).length,
      0,
      '冻结拒绝不能留下空会话',
    );
    assert.equal((await env.taskService.list()).length, 0);
    assert.deepEqual(fs.readdirSync(env.tasksRoot), []);
    assert.equal(env.delivered.length, 0);

    // 解冻后直派恢复
    env.quota.unfreeze('claude-code');
    const started = await env.taskService.startWork({
      request: '解冻后的直派',
      assignee: worker.name,
      direct: true,
    });
    assert.ok(started.task !== null);
    assert.equal(started.routing.mode, 'direct');
  });
});
