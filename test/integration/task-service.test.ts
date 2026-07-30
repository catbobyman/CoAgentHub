import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createTestDb, type TestDb } from '../helpers/db.js';
import { removeTempDir } from '../helpers/tmpdir.js';
import { EventLog } from '../../src/kernel/events/event-log.js';
import { TaskService } from '../../src/kernel/tasks/service.js';
import { CollaborationSpaceService } from '../../src/kernel/spaces/service.js';
import { TASK_EVENT_TYPES, NOTIFICATION_TASK_EVENT_TYPES } from '../../src/kernel/tasks/events.js';
import { taskDirLayout } from '../../src/kernel/tasks/directory.js';
import { CoagentError } from '../../src/shared/errors.js';
import type { AgentDispatcher, TaskAgentRef } from '../../src/kernel/tasks/types.js';

/**
 * 任务领域服务：delegate 原子化 + 状态机执法（SPEC §8、§10）。
 *
 * 这是 03 号票的心脏。被替换掉的只有"把消息投给 Agent"这一步——
 * 那一步的真实实现是 AgentSupervisor（02 号票已验），这里换成可编程的假投递，
 * 才好制造"投递失败"来验回滚。DB 是真 Postgres（PGlite），文件是真文件。
 */

let testDb: TestDb;
let eventLog: EventLog;
let tasksRoot: string;
let service: TaskService;

/** 可编程的假投递方：记录收到什么、可按需抛错。 */
interface FakeDispatcher extends AgentDispatcher {
  delivered: Array<{ agentId: string; text: string; taskId: string | null | undefined }>;
  failNextSend: string | null;
  agents: TaskAgentRef[];
}

function createFakeDispatcher(): FakeDispatcher {
  const dispatcher: FakeDispatcher = {
    delivered: [],
    failNextSend: null,
    agents: [
      { id: 'agt_w1', name: 'w1', role: 'worker', state: 'sleeping', teamId: null, projectId: null },
    ],
    async get(idOrName) {
      const found = dispatcher.agents.find((a) => a.id === idOrName || a.name === idOrName);
      if (!found) throw new CoagentError('agent_not_found', `找不到 Agent "${idOrName}"`);
      return found;
    },
    async list(filter) {
      return dispatcher.agents.filter((a) => filter.role === undefined || a.role === filter.role);
    },
    async send(idOrName, message) {
      if (dispatcher.failNextSend !== null) {
        const reason = dispatcher.failNextSend;
        dispatcher.failNextSend = null;
        throw new CoagentError('precondition_failed', reason);
      }
      const agent = await dispatcher.get(idOrName);
      dispatcher.delivered.push({ agentId: agent.id, text: message.text, taskId: message.taskId });
      return agent;
    },
  };
  return dispatcher;
}

let dispatcher: FakeDispatcher;

beforeEach(async () => {
  testDb = await createTestDb();
  eventLog = new EventLog(testDb.db);
  tasksRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent-tasks-'));
  dispatcher = createFakeDispatcher();
  // 协作空间服务用真实现：它没有外部副作用，而"任务线程的成员表到底写进去了没有"
  // 正是 24 号票要验的东西，假掉它等于不验。
  const spaces = new CollaborationSpaceService({ db: testDb.db, eventLog, agents: dispatcher });
  service = new TaskService({ db: testDb.db, eventLog, tasksRoot, agents: dispatcher, spaces });
});

afterEach(async () => {
  await testDb?.close();
  removeTempDir(tasksRoot);
});

const delegate = (overrides: Partial<Parameters<TaskService['delegate']>[0]> = {}) =>
  service.delegate({
    title: '写一份 X 调研报告',
    spec: '调研 X，给出 3 条结论。',
    assignee: 'w1',
    delegatedBy: 'human',
    ...overrides,
  });

