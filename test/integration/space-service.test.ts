import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createTaskTestEnv, type TaskTestEnv } from '../helpers/task-env.js';
import { ConversationStore } from '../../src/kernel/conversations/store.js';
import { SpaceStore } from '../../src/kernel/spaces/store.js';
import { SPACE_EVENT_TYPES } from '../../src/kernel/spaces/events.js';
import { taskDirLayout } from '../../src/kernel/tasks/directory.js';
import { CoagentError } from '../../src/shared/errors.js';

/**
 * 协作空间领域服务（24 号票）：成员关系成为一等对象。
 *
 * 这里验的是本票的核心性质：
 *   1. 三套推导规则收敛成一张权威成员表；
 *   2. 单向同步链（成员表 → conversations.participants / agent_session_ids），无反向入口；
 *   3. 内核维护的空间被手工改成员**报错**，不静默接受后被覆盖；
 *   4. 成员身份**不**授予派活能力（两个方向都锁死）；
 *   5. 冻结而非删除，冻结后不投递、历史可读；
 *   6. 审计能区分"是谁加进来的"。
 *
 * DB 是真 Postgres（PGlite），文件是真文件，空间服务是真实现——被替换的只有
 * "把消息投给 Agent"那一步（假投递）。
 */

let env: TaskTestEnv;
let spaces: SpaceStore;
let conversations: ConversationStore;

beforeEach(async () => {
  env = await createTaskTestEnv();
  spaces = new SpaceStore(env.testDb.db);
  conversations = new ConversationStore(env.testDb.db);
});

afterEach(async () => {
  await env?.close();
});

const actorOf = (agentId: string): string => `agent:${agentId}`;

/** 让一个任务走到 completed，用来验"收尾即冻结"。 */
async function completeTask(taskId: string, agentId: string): Promise<void> {
  const task = await env.taskService.get(taskId);
  await env.taskService.ack({ taskId, actor: actorOf(agentId), agentId });
  fs.writeFileSync(
    taskDirLayout(task.dir).result,
    ['# 结果', '', '状态：SUCCESS', '', '## 摘要', '干完了。', ''].join('\n'),
    'utf8',
  );
  await env.taskService.submit({ taskId, actor: actorOf(agentId), agentId });
}

