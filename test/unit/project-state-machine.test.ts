import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  PROJECT_STATUSES,
  allowedProjectTriggers,
  assertProjectTransition,
  isProjectOpenForWork,
  isTerminalProjectStatus,
  toProjectStatus,
} from '../../src/kernel/projects/state-machine.js';
import { CoagentError } from '../../src/shared/errors.js';

/**
 * 项目状态机（SPEC §4：`draft → active → paused → completed → archived`，入库）。
 *
 * 与任务状态机同款纪律：合法性只有这一份纯函数表，所有迁移入口在改 DB 之前必须过它。
 */

describe('项目状态机 (SPEC §4)', () => {
  it('状态全集就是规格写的那五个', () => {
    assert.deepEqual([...PROJECT_STATUSES], [
      'draft',
      'active',
      'paused',
      'completed',
      'archived',
    ]);
  });

  it('draft 靠 activate 开工，active 可暂停，paused 可恢复', () => {
    assert.equal(assertProjectTransition('draft', 'activate'), 'active');
    assert.equal(assertProjectTransition('active', 'pause'), 'paused');
    assert.equal(assertProjectTransition('paused', 'resume'), 'active');
  });

  it('完成只能从"干过活"的状态发起——draft 直接完成是撒谎', () => {
    assert.equal(assertProjectTransition('active', 'complete'), 'completed');
    assert.equal(assertProjectTransition('paused', 'complete'), 'completed');
    assert.throws(
      () => assertProjectTransition('draft', 'complete'),
      (error: unknown) =>
        error instanceof CoagentError && error.code === 'invalid_transition',
    );
  });

  it('归档是收纳动作：任何未归档状态都有这条出口，否则建错的 draft 会永远挂在工作树上', () => {
    for (const status of ['draft', 'active', 'paused', 'completed'] as const) {
      assert.equal(assertProjectTransition(status, 'archive'), 'archived');
    }
  });

  it('archived 是终态，没有任何出边', () => {
    assert.equal(isTerminalProjectStatus('archived'), true);
    assert.deepEqual(allowedProjectTriggers('archived'), []);
    assert.throws(
      () => assertProjectTransition('archived', 'activate'),
      (error: unknown) =>
        error instanceof CoagentError &&
        error.code === 'invalid_transition' &&
        /终态/.test(error.message),
    );
  });

  it('非法迁移的报错要说清"当前能做什么"——读它的多半是个 Agent', () => {
    try {
      assertProjectTransition('completed', 'pause');
      assert.fail('应当抛错');
    } catch (error) {
      assert.ok(error instanceof CoagentError);
      assert.equal(error.code, 'invalid_transition');
      assert.match(error.message, /archive/);
      assert.deepEqual(error.details?.allowedTriggers, ['archive']);
    }
  });

  it('能不能往项目里派新活，由状态说了算', () => {
    assert.equal(isProjectOpenForWork('active'), true);
    // draft 也算：项目刚建出来还没显式启动，此时挂第一个任务是最自然的动作
    assert.equal(isProjectOpenForWork('draft'), true);
    for (const closed of ['paused', 'completed', 'archived'] as const) {
      assert.equal(isProjectOpenForWork(closed), false);
    }
  });

  it('库里出现未知状态属于数据损坏，必须吵闹地失败', () => {
    assert.equal(toProjectStatus('active'), 'active');
    assert.throws(
      () => toProjectStatus('zombie'),
      (error: unknown) => error instanceof CoagentError && error.code === 'internal',
    );
  });
});