describe('delegate 原子化 (SPEC §10)', () => {
  it('一次调用同时落地：DB 记录、目录骨架、任务线程、投递给 Worker', async () => {
    const task = await delegate();

    assert.equal(task.status, 'assigned');
    assert.equal(task.assigneeAgentId, 'agt_w1');

    // 目录骨架
    const layout = taskDirLayout(task.dir);
    assert.ok(fs.existsSync(layout.spec));
    assert.ok(fs.existsSync(layout.progress));
    assert.match(fs.readFileSync(layout.spec, 'utf8'), /给出 3 条结论/);

    // 任务线程：事件按 taskId 投影得到
    const thread = await eventLog.query({ taskId: task.id });
    const types = thread.map((e) => e.type);
    assert.ok(types.includes(TASK_EVENT_TYPES.created));
    assert.ok(types.includes(TASK_EVENT_TYPES.delegated));

    // 投递：Worker 真的被通知了，且消息挂在这个任务上
    assert.equal(dispatcher.delivered.length, 1);
    assert.equal(dispatcher.delivered[0]!.agentId, 'agt_w1');
    assert.equal(dispatcher.delivered[0]!.taskId, task.id);
    assert.match(dispatcher.delivered[0]!.text, /写一份 X 调研报告/);
    assert.match(dispatcher.delivered[0]!.text, new RegExp(task.id));
  });

  it('投递失败即全回滚：没有 DB 记录、没有目录，且留下失败事件说明原因', async () => {
    dispatcher.failNextSend = 'Worker 的 CLI 没装好';
    await assert.rejects(delegate(), CoagentError);

    const tasks = await service.list();
    assert.equal(tasks.length, 0, '任务记录必须被回滚');

    const leftovers = fs.readdirSync(tasksRoot);
    assert.deepEqual(leftovers, [], `任务目录必须被清干净，实得 ${leftovers.join('、')}`);

    const failures = await eventLog.query({ types: [TASK_EVENT_TYPES.delegateFailed] });
    assert.equal(failures.length, 1);
    assert.match(String(failures[0]!.payload.reason), /CLI 没装好/);
  });

  it('派单目标不存在时什么都不建——错误挡在建记录之前', async () => {
    await assert.rejects(delegate({ assignee: '不存在的人' }), (error: unknown) => {
      assert.ok(error instanceof CoagentError);
      assert.equal(error.code, 'agent_not_found');
      return true;
    });
    assert.equal((await service.list()).length, 0);
    assert.deepEqual(fs.readdirSync(tasksRoot), []);
  });

  it('带 conversationId 时经 conversation_links 关联，而不是往任务表塞外键', async () => {
    const conversation = await service.createConversation({ title: '聊聊 X', createdBy: 'human' });
    const task = await delegate({ conversationId: conversation.id });

    const links = await service.listConversationLinks(conversation.id);
    assert.deepEqual(links, [{ targetType: 'task', targetId: task.id }]);
  });
});

