import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createTaskTestEnv, type TaskTestEnv } from '../helpers/task-env.js';

/**
 * 团队作为协作空间的成员单位（24 号票留的 `member_type='team'` 那一档，05 号票接活）。
 *
 * 用户定案原文：「随时添加、移除 Agent 或 Team」。所以这里验的核心**不是**"能不能
 * 加进去"，而是 **加了要生效**：把整个团队拉进一个空间之后，队里的 Agent 就该在
 * 那个空间里可达。做不到的话，"把团队拉进来"就是一个加得进去、却对投递毫无作用的
 * 动作——本项目明令禁止的"设了没生效且不报错"。
 *
 * DB 是真 Postgres（PGlite），团队资产是真文件，空间服务是真实现。
 */

let env: TaskTestEnv;

const TEAM_YAML = [
  'title: 编码小队',
  'members:',
  '  - name: dev',
  '    role: worker',
  '    vendor: claude-code',
].join('\n');

beforeEach(async () => {
  env = await createTaskTestEnv();
  env.writeTeam('coding', { 'team.yaml': TEAM_YAML, 'prompts/dev.md': '# dev\n' });
});

afterEach(async () => {
  await env?.close();
});

/** 建一个属于 coding 团队的 Agent（模拟按模板实例化出来的那种）。 */
async function teamAgent(name: string): Promise<{ id: string; name: string }> {
  const created = await env.agentStore.create({
    name,
    vendor: 'claude-code',
    cwd: env.tasksRoot,
    role: 'worker',
    teamId: 'coding',
    sessionId: `sess-${name}`,
  });
  return { id: created.id, name: created.name };
}

