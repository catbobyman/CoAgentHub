import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createTaskTestEnv, type TaskTestEnv } from '../helpers/task-env.js';
import { renderClarifyMessage, type ClarifyCandidate } from '../../src/kernel/prompts/dispatch.js';
import type { ConversationRecord } from '../../src/kernel/conversations/store.js';

/**
 * 名单与闸门的一致性（09 号票票面第 1 条；来源：06 号票评审）。
 *
 * ## 这个文件为什么存在
 *
 * 已发现的系统性弱点是"**平台的名单教模型违反平台的规矩**"：
 * `startWorkViaManager` 曾只列 worker（提交 `4238b49`）、错误文案曾教出双 Leader
 * 路径（提交 `349c76a`）。模型永远跟眼前那份具体的名单走，名单/文案与闸门打架时，
 * 输的是闸门。
 *
 * ## 为什么这类检查在测试里，而不在运行时观察者里
 *
 * 论证写在 `.scratch/v1/design/09-kernel-observers.md` §四，要点是：观察者看的是
 * 运行期数据，而提示词文案与闸门规则**两者都是代码里的常量**，一致不一致编译期
 * 就完全确定。更要命的是运行时检查对已知形态**结构上盲**——`startWorkViaManager`
 * 只列 worker 时，Manager 从来不会去撞任何闸门（它压根不知道 Leader 存在），
 * 于是永远不会有观察者能看见的越权尝试。
 *
 * ## 这个文件怎么用
 *
 * 每次再发现一处"名单/文案教模型违规"，往这里加一条断言，而不是散进各票的测试。
 * 断言的形状统一是：**同一个局面下，名单说的可派集合 == 闸门实际放行的集合**。
 */

let env: TaskTestEnv;

const fakeConversation = (): ConversationRecord =>
  ({
    id: 'cnv_roster',
    title: '澄清',
    status: 'open',
    createdBy: 'human',
    participants: ['human', 'agent:mgr'],
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  }) as ConversationRecord;

/** 建一个带团队归属的 Agent（env.createAgent 只管独立 Agent）。 */
async function makeTeamAgent(
  name: string,
  role: 'leader' | 'worker',
  teamId: string,
): Promise<{ id: string; name: string }> {
  const created = await env.agentStore.create({
    name,
    vendor: 'claude-code',
    cwd: process.cwd(),
    role,
    teamId,
    sessionId: `session-${name}`,
  });
  return { id: created.id, name: created.name };
}

/** 闸门实测：Manager 派给这个人，放行还是拒绝。 */
async function gateAllows(managerId: string, assigneeId: string): Promise<boolean> {
  try {
    await env.taskService.assertAgentMayDelegateTo({
      delegatorAgentId: managerId,
      assignee: assigneeId,
      teamId: null,
    });
    return true;
  } catch {
    return false;
  }
}

/** 名单里这个名字是不是被摆在"可派"的位置上（而不是"请经 Leader / 不能直接派"）。 */
function rosterOffers(message: string, name: string): boolean {
  const offered = message
    .split('\n')
    .filter((line) => line.includes('当前可派的') || line.includes('当前可直接派的'));
  return offered.some((line) => line.includes(name));
}

before(async () => {
  env = await createTaskTestEnv();
});

after(async () => {
  await env?.close();
});

describe('名单与闸门的一致性（09 号票第 1 条）', () => {
  it('三层 Workspace：名单说可派的，闸门一个不拒；名单说不可派的，闸门一个不放', async () => {
    const manager = await env.createAgent({ name: 'roster-mgr', role: 'manager' });
    const soloWorker = await env.createAgent({ name: 'roster-solo', role: 'worker' });
    // 三层结构的关键局面：一个团队里既有 Leader 也有 Worker
    const leader = await makeTeamAgent('roster-leader', 'leader', 'roster-team');
    const teamWorker = await makeTeamAgent('roster-teamed', 'worker', 'roster-team');

    const leaders: ClarifyCandidate[] = [
      { name: leader.name, state: 'active', teamId: 'roster-team' },
    ];
    const workers: ClarifyCandidate[] = [
      { name: soloWorker.name, state: 'active', teamId: null },
      { name: teamWorker.name, state: 'active', teamId: 'roster-team' },
    ];
    const message = renderClarifyMessage(fakeConversation(), '做点事', { leaders, workers });

    for (const [agent, label] of [
      [leader, 'Team Leader'],
      [soloWorker, '独立 Worker'],
      [teamWorker, '有 Leader 的团队里的 Worker'],
    ] as const) {
      const offered = rosterOffers(message, agent.name);
      const allowed = await gateAllows(manager.id, agent.id);
      assert.equal(
        offered,
        allowed,
        `${label}：名单${offered ? '说可派' : '说不可派'}，而闸门${allowed ? '放行' : '拒绝'}。` +
          '两边打架时模型跟名单——这正是 4238b49 那类事故的形状。',
      );
    }
  });

  it('Leader 必须出现在名单上：漏了它，"整块活派给 Leader"这条规矩就无从遵守', async () => {
    const leader = await makeTeamAgent('roster-leader2', 'leader', 'roster-team2');
    const message = renderClarifyMessage(fakeConversation(), '做点事', {
      leaders: [{ name: leader.name, state: 'active', teamId: 'roster-team2' }],
      workers: [{ name: 'someone', state: 'active', teamId: 'roster-team2' }],
    });
    assert.ok(
      rosterOffers(message, leader.name),
      '这正是提交 4238b49 修掉的形态：名单只列 Worker，Manager 压根不知道队里有 Leader',
    );
  });

  it('一个人都没有时，名单不给任何"可派"的错觉，而是指向 send_message', async () => {
    const message = renderClarifyMessage(fakeConversation(), '做点事', {
      leaders: [],
      workers: [],
    });
    assert.match(message, /还没有可用的执行者/);
    assert.ok(
      !message.includes('当前可派的') && !message.includes('当前可直接派的'),
      '没人可派却印一行"当前可派的：（空）"，模型会去猜一个名字试试',
    );
  });
});