describe('人的编排入口：建空间、拉人、无边界（票上第 7 条）', () => {
  it('建空间同时落地会话与成员表，参与者名单是同步出来的派生投影', async () => {
    const alice = await env.createAgent({ name: 'alice' });
    const bob = await env.createAgent({ name: 'bob' });

    const { space, conversation } = await env.spaceService.createConversationSpace({
      title: '后端小队',
      createdBy: 'human',
      members: [
        { type: 'agent', id: alice.id },
        { type: 'agent', id: bob.id },
      ],
    });

    assert.match(space.id, /^spc_/);
    assert.equal(space.kind, 'conversation');
    assert.equal(space.origin, 'human');
    assert.equal(space.status, 'active');
    assert.equal(space.subjectType, 'conversation');
    assert.equal(space.subjectId, conversation.id);

    // 权威：成员表。人也在里面（创建者恒为成员）
    const members = await spaces.allMembers(space.id);
    assert.deepEqual(
      members.map((m) => `${m.type}:${m.id}`).sort(),
      [`agent:${alice.id}`, `agent:${bob.id}`, 'human:human'].sort(),
    );
    // 计数走 SQL 聚合
    assert.equal(await spaces.countMembers(space.id), 3);

    // 派生投影：conversations.participants 是同步出来的，不是另一个权威
    const fresh = await conversations.require(conversation.id);
    assert.deepEqual(
      [...fresh.participants].sort(),
      ['human', `agent:${alice.id}`, `agent:${bob.id}`].sort(),
    );

    // 同步链必须可观测
    const events = await env.eventLog.query({ conversationId: conversation.id });
    const types = events.map((e) => e.type);
    assert.ok(types.includes(SPACE_EVENT_TYPES.created));
    assert.ok(types.includes(SPACE_EVENT_TYPES.projectionSynced));
  });

  it('人可以跨项目拉 Agent——这是项目初衷，不是应急入口', async () => {
    const p1 = await env.projectService.createProject({ name: '项目一', createdBy: 'human' });
    const p2 = await env.projectService.createProject({ name: '项目二', createdBy: 'human' });
    const cwd = (await env.agentStore.resolve((await env.createAgent({ name: 'seed' })).id)).cwd;
    const a = await env.agentStore.create({
      name: 'in-p1',
      vendor: 'claude-code',
      cwd,
      role: 'worker',
      projectId: p1.id,
      sessionId: 'session-in-p1',
    });
    const b = await env.agentStore.create({
      name: 'in-p2',
      vendor: 'claude-code',
      cwd,
      role: 'worker',
      projectId: p2.id,
      sessionId: 'session-in-p2',
    });

    const { space } = await env.spaceService.createConversationSpace({
      title: '跨项目攻坚',
      createdBy: 'human',
      members: [
        { type: 'agent', id: a.id },
        { type: 'agent', id: b.id },
      ],
    });

    const reach = await env.spaceService.reachabilityBetween({
      from: { type: 'agent', id: a.id },
      to: { type: 'agent', id: b.id },
    });
    assert.ok(reach.reachable, '人把两个不同项目的 Agent 拉到一起之后它们就该能互通');
    assert.equal(reach.via.id, space.id);
  });

  it('加成员是幂等的，但"本来就在"与"真的加进去了"必须分得开', async () => {
    const alice = await env.createAgent({ name: 'alice' });
    const { space } = await env.spaceService.createConversationSpace({
      title: '小队',
      createdBy: 'human',
    });

    const first = await env.spaceService.addMember({
      spaceRef: space.id,
      member: { type: 'agent', id: alice.id },
      actor: 'human',
    });
    const second = await env.spaceService.addMember({
      spaceRef: space.id,
      member: { type: 'agent', id: alice.id },
      actor: 'human',
    });
    assert.equal(first.added, true);
    assert.equal(second.added, false);

    // 事件流里只该有一条"加入了"，否则人看到的是同一件事发生了两次
    const added = (await env.eventLog.query({ conversationId: space.subjectId })).filter(
      (e) => e.type === SPACE_EVENT_TYPES.memberAdded,
    );
    assert.equal(added.length, 1);
  });

  it('拉一个不存在的 Agent 立刻报错，不留下指向空气的成员行', async () => {
    const { space } = await env.spaceService.createConversationSpace({
      title: '小队',
      createdBy: 'human',
    });
    await assert.rejects(
      env.spaceService.addMember({
        spaceRef: space.id,
        member: { type: 'agent', id: 'agt_nope' },
        actor: 'human',
      }),
      (error: unknown) => (error as CoagentError).code === 'agent_not_found',
    );
    assert.equal(await spaces.countMembers(space.id), 1, '只有创建者');
  });

  it('带同一个幂等键重复建空间只生效一次（SPEC §10：全员幂等）', async () => {
    const first = await env.spaceService.createConversationSpace({
      title: '后端小队',
      createdBy: 'human',
      idempotencyKey: 'retry-1',
    });
    const replayed = await env.spaceService.createConversationSpace({
      title: '后端小队',
      createdBy: 'human',
      idempotencyKey: 'retry-1',
    });
    assert.equal(replayed.space.id, first.space.id, '重试回放首次结果，不建第二个空间');
    assert.equal((await env.spaceService.list({ kind: 'conversation' })).length, 1);

    // 换了内容却复用键：不该被回放成上一次（内容指纹参与作用域）
    const different = await env.spaceService.createConversationSpace({
      title: '前端小队',
      createdBy: 'human',
      idempotencyKey: 'retry-1',
    });
    assert.notEqual(different.space.id, first.space.id);
  });

  it('Team 档已接活（05 号票），但团队不存在时报 not_found 而不是收下一个投不到的成员行', async () => {
    const { space } = await env.spaceService.createConversationSpace({
      title: '小队',
      createdBy: 'human',
    });
    // 团队标识就是 teams 目录名（SPEC §9.1）。指向不存在的团队与指向不存在的 Agent
    // 是同一类错：人以为拉进来了、消息投不到，而那与"对面还没回"长得一模一样。
    await assert.rejects(
      env.spaceService.addMember({
        spaceRef: space.id,
        member: { type: 'team', id: 'nosuchteam' },
        actor: 'human',
      }),
      /找不到团队/,
    );

    env.writeTeam('coding', {
      'team.yaml': ['members:', '  - name: dev', '    role: worker', '    vendor: claude-code'].join('\n'),
      'prompts/dev.md': '# dev\n',
    });
    const added = await env.spaceService.addMember({
      spaceRef: space.id,
      member: { type: 'team', id: 'coding' },
      actor: 'human',
    });
    assert.equal(added.added, true);
    assert.deepEqual(added.member, { type: 'team', id: 'coding' });
  });
});

describe('移除成员：派生投影一起被剪（单向同步链）', () => {
  it('移出空间的 Agent 会同时失去参与者身份与这条线程的会话存档指针', async () => {
    const alice = await env.createAgent({ name: 'alice' });
    const { space, conversation } = await env.spaceService.createConversationSpace({
      title: '人机频道',
      createdBy: 'human',
      members: [{ type: 'agent', id: alice.id }],
    });
    // 人说一句话，投递会把 Agent 的 CLI 会话 id 记进 agent_session_ids（运行时会话投影）
    await env.taskService.postConversationMessage({
      conversationId: conversation.id,
      text: '你好',
      actor: 'human',
    });
    assert.ok(
      (await conversations.require(conversation.id)).agentSessionIds[alice.id],
      '前提：投递之后运行时会话被记下来了',
    );

    const removed = await env.spaceService.removeMember({
      spaceRef: space.id,
      member: { type: 'agent', id: alice.id },
      actor: 'human',
    });
    assert.equal(removed.removed, true);

    const fresh = await conversations.require(conversation.id);
    assert.deepEqual(fresh.participants, ['human']);
    assert.deepEqual(
      fresh.agentSessionIds,
      {},
      '运行时会话同样是派生的：不在空间里就不该还留着续接这条线程的指针',
    );

    const synced = (await env.eventLog.query({ conversationId: conversation.id })).filter(
      (e) => e.type === SPACE_EVENT_TYPES.projectionSynced,
    );
    assert.deepEqual(synced.at(-1)!.payload.prunedAgentSessionIds, [alice.id]);
  });

  it('移除之后消息就投不到它了——可见范围的变化立刻生效', async () => {
    const alice = await env.createAgent({ name: 'alice' });
    const { space, conversation } = await env.spaceService.createConversationSpace({
      title: '人机频道',
      createdBy: 'human',
      members: [{ type: 'agent', id: alice.id }],
    });
    const before = await env.taskService.postConversationMessage({
      conversationId: conversation.id,
      text: '一',
      actor: 'human',
    });
    assert.deepEqual(before.deliveredTo, [alice.id]);

    await env.spaceService.removeMember({
      spaceRef: space.id,
      member: { type: 'agent', id: alice.id },
      actor: 'human',
    });
    const after = await env.taskService.postConversationMessage({
      conversationId: conversation.id,
      text: '二',
      actor: 'human',
    });
    assert.deepEqual(after.deliveredTo, []);
  });
});

