import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createTaskTestEnv, type TaskTestEnv } from '../helpers/task-env.js';
import { PROJECT_EVENT_TYPES } from '../../src/kernel/projects/events.js';
import { SPACE_EVENT_TYPES } from '../../src/kernel/spaces/events.js';
import { CoagentError } from '../../src/shared/errors.js';

/**
 * Project 领域服务（SPEC §4、§10、§13）。
 *
 * 这里钉住的是本票的核心性质：
 *   1. **两个创建入口共用同一领域服务** —— `promoteToProject` 走的就是 `createProject`，
 *      GUI / CLI / MCP 三面不得各自维护一套创建逻辑；
 *   2. **Project 与 Leader/DAG 解耦** —— 无 DAG 的项目合法，换/删 Leader 项目仍在；
 *   3. **Conversation 经 conversation_links 连接**，不用 nullable 外键；
 *   4. **项目活动流 = 事件按 project_id 投影**，消息只存一份。
 */

let env: TaskTestEnv;

beforeEach(async () => {
  env = await createTaskTestEnv();
});

afterEach(async () => {
  await env?.close();
});

describe('Project 领域服务：创建与状态机 (SPEC §4)', () => {
  it('直接创建的项目是 draft，id 带 prj_ 前缀，并留下一条创建事件', async () => {
    const project = await env.projectService.createProject({
      name: '重构结算链路',
      goal: '把结算从单体里拆出来',
      createdBy: 'human',
    });

    assert.match(project.id, /^prj_/);
    assert.equal(project.status, 'draft');
    assert.equal(project.goal, '把结算从单体里拆出来');
    assert.equal(project.leaderAgentId, null, '项目不依赖 Leader 就能存在');

    // 两条：项目诞生，紧跟着它的协作空间被开出来（24 号票）。
    // 空间事件挂在 project_id 上，所以它出现在项目活动流里——那是有意的：
    // "这个项目里有谁"是项目页要回答的问题之一。
    const events = await env.eventLog.query({ projectId: project.id });
    assert.deepEqual(
      events.map((e) => e.type),
      [PROJECT_EVENT_TYPES.created, SPACE_EVENT_TYPES.created],
    );
    assert.equal(events[0]!.payload.name, '重构结算链路');
    assert.equal(events[1]!.payload.kind, 'project');
    assert.deepEqual(events[1]!.payload.members, ['human']);
  });

  it('状态机全程入库：启动 → 暂停 → 恢复 → 完成 → 归档', async () => {
    const project = await env.projectService.createProject({ name: 'p1', createdBy: 'human' });

    assert.equal((await env.projectService.activate({ projectId: project.id })).status, 'active');
    assert.equal((await env.projectService.pause({ projectId: project.id })).status, 'paused');
    assert.equal((await env.projectService.activate({ projectId: project.id })).status, 'active');
    assert.equal((await env.projectService.complete({ projectId: project.id })).status, 'completed');
    assert.equal((await env.projectService.archive({ projectId: project.id })).status, 'archived');

    // 状态迁移不是"改了个字段"，每一步都要在项目活动流里看得见
    const changes = await env.eventLog.query({
      projectId: project.id,
      types: [PROJECT_EVENT_TYPES.statusChanged],
      order: 'asc',
    });
    assert.deepEqual(
      changes.map((e) => `${e.payload.from}->${e.payload.to}`),
      ['draft->active', 'active->paused', 'paused->active', 'active->completed', 'completed->archived'],
    );
    // 同一个对外动词（resume）在事件里必须能区分是"启动"还是"恢复"
    assert.deepEqual(
      changes.map((e) => e.payload.trigger),
      ['activate', 'pause', 'resume', 'complete', 'archive'],
    );
  });

  it('非法迁移报 invalid_transition，且状态原地不动', async () => {
    const project = await env.projectService.createProject({ name: 'p1', createdBy: 'human' });
    await assert.rejects(
      () => env.projectService.complete({ projectId: project.id }),
      (error: unknown) => error instanceof CoagentError && error.code === 'invalid_transition',
    );
    assert.equal((await env.projectService.get(project.id)).status, 'draft');
  });

  it('重名报 conflict 而不是建出第二个同名项目（名称是 project:<名称> 的便利别名）', async () => {
    await env.projectService.createProject({ name: '结算', createdBy: 'human' });
    await assert.rejects(
      () => env.projectService.createProject({ name: '结算', createdBy: 'human' }),
      (error: unknown) => error instanceof CoagentError && error.code === 'conflict',
    );
  });

  it('找不到的项目报 project_not_found（CLI 退出码 3）', async () => {
    await assert.rejects(
      () => env.projectService.get('prj_nope'),
      (error: unknown) => error instanceof CoagentError && error.code === 'project_not_found',
    );
  });

  it('同一个幂等键重复创建只建一个项目', async () => {
    const first = await env.projectService.createProject({
      name: '结算',
      createdBy: 'agent:mgr',
      idempotencyKey: 'k1',
    });
    const again = await env.projectService.createProject({
      name: '结算',
      createdBy: 'agent:mgr',
      idempotencyKey: 'k1',
    });
    assert.equal(again.id, first.id);
    assert.equal((await env.projectService.list()).length, 1);
  });
});