describe('任务状态机执法 (SPEC §8.3)', () => {
  it('主干：ack → 写 result.md → submit → 人工验收 → completed', async () => {
    const task = await delegate();

    const acked = await service.ack({ taskId: task.id, agentId: 'agt_w1', actor: 'agent:agt_w1' });
    assert.equal(acked.status, 'in_progress');

    fs.writeFileSync(
      taskDirLayout(task.dir).result,
      '状态：SUCCESS\n\n## 摘要\n\n三条结论已写进 deliverables/report.md。\n',
      'utf8',
    );

    const submitted = await service.submit({
      taskId: task.id,
      agentId: 'agt_w1',
      actor: 'agent:agt_w1',
    });
    assert.equal(submitted.task.status, 'submitted');
    assert.equal(submitted.task.resultStatus, 'SUCCESS');
    assert.match(String(submitted.task.resultSummary), /三条结论/);

    // 需人工验收 → 进 Inbox（notification.* 投影）
    const notifications = await eventLog.query({
      types: [NOTIFICATION_TASK_EVENT_TYPES.reviewRequired],
    });
    assert.equal(notifications.length, 1);
    assert.equal(notifications[0]!.taskId, task.id);

    const completed = await service.accept({ taskId: task.id, actor: 'human' });
    assert.equal(completed.status, 'completed');
  });

  it('没 ack 就 submit 报 invalid_transition，状态原地不动', async () => {
    const task = await delegate();
    fs.writeFileSync(taskDirLayout(task.dir).result, '状态：SUCCESS\n\n干完了。', 'utf8');

    await assert.rejects(
      service.submit({ taskId: task.id, agentId: 'agt_w1', actor: 'agent:agt_w1' }),
      (error: unknown) => {
        assert.ok(error instanceof CoagentError);
        assert.equal(error.code, 'invalid_transition');
        return true;
      },
    );
    assert.equal((await service.get(task.id)).status, 'assigned');
  });

  it('result.md 没写对时提交被拒，任务留在 in_progress 等它改', async () => {
    const task = await delegate();
    await service.ack({ taskId: task.id, agentId: 'agt_w1', actor: 'agent:agt_w1' });

    await assert.rejects(
      service.submit({ taskId: task.id, agentId: 'agt_w1', actor: 'agent:agt_w1' }),
      (error: unknown) => {
        assert.ok(error instanceof CoagentError);
        assert.equal(error.code, 'invalid_request');
        assert.match(error.message, /状态：SUCCESS/);
        return true;
      },
    );
    assert.equal((await service.get(task.id)).status, 'in_progress');
  });

  it('result.md 报 BLOCKED 时内核把任务转阻塞，并通知人', async () => {
    const task = await delegate();
    await service.ack({ taskId: task.id, agentId: 'agt_w1', actor: 'agent:agt_w1' });
    fs.writeFileSync(
      taskDirLayout(task.dir).result,
      '状态：BLOCKED\n\n缺少上游接口文档。',
      'utf8',
    );

    const submitted = await service.submit({
      taskId: task.id,
      agentId: 'agt_w1',
      actor: 'agent:agt_w1',
    });
    assert.equal(submitted.task.status, 'blocked');
    assert.equal(submitted.success, false);

    const notifications = await eventLog.query({
      types: [NOTIFICATION_TASK_EVENT_TYPES.blocked],
    });
    assert.equal(notifications.length, 1);
  });

  it('非成功结果不能直接验收通过；人显式 force 才放行（人是最高协调者）', async () => {
    const task = await delegate();
    await service.ack({ taskId: task.id, agentId: 'agt_w1', actor: 'agent:agt_w1' });
    fs.writeFileSync(taskDirLayout(task.dir).result, '状态：REVISION_NEEDED\n\n只做了一半。', 'utf8');
    await service.submit({ taskId: task.id, agentId: 'agt_w1', actor: 'agent:agt_w1' });

    await assert.rejects(service.accept({ taskId: task.id, actor: 'human' }), (error: unknown) => {
      assert.ok(error instanceof CoagentError);
      assert.equal(error.code, 'conflict');
      return true;
    });

    const forced = await service.accept({ taskId: task.id, actor: 'human', force: true });
    assert.equal(forced.status, 'completed');
  });

  it('打回即回炉：submitted → revision → assigned，并把修订要求投递给 Worker', async () => {
    const task = await delegate();
    await service.ack({ taskId: task.id, agentId: 'agt_w1', actor: 'agent:agt_w1' });
    fs.writeFileSync(taskDirLayout(task.dir).result, '状态：SUCCESS\n\n干完了。', 'utf8');
    await service.submit({ taskId: task.id, agentId: 'agt_w1', actor: 'agent:agt_w1' });

    const back = await service.requestRevision({
      taskId: task.id,
      actor: 'human',
      reason: '结论只有两条，缺一条。',
    });
    assert.equal(back.status, 'assigned', '回炉后应重新处于待接单');
    assert.equal(back.revisionCount, 1);

    // 两次投递：首次派单 + 这次回炉
    assert.equal(dispatcher.delivered.length, 2);
    assert.match(dispatcher.delivered[1]!.text, /缺一条/);

    const statuses = (await eventLog.query({ taskId: task.id, types: [TASK_EVENT_TYPES.statusChanged] }))
      .map((e) => `${e.payload.from}→${e.payload.to}`);
    assert.ok(statuses.includes('submitted→revision'), `实得 ${statuses.join(', ')}`);
    assert.ok(statuses.includes('revision→assigned'), `实得 ${statuses.join(', ')}`);
  });

  it('Agent 改文件改不动状态——状态只在 DB，且只经领域服务迁移', async () => {
    const task = await delegate();
    // Worker 把 result.md 写成 SUCCESS，但没调 submit_task
    fs.writeFileSync(taskDirLayout(task.dir).result, '状态：SUCCESS\n\n我说我干完了。', 'utf8');
    assert.equal((await service.get(task.id)).status, 'assigned');
    assert.equal((await service.get(task.id)).resultStatus, null);
  });

  it('同一个幂等键重复调用只迁移一次，第二次原样返回首次结果', async () => {
    const task = await delegate();
    const first = await service.ack({
      taskId: task.id,
      agentId: 'agt_w1',
      actor: 'agent:agt_w1',
      idempotencyKey: 'ack-1',
    });
    const second = await service.ack({
      taskId: task.id,
      agentId: 'agt_w1',
      actor: 'agent:agt_w1',
      idempotencyKey: 'ack-1',
    });
    assert.equal(first.status, 'in_progress');
    assert.equal(second.status, 'in_progress');

    const acks = await eventLog.query({
      taskId: task.id,
      types: [TASK_EVENT_TYPES.statusChanged],
    });
    assert.equal(acks.length, 1, '重复的幂等调用不该产生第二条状态变更事件');
  });

  it('幂等键按「工具 + 调用方 + 任务」隔离——换个任务复用同一个键仍然生效', async () => {
    const first = await delegate();
    const second = await delegate();

    await service.ack({
      taskId: first.id,
      agentId: 'agt_w1',
      actor: 'agent:agt_w1',
      idempotencyKey: '1',
    });
    // Worker 极可能在下一个任务里复用同一个键（模型爱用 "1" / "retry"）。
    // 键只按工具名收敛的话，这次调用会拿回上一个任务的结果，
    // 而这个任务静静地停在 assigned——工具报成功、日志无错、状态没动。
    const acked = await service.ack({
      taskId: second.id,
      agentId: 'agt_w1',
      actor: 'agent:agt_w1',
      idempotencyKey: '1',
    });
    assert.equal(acked.id, second.id);
    assert.equal(acked.status, 'in_progress');
    assert.equal((await service.get(second.id)).status, 'in_progress');
  });

  it('阻塞不是死路：解除阻塞可重新派单，并通知 Worker（SPEC §8.3 blocked → assigned）', async () => {
    const task = await delegate();
    await service.ack({ taskId: task.id, agentId: 'agt_w1', actor: 'agent:agt_w1' });
    fs.writeFileSync(taskDirLayout(task.dir).result, '状态：BLOCKED\n\n缺上游文档。', 'utf8');
    await service.submit({ taskId: task.id, agentId: 'agt_w1', actor: 'agent:agt_w1' });
    assert.equal((await service.get(task.id)).status, 'blocked');

    const reopened = await service.unblock({
      taskId: task.id,
      actor: 'human',
      note: '上游文档已放进 input/，继续吧。',
    });
    assert.equal(reopened.status, 'assigned');
    assert.equal(dispatcher.delivered.length, 2);
    assert.match(dispatcher.delivered[1]!.text, /上游文档已放进 input/);

    // 它挂着的收件箱条目也该被处理掉（SPEC §4：处理后条目 resolved）
    const pending = await service.inboxProjection().pendingForTask(task.id);
    assert.equal(pending.length, 0);
  });

  it('不是阻塞态的任务不能解除阻塞', async () => {
    const task = await delegate();
    await assert.rejects(
      service.unblock({ taskId: task.id, actor: 'human', note: 'x' }),
      (error: unknown) => {
        assert.ok(error instanceof CoagentError);
        assert.equal(error.code, 'invalid_transition');
        return true;
      },
    );
  });

  it('别的 Agent 不能替 Worker 接单/提交', async () => {
    dispatcher.agents.push({
      id: 'agt_w2',
      name: 'w2',
      role: 'worker',
      state: 'sleeping',
      teamId: null,
      projectId: null,
    });
    const task = await delegate();
    await assert.rejects(
      service.ack({ taskId: task.id, agentId: 'agt_w2', actor: 'agent:agt_w2' }),
      (error: unknown) => {
        assert.ok(error instanceof CoagentError);
        assert.equal(error.code, 'conflict');
        return true;
      },
    );
  });
});