describe('把整个团队拉进协作空间', () => {
  it('团队成员行落库，成员引用是 team:<团队名>（目录名即标识）', async () => {
    const { space } = await env.spaceService.createConversationSpace({
      title: '需求讨论',
      createdBy: 'human',
    });
    const result = await env.spaceService.addMember({
      spaceRef: space.id,
      member: { type: 'team', id: 'coding' },
      actor: 'human',
    });
    assert.equal(result.added, true);
    assert.deepEqual(result.member, { type: 'team', id: 'coding' });

    const detail = await env.spaceService.detail(space.id);
    assert.ok(detail.members.some((m) => m.type === 'team' && m.id === 'coding'));
    assert.equal(detail.memberCount, 2); // human + team
  });

  it('**加了就生效**：队里的 Agent 因此与空间里的人互相可达', async () => {
    const dev = await teamAgent('coding-dev');
    const { space } = await env.spaceService.createConversationSpace({
      title: '需求讨论',
      createdBy: 'human',
    });

    // 拉团队之前：不可达
    const before = await env.spaceService.reachabilityBetween({
      from: { type: 'human', id: 'human' },
      to: { type: 'agent', id: dev.id },
    });
    assert.equal(before.reachable, false);

    await env.spaceService.addMember({
      spaceRef: space.id,
      member: { type: 'team', id: 'coding' },
      actor: 'human',
    });

    // 拉团队之后：可达，而且说得出是经由哪个空间
    const after = await env.spaceService.reachabilityBetween({
      from: { type: 'human', id: 'human' },
      to: { type: 'agent', id: dev.id },
    });
    assert.equal(after.reachable, true);
    if (after.reachable) assert.equal(after.via.id, space.id);
  });

  it('同队两个 Agent 因为团队同在一个空间而互相可达', async () => {
    const a = await teamAgent('coding-dev');
    const b = await teamAgent('coding-review');
    const { space } = await env.spaceService.createConversationSpace({
      title: '队内频道',
      createdBy: 'human',
      members: [{ type: 'team', id: 'coding' }],
    });

    const reach = await env.spaceService.reachabilityBetween({
      from: { type: 'agent', id: a.id },
      to: { type: 'agent', id: b.id },
    });
    assert.equal(reach.reachable, true);
    if (reach.reachable) assert.equal(reach.via.id, space.id);
  });

  it('两边都以两种身份命中同一个空间时不出重复 —— via/alsoIn 不该把它列两遍', async () => {
    const a = await teamAgent('coding-dev');
    const b = await teamAgent('coding-review');
    const { space } = await env.spaceService.createConversationSpace({
      title: '队内频道',
      createdBy: 'human',
      members: [
        { type: 'team', id: 'coding' },
        { type: 'agent', id: a.id },
        { type: 'agent', id: b.id },
      ],
    });

    const reach = await env.spaceService.reachabilityBetween({
      from: { type: 'agent', id: a.id },
      to: { type: 'agent', id: b.id },
    });
    assert.equal(reach.reachable, true);
    if (reach.reachable) {
      assert.equal(reach.via.id, space.id);
      assert.deepEqual(reach.alsoIn, [], '同一个空间被列了不止一次');
    }
  });

  it('不属于这个团队的 Agent 不会因此可达', async () => {
    const outsider = await env.createAgent({ name: 'outsider' });
    const dev = await teamAgent('coding-dev');
    await env.spaceService.createConversationSpace({
      title: '队内频道',
      createdBy: 'human',
      members: [{ type: 'team', id: 'coding' }],
    });

    const reach = await env.spaceService.reachabilityBetween({
      from: { type: 'agent', id: outsider.id },
      to: { type: 'agent', id: dev.id },
    });
    assert.equal(reach.reachable, false);
    if (!reach.reachable) assert.equal(reach.reason, 'no_shared_space');
  });

  it('"这个 Agent 在哪些空间里"把团队身份算进去 —— 动态层的频道清单靠它', async () => {
    const dev = await teamAgent('coding-dev');
    const { space } = await env.spaceService.createConversationSpace({
      title: '队内频道',
      createdBy: 'human',
      members: [{ type: 'team', id: 'coding' }],
    });

    const spaces = await env.spaceService.spacesForMember({ type: 'agent', id: dev.id });
    assert.deepEqual(spaces.map((s) => s.id), [space.id]);
  });

  it('把团队移出去之后就不可达了（历史保留，投递停止）', async () => {
    const dev = await teamAgent('coding-dev');
    const { space } = await env.spaceService.createConversationSpace({
      title: '需求讨论',
      createdBy: 'human',
      members: [{ type: 'team', id: 'coding' }],
    });

    const removed = await env.spaceService.removeMember({
      spaceRef: space.id,
      member: { type: 'team', id: 'coding' },
      actor: 'human',
    });
    assert.equal(removed.removed, true);

    const reach = await env.spaceService.reachabilityBetween({
      from: { type: 'human', id: 'human' },
      to: { type: 'agent', id: dev.id },
    });
    assert.equal(reach.reachable, false);
  });

  it('团队目录被删之后，那条成员行仍然查得到、删得掉（查询侧不校验存在性）', async () => {
    const { space } = await env.spaceService.createConversationSpace({
      title: '需求讨论',
      createdBy: 'human',
      members: [{ type: 'team', id: 'coding' }],
    });
    // 人直接把目录删了——团队是他的文件，平台管不着
    const fs = await import('node:fs');
    fs.rmSync(`${env.teamsRoot}/coding`, { recursive: true, force: true });

    const detail = await env.spaceService.detail(space.id);
    assert.ok(detail.members.some((m) => m.type === 'team' && m.id === 'coding'));

    // 拒绝的话，这条成员行就成了既查不了也删不掉的孤儿
    const removed = await env.spaceService.removeMember({
      spaceRef: space.id,
      member: { type: 'team', id: 'coding' },
      actor: 'human',
    });
    assert.equal(removed.removed, true);
  });

  it('冻结后不可达，且理由是"共处但都冻结了"而不是"没共处"', async () => {
    const dev = await teamAgent('coding-dev');
    const { space } = await env.spaceService.createConversationSpace({
      title: '需求讨论',
      createdBy: 'human',
      members: [{ type: 'team', id: 'coding' }],
    });
    await env.spaceService.freeze({ spaceRef: space.id, actor: 'human', note: null });

    const reach = await env.spaceService.reachabilityBetween({
      from: { type: 'human', id: 'human' },
      to: { type: 'agent', id: dev.id },
    });
    assert.equal(reach.reachable, false);
    if (!reach.reachable) assert.equal(reach.reason, 'all_shared_spaces_frozen');
  });

  it('指向不存在的团队 → 写入侧当场报错', async () => {
    const { space } = await env.spaceService.createConversationSpace({
      title: '需求讨论',
      createdBy: 'human',
    });
    await assert.rejects(
      env.spaceService.addMember({
        spaceRef: space.id,
        member: { type: 'team', id: 'nosuchteam' },
        actor: 'human',
      }),
      /找不到团队/,
    );
  });
});

describe('消息投递真的走得通（21 号票的判定同款入口）', () => {
  it('人只把团队拉进会话，队里的 Agent 就收得到人机频道的消息', async () => {
    const dev = await teamAgent('coding-dev');
    const { conversation, space } = await env.spaceService.createConversationSpace({
      title: '需求讨论',
      createdBy: 'human',
    });
    await env.spaceService.addMember({
      spaceRef: space.id,
      member: { type: 'team', id: 'coding' },
      actor: 'human',
    });

    await env.taskService.postConversationMessage({
      conversationId: conversation.id,
      text: '这件事你们看一下',
      actor: 'human',
    });

    // 投递记录里必须真有这一条：可达性判对了、消息也真的送到了
    assert.ok(
      env.delivered.some((entry) => entry.agentId === dev.id),
      `消息没投给 ${dev.name}，实得 ${JSON.stringify(env.delivered.map((d) => d.agentId))}`,
    );
  });
});
