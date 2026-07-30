import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  SPACE_KINDS,
  SPACE_MEMBER_TYPES,
  SPACE_ORIGINS,
  SPACE_STATUSES,
  actorToMember,
  assertSpaceTransition,
  formatMemberRef,
  isSpaceDeliverable,
  memberEditPolicy,
  memberToActor,
  parseMemberRef,
  spaceStatusPolicy,
  subjectTypeOfKind,
  toSpaceKind,
  toSpaceStatus,
} from '../../src/kernel/spaces/state-machine.js';

describe('协作空间状态机（24 号票）', () => {
  it('三种类型、三种来源、两种状态、三类成员单位', () => {
    assert.deepEqual([...SPACE_KINDS], ['conversation', 'project', 'task_thread']);
    assert.deepEqual([...SPACE_ORIGINS], ['kernel', 'human', 'agent']);
    assert.deepEqual([...SPACE_STATUSES], ['active', 'frozen']);
    // 三档齐全：human / agent / team（team 的 id 是 teams 目录名，05 号票接活）
    assert.deepEqual([...SPACE_MEMBER_TYPES], ['human', 'agent', 'team']);
  });

  it('每种类型锚定一种一等对象——空间没有自己的消息流', () => {
    assert.equal(subjectTypeOfKind('conversation'), 'conversation');
    assert.equal(subjectTypeOfKind('project'), 'project');
    assert.equal(subjectTypeOfKind('task_thread'), 'task');
  });

  it('冻结 / 解冻是唯一两条边，重复迁移报 invalid_transition', () => {
    assert.equal(assertSpaceTransition('active', 'freeze'), 'frozen');
    assert.equal(assertSpaceTransition('frozen', 'unfreeze'), 'active');
    assert.throws(() => assertSpaceTransition('frozen', 'freeze'), /invalid_transition|已经/);
    assert.throws(() => assertSpaceTransition('active', 'unfreeze'), /invalid_transition|没有被冻结/);
  });

  it('只有未冻结的空间可投递（冻结后历史可读、投递失效）', () => {
    assert.equal(isSpaceDeliverable('active'), true);
    assert.equal(isSpaceDeliverable('frozen'), false);
  });

  describe('成员编辑分权：一张表，三种策略', () => {
    it('任务线程的成员是内核推导的，任何人手工改都要报错', () => {
      assert.equal(memberEditPolicy({ kind: 'task_thread', origin: 'kernel' }), 'derived');
      // 来源不影响这一档：任务线程永远是推导的
      assert.equal(memberEditPolicy({ kind: 'task_thread', origin: 'human' }), 'derived');
    });

    it('人机频道与人建的会话空间只有人能改成员', () => {
      assert.equal(memberEditPolicy({ kind: 'conversation', origin: 'kernel' }), 'human_only');
      assert.equal(memberEditPolicy({ kind: 'conversation', origin: 'human' }), 'human_only');
    });

    it('Agent 自己建的空间、以及项目空间，成员 Agent 也能改（人始终能改）', () => {
      assert.equal(
        memberEditPolicy({ kind: 'conversation', origin: 'agent' }),
        'human_and_agent_members',
      );
      assert.equal(
        memberEditPolicy({ kind: 'project', origin: 'kernel' }),
        'human_and_agent_members',
      );
      assert.equal(
        memberEditPolicy({ kind: 'project', origin: 'agent' }),
        'human_and_agent_members',
      );
    });
  });

  describe('状态由谁驱动', () => {
    it('任务线程与项目空间的状态跟着 subject 走，手工冻结要被拒', () => {
      assert.equal(spaceStatusPolicy('task_thread'), 'kernel');
      assert.equal(spaceStatusPolicy('project'), 'kernel');
    });

    it('会话空间没有自动驱动源，人可以自己冻结', () => {
      assert.equal(spaceStatusPolicy('conversation'), 'manual');
    });
  });

  describe('成员 ↔ actor 映射（单机单用户，human 收敛成一个规范值）', () => {
    it('三类成员都能双向转换', () => {
      assert.equal(memberToActor({ type: 'human', id: 'human' }), 'human');
      assert.equal(memberToActor({ type: 'agent', id: 'agt_1' }), 'agent:agt_1');
      assert.equal(memberToActor({ type: 'team', id: 'tem_1' }), 'team:tem_1');

      assert.deepEqual(actorToMember('human'), { type: 'human', id: 'human' });
      assert.deepEqual(actorToMember('agent:agt_1'), { type: 'agent', id: 'agt_1' });
      assert.deepEqual(actorToMember('team:tem_1'), { type: 'team', id: 'tem_1' });
    });

    it('human 的变体收敛成规范值——单用户系统里它们是同一个人', () => {
      assert.deepEqual(actorToMember('human:desktop'), { type: 'human', id: 'human' });
    });

    it('内核不是成员：它是同步的执行者而不是参与者', () => {
      assert.throws(() => actorToMember('kernel'), /invalid_request|内核/);
    });

    it('成员引用的文本形态与 actor 一致，CLI / REST 直接用它', () => {
      assert.equal(formatMemberRef({ type: 'agent', id: 'agt_1' }), 'agent:agt_1');
      assert.deepEqual(parseMemberRef('agent:agt_1'), { type: 'agent', id: 'agt_1' });
      assert.deepEqual(parseMemberRef('human'), { type: 'human', id: 'human' });
      assert.throws(() => parseMemberRef('widget:w_1'), /未知的成员单位/);
      assert.throws(() => parseMemberRef('agent:'), /成员引用格式/);
    });
  });

  it('库里出现未知类型/状态属于数据损坏，不静默收敛', () => {
    assert.equal(toSpaceKind('project'), 'project');
    assert.equal(toSpaceStatus('frozen'), 'frozen');
    assert.throws(() => toSpaceKind('room'), /internal|未知/);
    assert.throws(() => toSpaceStatus('closed'), /internal|未知/);
  });
});
