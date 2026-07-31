import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { CoagentError } from '../../src/shared/errors.js';
import {
  TASK_STATUSES,
  allowedTriggers,
  assertTransition,
  isSettledStatus,
  isTaskSettled,
  isTerminalStatus,
} from '../../src/kernel/tasks/state-machine.js';

/**
 * 任务状态机（SPEC §8.3）。
 *
 * 这是"状态入库、只能经受控入口迁移"的第一道执法点：迁移合法性是纯函数，
 * 任何调用路径（MCP 工具、REST、人工验收）都得先过它。
 */
describe('任务状态机 (SPEC §8.3)', () => {
  it('状态全集包含先建后派的 unassigned 与暂停/撤单扩展态', () => {
    assert.deepEqual([...TASK_STATUSES].sort(), [
      'assigned',
      'blocked',
      // §10 的派单方工具表有 cancel_task、§7 的介入原语有"取消任务"，
      // 但 §8.3 的状态图漏画了这条边。04 号票补齐，见 state-machine.ts 的说明。
      'cancelled',
      'completed',
      'in_progress',
      'paused',
      'revision',
      'submitted',
      'unassigned',
    ]);
  });

  it('unassigned 只能被指派或取消，且尚未进入 Worker 工期', () => {
    assert.equal(assertTransition('unassigned', 'assign_task'), 'assigned');
    assert.equal(assertTransition('unassigned', 'cancel_task'), 'cancelled');
    assert.deepEqual(allowedTriggers('unassigned'), ['assign_task', 'cancel_task']);
    assert.equal(isSettledStatus('unassigned'), true);
    assert.equal(isTaskSettled('unassigned'), false);
    assert.equal(isTerminalStatus('unassigned'), false);
  });

  it('暂停只切执行阶段；恢复重新待接单，retry 只重开 blocked', () => {
    assert.equal(assertTransition('assigned', 'pause_task'), 'paused');
    assert.equal(assertTransition('in_progress', 'pause_task'), 'paused');
    assert.equal(assertTransition('paused', 'resume_task'), 'assigned');
    assert.equal(assertTransition('blocked', 'retry_task'), 'assigned');

    for (const from of ['submitted', 'revision', 'blocked', 'completed', 'cancelled'] as const) {
      assert.throws(() => assertTransition(from, 'pause_task'), CoagentError);
    }
    for (const from of [
      'assigned',
      'in_progress',
      'submitted',
      'revision',
      'completed',
      'cancelled',
    ] as const) {
      assert.throws(() => assertTransition(from, 'resume_task'), CoagentError);
    }
    for (const from of [
      'assigned',
      'in_progress',
      'submitted',
      'revision',
      'paused',
      'completed',
      'cancelled',
    ] as const) {
      assert.throws(() => assertTransition(from, 'retry_task'), CoagentError);
    }

    assert.equal(isSettledStatus('paused'), true, 'do --wait 遇到人为暂停应当收口');
    assert.equal(isTaskSettled('paused'), false, '暂停任务仍占项目工期');
    assert.equal(isTerminalStatus('paused'), false);
  });

  it('改派保留 paused，但其余可改派执行态都回到 assigned', () => {
    assert.equal(assertTransition('assigned', 'reassign_task'), 'assigned');
    assert.equal(assertTransition('in_progress', 'reassign_task'), 'assigned');
    assert.equal(assertTransition('blocked', 'reassign_task'), 'assigned');
    assert.equal(assertTransition('paused', 'reassign_task'), 'paused');

    for (const from of ['submitted', 'revision', 'completed', 'cancelled'] as const) {
      assert.throws(() => assertTransition(from, 'reassign_task'), CoagentError);
    }
  });

  it('执行者异常 → 任务转阻塞，且只有还在它手上时才允许（SPEC §6 的收口）', () => {
    // §6 的监督那一段明写"仍失败**任务标 blocked**"，但 §8.3 的图只画了
    // `submitted --> blocked` 这一条入边。少了这条边，§6 那句话没有任何实现路径：
    // 执行者已经被标异常的任务会永远停在 assigned / in_progress，
    // 而任何视图上它都跟"正在干"一模一样。
    assert.equal(assertTransition('assigned', 'block_task'), 'blocked');
    assert.equal(assertTransition('in_progress', 'block_task'), 'blocked');
    // 活已经交上来了就不该走这条边：那时卡的是验收，不是执行者
    for (const from of ['submitted', 'revision', 'completed', 'cancelled', 'blocked'] as const) {
      assert.throws(() => assertTransition(from, 'block_task'), CoagentError);
    }
    // 出边必须留干净：人补齐东西之后能把它推回去，否则"转阻塞"只是换个方式埋掉它
    assert.equal(assertTransition('blocked', 'redispatch'), 'assigned');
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

  it('撤单：任何未终结的状态都能取消，终态不能', () => {
    for (const from of [
      'assigned',
      'in_progress',
      'submitted',
      'revision',
      'blocked',
      'paused',
    ] as const) {
      assert.equal(assertTransition(from, 'cancel_task'), 'cancelled');
    }
    assert.throws(() => assertTransition('completed', 'cancel_task'), CoagentError);
    assert.throws(() => assertTransition('cancelled', 'cancel_task'), CoagentError);
    assert.equal(isTerminalStatus('cancelled'), true);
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