describe('任务线程也是一个空间，且成员由内核推导（票上第 4、6 条）', () => {
  it('派单自动开空间，成员 = 派单方 + 承接方，且是写进表的不是现算的', async () => {
    const worker = await env.createAgent({ name: 'w1' });
    const task = await env.taskService.delegate({
      title: '做一件事',
      spec: '做完它。',
      assignee: worker.id,
      delegatedBy: 'human',
    });

    const space = await env.spaceService.requireForSubject('task', task.id);
    assert.equal(space.kind, 'task_thread');
    assert.equal(space.origin, 'kernel');
    assert.equal(space.status, 'active');

    const members = await spaces.allMembers(space.id);
    assert.deepEqual(
      members.map((m) => `${m.type}:${m.id}`).sort(),
      [`agent:${worker.id}`, 'human:human'].sort(),
    );
    // 审计：内核写的成员，addedBy 落在**行上**而不是只留在事件里
    for (const member of members) assert.equal(member.addedBy, 'human');
  });

  it('手工改内核维护的空间成员**报错**，不是静默接受后被下一次同步覆盖', async () => {
    const worker = await env.createAgent({ name: 'w1' });
    const other = await env.createAgent({ name: 'w2' });
    const task = await env.taskService.delegate({
      title: '做一件事',
      spec: '做完它。',
      assignee: worker.id,
      delegatedBy: 'human',
    });

    for (const call of [
      () =>
        env.spaceService.addMember({
          spaceRef: `task:${task.id}`,
          member: { type: 'agent', id: other.id },
          actor: 'human',
        }),
      () =>
        env.spaceService.removeMember({
          spaceRef: `task:${task.id}`,
          member: { type: 'agent', id: worker.id },
          actor: 'human',
        }),
    ]) {
      await assert.rejects(call(), (error: unknown) => {
        const coagent = error as CoagentError;
        assert.equal(coagent.code, 'conflict');
        assert.match(coagent.message, /内核维护|会被下一次同步覆盖/);
        return true;
      });
    }

    // 报错之后成员表一动没动
    const members = await spaces.allMembers((await env.spaceService.resolve(`task:${task.id}`)).id);
    assert.equal(members.length, 2);
  });

  it('派单失败回滚时空间一起撤掉，不留孤儿', async () => {
    const worker = await env.createAgent({ name: 'w1' });
    env.failNextSendTo = worker.id;
    await assert.rejects(
      env.taskService.delegate({
        title: '注定失败',
        spec: '。',
        assignee: worker.id,
        delegatedBy: 'human',
      }),
    );
    const all = await env.spaceService.list({ kind: 'task_thread' });
    assert.deepEqual(all, [], '回滚之后不该留下任何任务线程空间');
  });

  it('任务收尾 → 空间冻结（冻结而非删除，历史可读）', async () => {
    const worker = await env.createAgent({ name: 'w1' });
    const task = await env.taskService.delegate({
      title: '做一件事',
      spec: '做完它。',
      assignee: worker.id,
      delegatedBy: 'human',
      requiresHumanAcceptance: false,
    });
    await completeTask(task.id, worker.id);
    assert.equal((await env.taskService.get(task.id)).status, 'completed');

    const space = await env.spaceService.requireForSubject('task', task.id);
    assert.equal(space.status, 'frozen');
    // 历史可读：成员表还在，事件也还在
    assert.equal(await spaces.countMembers(space.id), 2);
    const frozenEvent = (await env.eventLog.query({ taskId: task.id })).find(
      (e) => e.type === SPACE_EVENT_TYPES.statusChanged,
    );
    assert.equal(frozenEvent!.payload.to, 'frozen');
    assert.equal(frozenEvent!.payload.driver, 'subject', '要看得出是"任务收尾"驱动的');
  });

  it('任务线程的状态不许手工冻结——那会造出第二个权威', async () => {
    const worker = await env.createAgent({ name: 'w1' });
    const task = await env.taskService.delegate({
      title: '做一件事',
      spec: '。',
      assignee: worker.id,
      delegatedBy: 'human',
    });
    await assert.rejects(
      env.spaceService.freeze({ spaceRef: `task:${task.id}`, actor: 'human' }),
      /由它锚定的对象决定/,
    );
  });
});