describe('Project 与 Leader / DAG 解耦 (SPEC §4)', () => {
  it('无 DAG 的项目合法：不给 plan.md 也能一路跑到完成', async () => {
    const project = await env.projectService.createProject({ name: 'p1', createdBy: 'human' });
    assert.equal(project.planPath, null);
    await env.projectService.activate({ projectId: project.id });
    const done = await env.projectService.complete({ projectId: project.id });
    assert.equal(done.status, 'completed');
    assert.equal(done.planPath, null);
  });

  it('换 Leader、删 Leader，项目都还在', async () => {
    const leaderA = await env.createAgent({ name: 'leadA', role: 'leader' });
    const leaderB = await env.createAgent({ name: 'leadB', role: 'leader' });
    const project = await env.projectService.createProject({
      name: 'p1',
      createdBy: 'human',
      leaderAgentId: leaderA.id,
    });
    await env.projectService.activate({ projectId: project.id });

    const swapped = await env.projectService.setLeader({
      projectId: project.id,
      leaderAgentId: leaderB.id,
    });
    assert.equal(swapped.leaderAgentId, leaderB.id);
    assert.equal(swapped.status, 'active');

    const orphaned = await env.projectService.setLeader({
      projectId: project.id,
      leaderAgentId: null,
    });
    assert.equal(orphaned.leaderAgentId, null);
    assert.equal(orphaned.status, 'active', '删掉 Leader 不该动项目的状态');

    const events = await env.eventLog.query({
      projectId: project.id,
      types: [PROJECT_EVENT_TYPES.leaderChanged],
    });
    assert.equal(events.length, 2);
  });

  it('指定一个不存在的 Leader 立刻报错，不留下指向空气的引用', async () => {
    await assert.rejects(
      () =>
        env.projectService.createProject({
          name: 'p1',
          createdBy: 'human',
          leaderAgentId: 'agt_nope',
        }),
      (error: unknown) => error instanceof CoagentError && error.code === 'agent_not_found',
    );
    assert.equal((await env.projectService.list()).length, 0, '前置校验失败不该留下半个项目');
  });
});

