import {
  allowedTriggers,
  transitionLabel,
  type TaskStatus,
  type TaskTrigger,
} from '../../../src/kernel/tasks/state-machine.js';
import { t } from '../i18n/index.js';

/**
 * 任务控制按钮矩阵：把 `allowedTriggers(status)` 映射成六按钮的启用布尔。
 *
 * **唯一真相是 `src/kernel/tasks/state-machine.ts` 的导出**（16-api-surface.md §3
 * 明令"别在 GUI 里抄迁移表"）：这里没有任何一行自己的迁移知识，状态机加边/删边，
 * 按钮自动跟着变。该文件只依赖 shared/errors，浏览器可安全打包（§5 安全名单）。
 *
 * 按钮亮 ≠ 一定成功（服务端仍会再执法一次并回 invalid_transition，
 * details 带 allowedTriggers 可直接做禁用 tooltip）；但按钮的亮灭必须与
 * 状态机一致，否则就是"设了没生效"红线：亮着按下去 400，或该亮的不亮
 * 把人锁在介入原语之外。
 */

/** 六个人侧控制按钮，顺序即元信息条上的展示顺序（28 号票裁决 7 补 assign）。 */
export const TASK_CONTROL_BUTTONS = [
  'assign',
  'pause',
  'resume',
  'retry',
  'reassign',
  'cancel',
] as const;

export type TaskControlButton = (typeof TASK_CONTROL_BUTTONS)[number];

/** 按钮 → 状态机触发器，一一对应。 */
export const BUTTON_TRIGGERS: Readonly<Record<TaskControlButton, TaskTrigger>> = {
  assign: 'assign_task',
  pause: 'pause_task',
  resume: 'resume_task',
  retry: 'retry_task',
  reassign: 'reassign_task',
  cancel: 'cancel_task',
};

/** 某一状态下各按钮的启用布尔。 */
export type TaskControlMatrix = Record<TaskControlButton, boolean>;

/** 当前状态下每个按钮是否可用——唯一判据是 allowedTriggers 的输出。 */
export function taskControlButtons(status: TaskStatus): TaskControlMatrix {
  const allowed = new Set<TaskTrigger>(allowedTriggers(status));
  return {
    assign: allowed.has(BUTTON_TRIGGERS.assign),
    pause: allowed.has(BUTTON_TRIGGERS.pause),
    resume: allowed.has(BUTTON_TRIGGERS.resume),
    retry: allowed.has(BUTTON_TRIGGERS.retry),
    reassign: allowed.has(BUTTON_TRIGGERS.reassign),
    cancel: allowed.has(BUTTON_TRIGGERS.cancel),
  };
}

/**
 * 按钮中文文案：取自状态机的 transitionLabel，GUI 侧不另抄一份。
 *
 * 唯一例外是 assign：28 号票钉死 GUI 文案键 `room.metabar.assign`（「派单」），
 * 与内核 transitionLabel 的「指派执行者」刻意不同——这里消费钉死的键，
 * 保持返回值仍是"可直接展示的文案"（tooltip 机制不变）。
 */
export function taskControlLabel(button: TaskControlButton): string {
  if (button === 'assign') return t('room.metabar.assign');
  return transitionLabel(BUTTON_TRIGGERS[button]);
}