describe('项目空间跟着项目走（复用 isProjectOpenForWork，不新建谓词）', () => {
  it('暂停 → 冻结，恢复 → 解冻', async () => {
    const project = await env.projectService.createProject({
      name: '结算重构',
      createdBy: 'human',
      activate: true,
    });
    assert.equal((await env.spaceService.requireForSubject('project', project.id)).status, 'active');

    await env.projectService.pause({ projectId: project.id });
    assert.equal((await env.spaceService.requireForSubject('project', project.id)).status, 'frozen');

    await env.projectService.activate({ projectId: project.id });
    assert.equal((await env.spaceService.requireForSubject('project', project.id)).status, 'active');
  });

  it('指定 Leader 时它进项目空间；换掉之后旧 Leader 仍留在里面', async () => {
    const first = await env.createAgent({ name: 'lead1', role: 'leader' });
    const second = await env.createAgent({ name: 'lead2', role: 'leader' });
    const project = await env.projectService.createProject({
      name: '有 Leader 的项目',
      createdBy: 'human',
      leaderAgentId: first.id,
    });
    const space = await env.spaceService.requireForSubject('project', project.id);
    assert.equal(await spaces.countMembers(space.id), 2);

    await env.projectService.setLeader({ projectId: project.id, leaderAgentId: second.id });
    const members = await spaces.allMembers(space.id);
    assert.deepEqual(
      members.map((m) => `${m.type}:${m.id}`).sort(),
      [`agent:${first.id}`, `agent:${second.id}`, 'human:human'].sort(),
      '换 Leader 不等于把旧 Leader 从项目里赶出去（SPEC §4：换/删 Leader 项目仍在）',
    );
  });
});

describe('可达性：一条规则替掉三段特判（21 号票的入口）', () => {
  it('共处未冻结空间 → 可达；不共处 → 不可达且给出两条出路', async () => {
    const alice = await env.createAgent({ name: 'alice' });
    const bob = await env.createAgent({ name: 'bob' });
    const carol = await env.createAgent({ name: 'carol' });
    await env.spaceService.createConversationSpace({
      title: '小队',
      createdBy: 'human',
      members: [
        { type: 'agent', id: alice.id },
        { type: 'agent', id: bob.id },
      ],
    });

    const yes = await env.spaceService.reachabilityBetweenActors(
      actorOf(alice.id),
      actorOf(bob.id),
    );
    assert.ok(yes.reachable);

    const no = await env.spaceService.reachabilityBetweenActors(
      actorOf(alice.id),
      actorOf(carol.id),
    );
    assert.ok(!no.reachable);
    assert.equal(no.reason, 'no_shared_space');
    assert.match(no.message, /派单方/);
  });

  it('任务线程收尾后共处空间全冻结 → 与"压根没共处"分得开', async () => {
    const manager = await env.createAgent({ name: 'mgr', role: 'manager' });
    const worker = await env.createAgent({ name: 'w1' });
    const task = await env.taskService.delegate({
      title: '做一件事',
      spec: '做完它。',
      assignee: worker.id,
      delegatedBy: actorOf(manager.id),
      requiresHumanAcceptance: false,
    });
    const during = await env.spaceService.reachabilityBetweenActors(
      actorOf(manager.id),
      actorOf(worker.id),
    );
    assert.ok(during.reachable, '任务在跑时派单方与承接方当然可达');

    await completeTask(task.id, worker.id);
    await env.taskService.accept({
      taskId: task.id,
      actor: actorOf(manager.id),
      agentId: manager.id,
    });

    const after = await env.spaceService.reachabilityBetweenActors(
      actorOf(manager.id),
      actorOf(worker.id),
    );
    assert.ok(!after.reachable);
    assert.equal(after.reason, 'all_shared_spaces_frozen');
    assert.equal(after.frozen.length, 1);
  });
});

describe('名称是便利别名：查询与移除也要收敛成规范 id（运行时观察抓到的回归）', () => {
  it('用名称问可达性给出与用 id 相同的答案，而不是静默答"不可达"', async () => {
    const alice = await env.createAgent({ name: 'alice' });
    const bob = await env.createAgent({ name: 'bob' });
    await env.spaceService.createConversationSpace({
      title: '小队',
      createdBy: 'human',
      members: [
        { type: 'agent', id: alice.id },
        { type: 'agent', id: bob.id },
      ],
    });
    const byName = await env.spaceService.reachabilityBetween({
      from: { type: 'agent', id: 'alice' },
      to: { type: 'agent', id: 'bob' },
    });
    assert.ok(byName.reachable, '名称必须解析成 id 再查，否则答案是静默错误的');
  });

  it('问一个不存在的 Agent 可不可达，回答是"没这个人"而不是"不可达"', async () => {
    const alice = await env.createAgent({ name: 'alice' });
    await assert.rejects(
      env.spaceService.reachabilityBetween({
        from: { type: 'agent', id: alice.id },
        to: { type: 'agent', id: 'agt_nope' },
      }),
      (error: unknown) => (error as CoagentError).code === 'agent_not_found',
    );
  });

  it('用名称移除成员真的移除，而不是"本来就不在"的静默空操作', async () => {
    const alice = await env.createAgent({ name: 'alice' });
    const { space } = await env.spaceService.createConversationSpace({
      title: '小队',
      createdBy: 'human',
      members: [{ type: 'agent', id: alice.id }],
    });
    const result = await env.spaceService.removeMember({
      spaceRef: space.id,
      member: { type: 'agent', id: 'alice' },
      actor: 'human',
    });
    assert.equal(result.removed, true);
    assert.equal(result.memberCount, 1);
  });
});

