import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { CoagentError } from '../../src/shared/errors.js';
import {
  TASK_STATUSES,
  allowedTriggers,
  assertTransition,
  isTerminalStatus,
} from '../../src/kernel/tasks/state-machine.js';

/**
 * 任务状态机（SPEC §8.3）。
 *
 * 这是"状态入库、只能经受控入口迁移"的第一道执法点：迁移合法性是纯函数，
 * 任何调用路径（MCP 工具、REST、人工验收）都得先过它。
 */
describe('任务状态机 (SPEC §8.3)', () => {
  it('状态全集就是规格里那六个', () => {
    assert.deepEqual([...TASK_STATUSES].sort(), [
      'assigned',
      'blocked',
      'completed',
      'in_progress',
      'revision',
      'submitted',
    ]);
  });

  it('走通主干：assigned → in_progress → submitted → completed', () => {
    assert.equal(assertTransition('assigned', 'ack_task'), 'in_progress');
    assert.equal(assertTransition('in_progress', 'submit_task'), 'submitted');
    assert.equal(assertTransition('submitted', 'accept_result'), 'completed');
  });

  it('回炉与阻塞：submitted → revision / blocked，两者都能重派回 assigned', () => {
    assert.equal(assertTransition('submitted', 'request_revision'), 'revision');
    assert.equal(assertTransition('submitted', 'report_blocked'), 'blocked');
    assert.equal(assertTransition('revision', 'redispatch'), 'assigned');
    assert.equal(assertTransition('blocked', 'redispatch'), 'assigned');
  });

  it('未 ack 就提交是非法迁移，报 invalid_transition 而不是悄悄放行', () => {
    assert.throws(
      () => assertTransition('assigned', 'submit_task'),
      (error: unknown) => {
        assert.ok(error instanceof CoagentError);
        assert.equal(error.code, 'invalid_transition');
        assert.equal(error.details?.from, 'assigned');
        assert.equal(error.details?.trigger, 'submit_task');
        return true;
      },
    );
  });

  it('completed 是终态，任何触发都迁不出去', () => {
    assert.equal(isTerminalStatus('completed'), true);
    assert.equal(allowedTriggers('completed').length, 0);
    for (const trigger of ['ack_task', 'submit_task', 'accept_result', 'redispatch'] as const) {
      assert.throws(() => assertTransition('completed', trigger), CoagentError);
    }
  });

  it('错误信息里点名当前状态可用的触发，让调用方能自我修正', () => {
    try {
      assertTransition('submitted', 'ack_task');
      assert.fail('应当抛错');
    } catch (error) {
      assert.ok(error instanceof CoagentError);
      assert.deepEqual(error.details?.allowedTriggers, allowedTriggers('submitted'));
      assert.match(error.message, /accept_result/);
    }
  });
});