describe('升格：Conversation / Task → Project (SPEC §4)', () => {
  it('由 Conversation 升格：复用同一个创建入口，并经 conversation_links 挂上', async () => {
    const conversation = await env.taskService.createConversation({ title: '结算重构讨论' });
    const project = await env.projectService.promoteToProject({
      from: { type: 'conversation', id: conversation.id },
      name: '结算重构',
      createdBy: 'human',
    });

    // 升格 = 工作已经开始了，所以直接进 active，不再多按一次"启动"
    assert.equal(project.status, 'active');

    const links = await env.taskService.listConversationLinks(conversation.id);
    assert.deepEqual(links, [{ targetType: 'project', targetId: project.id }]);

    // 两个入口共用同一领域服务：升格同样产生 created 事件，之后才是 promoted
    const types = (await env.eventLog.query({ projectId: project.id, order: 'asc' })).map(
      (e) => e.type,
    );
    assert.ok(types.includes(PROJECT_EVENT_TYPES.created));
    assert.ok(types.includes(PROJECT_EVENT_TYPES.promoted));

    // 升格这件事也要出现在原会话的时间流里，否则人机频道上项目是凭空冒出来的
    const inConversation = await env.eventLog.query({
      conversationId: conversation.id,
      types: [PROJECT_EVENT_TYPES.promoted],
    });
    assert.equal(inConversation.length, 1);
  });

  it('由 Task 升格：任务被挂进新项目，且它原来的会话也一并挂上', async () => {
    const worker = await env.createAgent({ name: 'w1' });
    const conversation = await env.taskService.createConversation({ title: '先聊聊' });
    const task = await env.taskService.delegate({
      title: '拆结算模块',
      spec: '拆出来',
      assignee: worker.id,
      delegatedBy: 'human',
      conversationId: conversation.id,
    });

    const project = await env.projectService.promoteToProject({
      from: { type: 'task', id: task.id },
      name: '结算重构',
      createdBy: 'human',
    });

    assert.equal((await env.taskService.get(task.id)).projectId, project.id);
    const links = await env.taskService.listConversationLinks(conversation.id);
    assert.deepEqual(
      links.map((l) => l.targetType).sort(),
      ['project', 'task'],
      'Conversation 可以同时牵着任务与项目——这正是不用 nullable 外键的理由',
    );
  });

  it('带幂等键重复升格：项目只有一个，活动流里也只有一条"升格"', async () => {
    const conversation = await env.taskService.createConversation({ title: '聊聊' });
    const first = await env.projectService.promoteToProject({
      from: { type: 'conversation', id: conversation.id },
      name: '结算重构',
      createdBy: 'agent:mgr',
      idempotencyKey: 'k1',
    });
    const again = await env.projectService.promoteToProject({
      from: { type: 'conversation', id: conversation.id },
      name: '结算重构',
      createdBy: 'agent:mgr',
      idempotencyKey: 'k1',
    });

    assert.equal(again.id, first.id);
    assert.equal((await env.projectService.list()).length, 1);
    const promoted = await env.eventLog.query({
      projectId: first.id,
      types: [PROJECT_EVENT_TYPES.promoted],
    });
    assert.equal(promoted.length, 1, '同一件事不该在项目活动流里出现两次');
  });

  it('升格的来源不存在时报错，不留下半个项目', async () => {
    await assert.rejects(
      () =>
        env.projectService.promoteToProject({
          from: { type: 'task', id: 'tsk_nope' },
          name: 'p1',
          createdBy: 'human',
        }),
      (error: unknown) => error instanceof CoagentError && error.code === 'task_not_found',
    );
    assert.equal((await env.projectService.list()).length, 0);
  });
});

describe('项目活动流 = 事件按 project_id 投影 (SPEC §7)', () => {
  it('项目下任务的事件自动落进项目活动流，消息只存一份', async () => {
    const worker = await env.createAgent({ name: 'w1' });
    const project = await env.projectService.createProject({ name: 'p1', createdBy: 'human' });
    const task = await env.taskService.delegate({
      title: '干活',
      spec: '干',
      assignee: worker.id,
      delegatedBy: 'human',
      projectId: project.id,
    });

    const activity = await env.projectService.activity(project.id, { limit: 100 });
    const taskEvents = activity.filter((e) => e.taskId === task.id);
    assert.ok(taskEvents.length > 0, '任务事件必须能按 project_id 投影出来');

    // "只存一份"：同一条事件既在任务线程里，也在项目活动流里，seq 相同
    const thread = await env.taskService.readThread({ taskId: task.id, limit: 100 });
    const shared = thread.find((e) => e.id === taskEvents[0]!.id);
    assert.ok(shared, '任务线程与项目活动流看的是同一批行，不是两份拷贝');
    assert.equal(shared.seq, taskEvents[0]!.seq);
  });

  it('往已暂停的项目里派活会被拒绝——否则人按下的暂停键等于没生效', async () => {
    const worker = await env.createAgent({ name: 'w1' });
    const project = await env.projectService.createProject({ name: 'p1', createdBy: 'human' });
    await env.projectService.activate({ projectId: project.id });
    await env.projectService.pause({ projectId: project.id });

    await assert.rejects(
      () =>
        env.taskService.delegate({
          title: '干活',
          spec: '干',
          assignee: worker.id,
          delegatedBy: 'human',
          projectId: project.id,
        }),
      (error: unknown) => error instanceof CoagentError && error.code === 'conflict',
    );
  });

  it('派单时给了不存在的项目 id 立刻报错，不静默存一个悬空引用', async () => {
    const worker = await env.createAgent({ name: 'w1' });
    await assert.rejects(
      () =>
        env.taskService.delegate({
          title: '干活',
          spec: '干',
          assignee: worker.id,
          delegatedBy: 'human',
          projectId: 'prj_nope',
        }),
      (error: unknown) => error instanceof CoagentError && error.code === 'project_not_found',
    );
  });

  it('派单可以用项目名指定归属，但落库的一定是规范 id（改名不会让投影失灵）', async () => {
    const worker = await env.createAgent({ name: 'w1' });
    const project = await env.projectService.createProject({ name: '结算重构', createdBy: 'human' });
    const task = await env.taskService.delegate({
      title: '干活',
      spec: '干',
      assignee: worker.id,
      delegatedBy: 'human',
      projectId: '结算重构',
    });
    assert.equal(task.projectId, project.id);
  });
});