describe('成员身份 ≠ 派活能力（票上第 9 条：要有测试锁死这条）', () => {
  it('派活压根不看空间成员：不共处任何空间也能派单', async () => {
    const manager = await env.createAgent({ name: 'mgr', role: 'manager' });
    const stranger = await env.createAgent({ name: 'stranger' });

    const notReachable = await env.spaceService.reachabilityBetweenActors(
      actorOf(manager.id),
      actorOf(stranger.id),
    );
    assert.ok(!notReachable.reachable, '前提：这两位此刻不共处任何空间');

    const task = await env.taskService.delegate({
      title: '派给陌生人',
      spec: '。',
      assignee: stranger.id,
      delegatedBy: actorOf(manager.id),
    });
    assert.equal(task.assigneeAgentId, stranger.id);
  });

  it('把两个 Worker 拉进同一个空间，不会让任何一方获得派活能力', async () => {
    const w1 = await env.createAgent({ name: 'w1' });
    const w2 = await env.createAgent({ name: 'w2' });
    await env.spaceService.createConversationSpace({
      title: '两个 Worker',
      createdBy: 'human',
      members: [
        { type: 'agent', id: w1.id },
        { type: 'agent', id: w2.id },
      ],
    });
    const reach = await env.spaceService.reachabilityBetweenActors(actorOf(w1.id), actorOf(w2.id));
    assert.ok(reach.reachable, '共处空间 → 能通信');

    // 分权靠"没注册"：Worker 的工具面里压根没有 delegate_task。
    // 这条在 mcp-tools 那边按工具清单钉死，这里钉的是**领域层没有替代通道**：
    // 空间成员身份不会在任何地方被当成派活授权。
    const { toolsForRole } = await import('../../src/kernel/mcp/tools.js');
    assert.ok(!toolsForRole('worker').includes('delegate_task'));
    assert.ok(!toolsForRole('worker').includes('create_space'));
    assert.ok(!toolsForRole('worker').includes('add_space_member'));
  });
});

describe('Agent 的编排入口：边界是它已有的职权与可达范围（票上第 8 条）', () => {
  it('Agent 只能拉它已经能达到的人；达不到的当场报错并给出出路', async () => {
    const manager = await env.createAgent({ name: 'mgr', role: 'manager' });
    const employed = await env.createAgent({ name: 'employed' });
    const stranger = await env.createAgent({ name: 'stranger' });
    // 派过单 → 共处过任务线程空间 → 属于"已有职权"
    await env.taskService.delegate({
      title: '干活',
      spec: '。',
      assignee: employed.id,
      delegatedBy: actorOf(manager.id),
    });

    const { space } = await env.spaceService.createConversationSpace({
      title: 'Manager 的小队',
      createdBy: actorOf(manager.id),
      origin: 'agent',
    });
    const ok = await env.spaceService.addMember({
      spaceRef: space.id,
      member: { type: 'agent', id: employed.id },
      actor: actorOf(manager.id),
    });
    assert.equal(ok.added, true);

    await assert.rejects(
      env.spaceService.addMember({
        spaceRef: space.id,
        member: { type: 'agent', id: stranger.id },
        actor: actorOf(manager.id),
      }),
      (error: unknown) => {
        const coagent = error as CoagentError;
        assert.equal(coagent.code, 'conflict');
        assert.match(coagent.message, /没有任何共处的协作空间/);
        assert.match(coagent.message, /delegate_task|request_human/);
        return true;
      },
    );
  });

  it('Agent 改不了人建的空间与人机频道——那是人的组织结构', async () => {
    const manager = await env.createAgent({ name: 'mgr', role: 'manager' });
    const other = await env.createAgent({ name: 'other' });
    await env.taskService.delegate({
      title: '干活',
      spec: '。',
      assignee: other.id,
      delegatedBy: actorOf(manager.id),
    });

    const humanSpace = await env.spaceService.createConversationSpace({
      title: '人自己建的',
      createdBy: 'human',
      members: [{ type: 'agent', id: manager.id }],
    });
    await assert.rejects(
      env.spaceService.addMember({
        spaceRef: humanSpace.space.id,
        member: { type: 'agent', id: other.id },
        actor: actorOf(manager.id),
      }),
      /只有人能/,
    );

    // 人机频道（内核为 coagent do 开的会话）同理
    const channel = await env.taskService.createConversation({
      title: '人机频道',
      createdBy: 'human',
      participants: ['human', actorOf(manager.id)],
    });
    await assert.rejects(
      env.spaceService.addMember({
        spaceRef: `conversation:${channel.id}`,
        member: { type: 'agent', id: other.id },
        actor: actorOf(manager.id),
      }),
      /只有人能/,
    );
  });

  it('不在空间里的 Agent 改不了它，哪怕那是个 Agent 建的空间', async () => {
    const m1 = await env.createAgent({ name: 'mgr1', role: 'manager' });
    const m2 = await env.createAgent({ name: 'mgr2', role: 'leader' });
    const { space } = await env.spaceService.createConversationSpace({
      title: 'mgr1 的小队',
      createdBy: actorOf(m1.id),
      origin: 'agent',
    });
    await assert.rejects(
      env.spaceService.addMember({
        spaceRef: space.id,
        member: { type: 'human', id: 'human' },
        actor: actorOf(m2.id),
      }),
      /你不在协作空间/,
    );
  });

  it('人始终能改 Agent 建的空间——人是最终权威', async () => {
    const manager = await env.createAgent({ name: 'mgr', role: 'manager' });
    const anyone = await env.createAgent({ name: 'anyone' });
    const { space } = await env.spaceService.createConversationSpace({
      title: 'Manager 的小队',
      createdBy: actorOf(manager.id),
      origin: 'agent',
    });
    const result = await env.spaceService.addMember({
      spaceRef: space.id,
      member: { type: 'agent', id: anyone.id },
      actor: 'human',
    });
    assert.equal(result.added, true);
  });
});