/**
 * 列表的 keyset 分页（审查修复的回归防线）。
 *
 * 内核周期监控原先用 `list({ statuses, limit: 200 })` 捞在办任务，而 list 默认
 * `ORDER BY id DESC`——任务 id 是 base36 时间戳前缀，字典序即时间序，于是在办任务
 * 超过 200 个时，**最老的那些永远落在窗口外**：不催办、不超时升级、不转 blocked。
 * 而监控器的全部意义就是发现卡住的任务，卡住的恰恰是老的，截断方向与目的正好相反。
 *
 * 这里用小页长把"分页必须走得完"这件事钉死，不必真造 200 个任务。
 */
describe('list 的 keyset 分页', () => {
  it('order=asc 时最老的排在最前', async () => {
    const first = await delegate({ title: '第一个' });
    const second = await delegate({ title: '第二个' });
    const third = await delegate({ title: '第三个' });

    const asc = await service.list({ order: 'asc', limit: 10 });
    assert.deepEqual(
      asc.map((t) => t.id),
      [first.id, second.id, third.id],
      'asc 应当按创建顺序返回',
    );

    const desc = await service.list({ limit: 10 });
    assert.equal(desc[0]!.id, third.id, '默认 desc 仍是最新在前');
  });

  it('afterId 排除游标自身，分页能走完全部——一个都不漏', async () => {
    const created: string[] = [];
    for (let i = 0; i < 5; i += 1) {
      created.push((await delegate({ title: `任务 ${i}` })).id);
    }

    // 页长 2、总数 5：必须走三页才能取完，正是原先被截断掉的那种局面
    const PAGE = 2;
    const walked: string[] = [];
    let afterId: string | undefined;
    for (;;) {
      const page = await service.list({
        order: 'asc',
        limit: PAGE,
        ...(afterId === undefined ? {} : { afterId }),
      });
      walked.push(...page.map((t) => t.id));
      if (page.length < PAGE) break;
      afterId = page[page.length - 1]!.id;
    }

    assert.deepEqual(walked, created, '分页遍历必须恰好覆盖全部任务，不重复也不遗漏');
  });

  it('afterId 在 desc 方向取更小的 id', async () => {
    const first = await delegate({ title: 'A' });
    const second = await delegate({ title: 'B' });

    const page = await service.list({ limit: 10, afterId: second.id });
    assert.deepEqual(
      page.map((t) => t.id),
      [first.id],
      'desc + afterId 应当只返回比游标更早的行',
    );
  });
});