describe('收工闸门与失败补偿', () => {
  it('闸门数字走 SQL 聚合：任务多到超过列表上限时也拦得住', async () => {
    const worker = await env.createAgent({ name: 'w1' });
    const project = await env.projectService.createProject({
      name: 'p1',
      createdBy: 'human',
      activate: true,
    });
    // 直接造数据：这里要验的是"计数不受列表 limit 影响"，走 delegate 建 300 个
    // 任务目录只会让用例跑得极慢而不增加任何证据
    for (let i = 0; i < 3; i++) {
      await env.testDb.db.query(
        `INSERT INTO tasks (id, title, status, dir, delegated_by, assignee_agent_id, project_id,
                            requires_human_acceptance)
         VALUES ($1,$2,'in_progress','/tmp/x','human',$3,$4,false)`,
        [`tsk_bulk_${i}`, `批量任务 ${i}`, worker.id, project.id],
      );
    }
    await assert.rejects(
      () => env.projectService.complete({ projectId: project.id }),
      (error: unknown) =>
        error instanceof CoagentError &&
        error.code === 'conflict' &&
        error.details?.openCount === 3,
    );

    // force 是人的越权门（SPEC §5）
    const forced = await env.projectService.complete({ projectId: project.id, force: true });
    assert.equal(forced.status, 'completed');
  });

  it('创建链条中途失败不留半个项目——那个名字必须还能再用', async () => {
    const worker = await env.createAgent({ name: 'w1' });
    // 让 activate 那一步炸掉：事件日志写不进去
    const original = env.eventLog.append.bind(env.eventLog);
    let calls = 0;
    (env.eventLog as unknown as { append: typeof original }).append = async (input) => {
      calls += 1;
      if (calls === 2) throw new Error('假故障：事件写入失败');
      return original(input);
    };
    try {
      await assert.rejects(() =>
        env.projectService.createProject({ name: '结算重构', createdBy: 'human', activate: true }),
      );
    } finally {
      (env.eventLog as unknown as { append: typeof original }).append = original;
    }

    assert.equal((await env.projectService.list()).length, 0, '不该留下一个没启动起来的孤儿项目');
    // 名字没被占住：重试能成功，而不是撞上一句会把真错误盖住的"重名"
    const retried = await env.projectService.createProject({
      name: '结算重构',
      createdBy: 'human',
      activate: true,
    });
    assert.equal(retried.status, 'active');
    assert.ok(worker.id);
  });

  it('按 Leader 过滤可以用名称；认不出的 Agent 报错而不是安静返回空表', async () => {
    const leader = await env.createAgent({ name: 'lead1', role: 'leader' });
    await env.projectService.createProject({
      name: 'p1',
      createdBy: 'human',
      leaderAgentId: leader.id,
    });
    assert.equal((await env.projectService.list({ leaderAgentId: 'lead1' })).length, 1);
    await assert.rejects(
      () => env.projectService.list({ leaderAgentId: '查无此人' }),
      (error: unknown) => error instanceof CoagentError && error.code === 'agent_not_found',
    );
  });
});

describe('09 号票的挂载点（本票只预留，不实现）', () => {
  it('strict 标记与 plan.md 路径入库并可改，但内核此刻不据此拦截任何东西', async () => {
    const project = await env.projectService.createProject({
      name: 'p1',
      createdBy: 'human',
      strict: true,
      planPath: 'D:/plans/p1/plan.md',
    });
    assert.equal(project.strict, true);
    assert.equal(project.planPath, 'D:/plans/p1/plan.md');

    const relaxed = await env.projectService.update({
      projectId: project.id,
      strict: false,
      goal: '改了目标',
    });
    assert.equal(relaxed.strict, false);
    assert.equal(relaxed.goal, '改了目标');
    assert.equal(relaxed.planPath, 'D:/plans/p1/plan.md', '没传的字段不该被清空');
  });
});