describe('审计：成员变动能区分是谁加的（票上第 11 条）', () => {
  it('人加的与 Agent 加的在成员行与事件上都分得开', async () => {
    const manager = await env.createAgent({ name: 'mgr', role: 'manager' });
    const byHuman = await env.createAgent({ name: 'by-human' });
    const byAgent = await env.createAgent({ name: 'by-agent' });
    await env.taskService.delegate({
      title: '干活',
      spec: '。',
      assignee: byAgent.id,
      delegatedBy: actorOf(manager.id),
    });

    const { space } = await env.spaceService.createConversationSpace({
      title: '混合来源',
      createdBy: actorOf(manager.id),
      origin: 'agent',
    });
    await env.spaceService.addMember({
      spaceRef: space.id,
      member: { type: 'agent', id: byHuman.id },
      actor: 'human',
      note: '人拉的',
    });
    await env.spaceService.addMember({
      spaceRef: space.id,
      member: { type: 'agent', id: byAgent.id },
      actor: actorOf(manager.id),
      note: 'Manager 拉的',
    });

    const members = await spaces.allMembers(space.id);
    const byId = new Map(members.map((m) => [m.id, m]));
    assert.equal(byId.get(byHuman.id)!.addedBy, 'human');
    assert.equal(byId.get(byAgent.id)!.addedBy, actorOf(manager.id));

    const added = (await env.eventLog.query({ conversationId: space.subjectId })).filter(
      (e) => e.type === SPACE_EVENT_TYPES.memberAdded,
    );
    assert.deepEqual(
      added.map((e) => `${e.actor}|${e.payload.addedBy}|${e.payload.note}`),
      [`human|human|人拉的`, `${actorOf(manager.id)}|${actorOf(manager.id)}|Manager 拉的`],
    );
  });
});

describe('冻结语义（票上第 10 条）', () => {
  it('会话空间冻结后不再投递，且报错说清原因；历史仍然读得到', async () => {
    const alice = await env.createAgent({ name: 'alice' });
    const { space, conversation } = await env.spaceService.createConversationSpace({
      title: '要冻的空间',
      createdBy: 'human',
      members: [{ type: 'agent', id: alice.id }],
    });
    await env.taskService.postConversationMessage({
      conversationId: conversation.id,
      text: '冻结前',
      actor: 'human',
    });

    await env.spaceService.freeze({ spaceRef: space.id, actor: 'human', note: '这拨人散了' });

    await assert.rejects(
      env.taskService.postConversationMessage({
        conversationId: conversation.id,
        text: '冻结后',
        actor: 'human',
      }),
      (error: unknown) => {
        const coagent = error as CoagentError;
        assert.equal(coagent.code, 'conflict');
        assert.match(coagent.message, /已冻结/);
        return true;
      },
    );

    // 历史可读
    const thread = await env.taskService.readThread({ conversationId: conversation.id });
    assert.ok(thread.some((e) => e.payload.text === '冻结前'));
    // 冻结后那条一个字都没落库——它压根没投出去，留一条"发了但没人收到"的记录更糟
    assert.ok(!thread.some((e) => e.payload.text === '冻结后'));

    // 解冻之后恢复
    await env.spaceService.unfreeze({ spaceRef: space.id, actor: 'human' });
    const after = await env.taskService.postConversationMessage({
      conversationId: conversation.id,
      text: '解冻后',
      actor: 'human',
    });
    assert.deepEqual(after.deliveredTo, [alice.id]);
  });

  it('冻结的空间不接受加成员——改了也没意义，所以当场拒绝', async () => {
    const alice = await env.createAgent({ name: 'alice' });
    const { space } = await env.spaceService.createConversationSpace({
      title: '要冻的空间',
      createdBy: 'human',
    });
    await env.spaceService.freeze({ spaceRef: space.id, actor: 'human' });
    await assert.rejects(
      env.spaceService.addMember({
        spaceRef: space.id,
        member: { type: 'agent', id: alice.id },
        actor: 'human',
      }),
      /已冻结/,
    );
  });
});

