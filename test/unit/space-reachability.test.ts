import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  decideReachability,
  type ReachabilitySpaceFact,
} from '../../src/kernel/spaces/reachability.js';

const alice = { type: 'agent', id: 'agt_alice' } as const;
const bob = { type: 'agent', id: 'agt_bob' } as const;

const space = (
  over: Partial<ReachabilitySpaceFact> & Pick<ReachabilitySpaceFact, 'id'>,
): ReachabilitySpaceFact => ({
  title: '空间',
  kind: 'conversation',
  origin: 'human',
  status: 'active',
  ...over,
});

describe('可达性判定（24 号票暴露给 21 号票的纯函数）', () => {
  it('共处一个未冻结的空间 → 可达，并说出经由哪个空间', () => {
    const result = decideReachability({
      from: alice,
      to: bob,
      sharedSpaces: [space({ id: 'spc_1', title: '后端小队' })],
    });
    assert.equal(result.reachable, true);
    assert.ok(result.reachable);
    assert.equal(result.via.id, 'spc_1');
    assert.equal(result.via.title, '后端小队');
    assert.deepEqual(result.alsoIn, []);
  });

  it('共处多个空间时 via 取第一个未冻结的，其余进 alsoIn（调用方要能全看到）', () => {
    const result = decideReachability({
      from: alice,
      to: bob,
      sharedSpaces: [
        space({ id: 'spc_frozen', status: 'frozen' }),
        space({ id: 'spc_a', title: 'A' }),
        space({ id: 'spc_b', title: 'B' }),
      ],
    });
    assert.ok(result.reachable);
    assert.equal(result.via.id, 'spc_a');
    assert.deepEqual(
      result.alsoIn.map((s) => s.id),
      ['spc_b'],
    );
  });

  it('没有任何共处空间 → 不可达，理由是 no_shared_space 且给出两条出路', () => {
    const result = decideReachability({ from: alice, to: bob, sharedSpaces: [] });
    assert.equal(result.reachable, false);
    assert.ok(!result.reachable);
    assert.equal(result.reason, 'no_shared_space');
    // 21 号票的验收标准点名要这两条指引
    assert.match(result.message, /派单方/);
    assert.match(result.message, /同一个协作空间|拉进/);
  });

  it('共处的空间全被冻结 → 与"压根没共处"必须分得开', () => {
    const result = decideReachability({
      from: alice,
      to: bob,
      sharedSpaces: [space({ id: 'spc_done', title: '已收尾的任务线程', kind: 'task_thread', origin: 'kernel', status: 'frozen' })],
    });
    assert.ok(!result.reachable);
    assert.equal(result.reason, 'all_shared_spaces_frozen');
    assert.equal(result.frozen.length, 1);
    assert.equal(result.frozen[0]?.id, 'spc_done');
    assert.match(result.message, /冻结/);
  });

  it('自己给自己发不算可达——它是调用方的逻辑错，不是"没人拉你们进空间"', () => {
    const result = decideReachability({
      from: alice,
      to: { type: 'agent', id: 'agt_alice' },
      sharedSpaces: [space({ id: 'spc_1' })],
    });
    assert.ok(!result.reachable);
    assert.equal(result.reason, 'same_member');
  });

  it('判定只看输入，不看别的——同一份输入永远给同一个答案', () => {
    const input = {
      from: alice,
      to: bob,
      sharedSpaces: [space({ id: 'spc_1' })],
    };
    assert.deepEqual(decideReachability(input), decideReachability(input));
  });
});
