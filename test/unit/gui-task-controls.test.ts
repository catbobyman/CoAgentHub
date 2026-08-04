import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  TASK_STATUSES,
  allowedTriggers,
  isTerminalStatus,
  transitionLabel,
  type TaskStatus,
} from '../../src/kernel/tasks/state-machine.js';
import {
  TASK_CONTROL_BUTTONS,
  BUTTON_TRIGGERS,
  taskControlButtons,
  taskControlLabel,
  type TaskControlMatrix,
} from '../../gui/src/store/task-controls.js';
import { t } from '../../gui/src/i18n/index.js';

/**
 * 任务控制按钮矩阵（16 号票风险清单第三条）。
 *
 * 守的是哪条路：按钮启用错了即"设了没生效"红线——按钮亮着按下去 400，
 * 或该亮的不亮把人锁在外面。唯一真相是 state-machine.ts 的 allowedTriggers，
 * GUI 侧不许出现第二份迁移表；这里的期望表按红线 §三.4 判决表风格
 * 先枚举完 9 态 × 6 按钮再一次 deepEqual，逐组 assert 会少报一半分叉。
 */
describe('GUI 任务控制按钮矩阵（9 态 × 6 按钮判决表）', () => {
  it('判决表：期望值从 16-api-surface.md §3 手推，与 allowedTriggers 派生结果一次对质', () => {
    // 手推依据（design/16-api-surface.md §3 + 28 号票裁决 7 的 assign）：
    //   assign_task:   unassigned                       → assigned
    //   pause_task:    assigned, in_progress            → paused
    //   resume_task:   paused                           → assigned
    //   retry_task:    blocked                          → assigned
    //   reassign_task: assigned, in_progress, blocked, paused（paused 特例仍回 paused）
    //   cancel_task:   除 completed/cancelled 外全部     → cancelled
    const EXPECTED: Record<TaskStatus, TaskControlMatrix> = {
      unassigned: { assign: true, pause: false, resume: false, retry: false, reassign: false, cancel: true },
      assigned: { assign: false, pause: true, resume: false, retry: false, reassign: true, cancel: true },
      in_progress: { assign: false, pause: true, resume: false, retry: false, reassign: true, cancel: true },
      submitted: { assign: false, pause: false, resume: false, retry: false, reassign: false, cancel: true },
      completed: { assign: false, pause: false, resume: false, retry: false, reassign: false, cancel: false },
      revision: { assign: false, pause: false, resume: false, retry: false, reassign: false, cancel: true },
      blocked: { assign: false, pause: false, resume: false, retry: true, reassign: true, cancel: true },
      paused: { assign: false, pause: false, resume: true, retry: false, reassign: true, cancel: true },
      cancelled: { assign: false, pause: false, resume: false, retry: false, reassign: false, cancel: false },
    };

    const actual = Object.fromEntries(
      TASK_STATUSES.map((status) => [status, taskControlButtons(status)]),
    );
    assert.deepEqual(actual, EXPECTED);
  });

  it('按钮 ↔ 触发器映射一一对应且触发器互不重复——两个按钮共用一个触发器必然有一个是摆设', () => {
    assert.deepEqual(
      [...TASK_CONTROL_BUTTONS],
      ['assign', 'pause', 'resume', 'retry', 'reassign', 'cancel'],
    );
    const triggers = TASK_CONTROL_BUTTONS.map((button) => BUTTON_TRIGGERS[button]);
    assert.deepEqual(triggers, [
      'assign_task',
      'pause_task',
      'resume_task',
      'retry_task',
      'reassign_task',
      'cancel_task',
    ]);
    assert.equal(new Set(triggers).size, triggers.length);
  });

  it('与唯一真相自洽：每格启用值恰等于 allowedTriggers 是否含对应触发器（状态机改表，这里自动跟）', () => {
    for (const status of TASK_STATUSES) {
      const matrix = taskControlButtons(status);
      const allowed = new Set(allowedTriggers(status));
      for (const button of TASK_CONTROL_BUTTONS) {
        assert.equal(
          matrix[button],
          allowed.has(BUTTON_TRIGGERS[button]),
          `${status} 态的 ${button} 按钮与 allowedTriggers 分叉`,
        );
      }
    }
  });

  it('终态六键全灭；非终态至少 cancel 可用（撤单从任何非终态发起都合法）', () => {
    for (const status of TASK_STATUSES) {
      const matrix = taskControlButtons(status);
      const anyEnabled = TASK_CONTROL_BUTTONS.some((button) => matrix[button]);
      if (isTerminalStatus(status)) {
        assert.equal(anyEnabled, false, `终态 ${status} 不许亮任何控制按钮`);
      } else {
        assert.equal(matrix.cancel, true, `非终态 ${status} 的撤单必须可用`);
      }
    }
  });

  it('按钮文案取自 transitionLabel；唯一例外 assign 消费 28 号票钉死的 i18n 键', () => {
    for (const button of TASK_CONTROL_BUTTONS) {
      if (button === 'assign') continue;
      assert.equal(taskControlLabel(button), transitionLabel(BUTTON_TRIGGERS[button]));
    }
    assert.equal(taskControlLabel('pause'), '人暂停任务');
    assert.equal(taskControlLabel('cancel'), '撤单');
    // assign 的展示文案是钉死键 room.metabar.assign 的值（「派单」），
    // 刻意不同于内核 transitionLabel 的「指派执行者」
    assert.equal(taskControlLabel('assign'), t('room.metabar.assign'));
    assert.equal(taskControlLabel('assign'), '派单');
  });
});