describe('人机频道行为不回归（票上第 3 条：泛化现役结构）', () => {
  it('coagent do 走 Manager 那条路时，人机频道仍然把话投给 Manager', async () => {
    const manager = await env.createAgent({ name: 'mgr', role: 'manager' });
    const result = await env.taskService.startWork({ request: '帮我看看结算为什么慢' });

    assert.equal(result.routing.mode, 'manager');
    assert.equal(result.task, null);
    // 澄清消息投给了 Manager
    assert.ok(env.delivered.some((d) => d.agentId === manager.id));

    // 会话上有空间，成员是人 + Manager，participants 是同步出来的
    const space = await env.spaceService.requireForSubject('conversation', result.conversation.id);
    assert.equal(space.origin, 'kernel', '内核开的会话不该被记成"人显式建的空间"');
    assert.deepEqual(
      (await spaces.allMembers(space.id)).map((m) => `${m.type}:${m.id}`).sort(),
      [`agent:${manager.id}`, 'human:human'].sort(),
    );
    assert.deepEqual(
      [...result.conversation.participants].sort(),
      ['human', actorOf(manager.id)].sort(),
    );

    // 人回一句话仍然投得到 Manager（04 号票的澄清回合）
    const posted = await env.taskService.postConversationMessage({
      conversationId: result.conversation.id,
      text: '结算慢在批量导出那一步',
      actor: 'human',
    });
    assert.deepEqual(posted.deliveredTo, [manager.id]);
  });

  it('直派模式建的会话也有空间，成员只有人（那条路上 Worker 不进人机频道）', async () => {
    await env.createAgent({ name: 'w1' });
    const result = await env.taskService.startWork({ request: '直接干' });
    assert.equal(result.routing.mode, 'direct');
    const space = await env.spaceService.requireForSubject('conversation', result.conversation.id);
    assert.deepEqual(
      (await spaces.allMembers(space.id)).map((m) => `${m.type}:${m.id}`),
      ['human:human'],
    );
  });
});

describe('枚举与计数的纪律（提交 b432014 的红线）', () => {
  it('成员枚举 keyset 分页能走完，一个都不漏', async () => {
    const ids: string[] = [];
    for (let i = 0; i < 7; i += 1) {
      const agent = await env.createAgent({ name: `member-${i}` });
      ids.push(agent.id);
    }
    const { space } = await env.spaceService.createConversationSpace({
      title: '大空间',
      createdBy: 'human',
      members: ids.map((id) => ({ type: 'agent' as const, id })),
    });

    // 一页只要 2 个，靠游标走完
    const walked: string[] = [];
    let cursor = undefined as undefined | { type: 'human' | 'agent' | 'team'; id: string };
    for (let page = 0; page < 100; page += 1) {
      const result = await env.spaceService.listMembers(space.id, {
        ...(cursor !== undefined ? { after: cursor } : {}),
        limit: 2,
      });
      walked.push(...result.members.map((m) => `${m.type}:${m.id}`));
      if (result.nextCursor === null) break;
      cursor = result.nextCursor;
    }
    assert.equal(walked.length, 8, '7 个 Agent + 人');
    assert.equal(new Set(walked).size, 8, '不重复');
    // 计数是 SQL 聚合，与走完的结果一致
    assert.equal(await env.spaceService.countMembers(space.id), 8);
  });

  it('空间列表的 keyset 游标排除自身，分页能走完', async () => {
    for (let i = 0; i < 5; i += 1) {
      await env.spaceService.createConversationSpace({ title: `空间-${i}`, createdBy: 'human' });
    }
    const seen: string[] = [];
    let afterId: string | undefined;
    for (let page = 0; page < 100; page += 1) {
      const batch = await env.spaceService.list({
        kind: 'conversation',
        order: 'asc',
        limit: 2,
        ...(afterId !== undefined ? { afterId } : {}),
      });
      if (batch.length === 0) break;
      seen.push(...batch.map((s) => s.id));
      afterId = batch[batch.length - 1]!.id;
    }
    assert.equal(seen.length, 5);
    assert.equal(new Set(seen).size, 5);
  });
});

describe('成员增删幂等（11 号票；SPEC §10：全员幂等）', () => {
  /** 数一个空间的成员变动事件（memberAdded / memberRemoved）。 */
  async function memberEvents(spaceId: string, type: string) {
    const space = await env.spaceService.get(spaceId);
    const events = await env.eventLog.query({ conversationId: space.subjectId });
    return events.filter((e) => e.type === type);
  }

  it('addMember 同键重放：不重复加、回放首次结果——即使成员中途已被移走', async () => {
    const alice = await env.createAgent({ name: 'alice' });
    const { space } = await env.spaceService.createConversationSpace({
      title: '幂等小队',
      createdBy: 'human',
    });

    const first = await env.spaceService.addMember({
      spaceRef: space.id,
      member: { type: 'agent', id: alice.id },
      actor: 'human',
      idempotencyKey: 'k-add-1',
    });
    assert.equal(first.added, true);

    // 同键重放：返回首次结果，副作用一次都不会重做
    const replayed = await env.spaceService.addMember({
      spaceRef: space.id,
      member: { type: 'agent', id: alice.id },
      actor: 'human',
      idempotencyKey: 'k-add-1',
    });
    assert.equal(replayed.added, true, '回放的是首次结果，不是按当下状态再判一次');
    assert.equal(replayed.memberCount, first.memberCount);
    assert.equal((await memberEvents(space.id, SPACE_EVENT_TYPES.memberAdded)).length, 1);

    // 中途真的把人移走了，同键重放仍然只是回放——绝不把人又加回来
    await env.spaceService.removeMember({
      spaceRef: space.id,
      member: { type: 'agent', id: alice.id },
      actor: 'human',
    });
    const replayedAfterRemoval = await env.spaceService.addMember({
      spaceRef: space.id,
      member: { type: 'agent', id: alice.id },
      actor: 'human',
      idempotencyKey: 'k-add-1',
    });
    assert.equal(replayedAfterRemoval.added, true, '仍是首次结果的回放');
    assert.equal(await spaces.countMembers(space.id), 1, '重放不重新加人（只剩创建者）');
    assert.equal((await memberEvents(space.id, SPACE_EVENT_TYPES.memberAdded)).length, 1);
  });

  it('addMember 同键但换了成员/空间：不是重试，各自生效（内容指纹参与作用域）', async () => {
    const alice = await env.createAgent({ name: 'alice' });
    const bob = await env.createAgent({ name: 'bob' });
    const { space: spaceA } = await env.spaceService.createConversationSpace({
      title: 'A 队',
      createdBy: 'human',
    });
    const { space: spaceB } = await env.spaceService.createConversationSpace({
      title: 'B 队',
      createdBy: 'human',
    });

    // 同键换成员：模型极爱复用 "retry" 这种键，第二个不能被静默回放成第一个
    const first = await env.spaceService.addMember({
      spaceRef: spaceA.id,
      member: { type: 'agent', id: alice.id },
      actor: 'human',
      idempotencyKey: 'retry',
    });
    const second = await env.spaceService.addMember({
      spaceRef: spaceA.id,
      member: { type: 'agent', id: bob.id },
      actor: 'human',
      idempotencyKey: 'retry',
    });
    assert.equal(first.added, true);
    assert.equal(second.added, true, '换了成员就必须真的执行，不许回放');
    assert.equal((await memberEvents(spaceA.id, SPACE_EVENT_TYPES.memberAdded)).length, 2);

    // 同键换空间：同样各自生效
    await env.spaceService.addMember({
      spaceRef: spaceB.id,
      member: { type: 'agent', id: alice.id },
      actor: 'human',
      idempotencyKey: 'retry',
    });
    assert.equal((await memberEvents(spaceB.id, SPACE_EVENT_TYPES.memberAdded)).length, 1);
    assert.equal(await spaces.countMembers(spaceB.id), 2);
  });

  it('removeMember 同键重放：不重复删、回放首次结果——即使成员中途又被加回来', async () => {
    const alice = await env.createAgent({ name: 'alice' });
    const { space } = await env.spaceService.createConversationSpace({
      title: '幂等小队',
      createdBy: 'human',
      members: [{ type: 'agent', id: alice.id }],
    });

    const first = await env.spaceService.removeMember({
      spaceRef: space.id,
      member: { type: 'agent', id: alice.id },
      actor: 'human',
      idempotencyKey: 'k-rm-1',
    });
    assert.equal(first.removed, true);

    // 同键重放：返回首次结果（removed=true），而不是按当下状态变成"本来就不在"
    const replayed = await env.spaceService.removeMember({
      spaceRef: space.id,
      member: { type: 'agent', id: alice.id },
      actor: 'human',
      idempotencyKey: 'k-rm-1',
    });
    assert.equal(replayed.removed, true, '回放的是首次结果');
    assert.equal(replayed.memberCount, first.memberCount);
    assert.equal((await memberEvents(space.id, SPACE_EVENT_TYPES.memberRemoved)).length, 1);

    // 中途把人加回来了，同键重放绝不能对他再来一刀
    await env.spaceService.addMember({
      spaceRef: space.id,
      member: { type: 'agent', id: alice.id },
      actor: 'human',
    });
    const replayedAfterReAdd = await env.spaceService.removeMember({
      spaceRef: space.id,
      member: { type: 'agent', id: alice.id },
      actor: 'human',
      idempotencyKey: 'k-rm-1',
    });
    assert.equal(replayedAfterReAdd.removed, true, '仍是首次结果的回放');
    assert.equal(
      await spaces.findMember(space.id, { type: 'agent', id: alice.id }).then((m) => m !== null),
      true,
      '重放不重新删人',
    );
    assert.equal((await memberEvents(space.id, SPACE_EVENT_TYPES.memberRemoved)).length, 1);
  });

  it('不带幂等键的行为不变：重复加/删是按当下状态判定的空操作', async () => {
    const alice = await env.createAgent({ name: 'alice' });
    const { space } = await env.spaceService.createConversationSpace({
      title: '幂等小队',
      createdBy: 'human',
    });

    const added = await env.spaceService.addMember({
      spaceRef: space.id,
      member: { type: 'agent', id: alice.id },
      actor: 'human',
    });
    assert.equal(added.added, true);
    const again = await env.spaceService.addMember({
      spaceRef: space.id,
      member: { type: 'agent', id: alice.id },
      actor: 'human',
    });
    assert.equal(again.added, false, '不带键时重复加仍是无害空操作');
    assert.equal((await memberEvents(space.id, SPACE_EVENT_TYPES.memberAdded)).length, 1);

    const removed = await env.spaceService.removeMember({
      spaceRef: space.id,
      member: { type: 'agent', id: alice.id },
      actor: 'human',
    });
    assert.equal(removed.removed, true);
    const removedAgain = await env.spaceService.removeMember({
      spaceRef: space.id,
      member: { type: 'agent', id: alice.id },
      actor: 'human',
    });
    assert.equal(removedAgain.removed, false);
    assert.equal((await memberEvents(space.id, SPACE_EVENT_TYPES.memberRemoved)).length, 1);
  });
});
