/**
 * 任务状态的展示三件套（16 号票收口去重）：字符串归一 / 中文标签键 / 徽章色调。
 *
 * 此前 TaskMetaBar 与 TaskInspector 各抄一份逐字同形的映射，状态机加态时
 * 必然漏改其一。现在唯一真相分两层：
 * - 状态全集 import 内核 `src/kernel/tasks/state-machine.ts` 的 TASK_STATUSES
 *   （不抄字符串数组；该链只依赖 shared/errors，浏览器可安全打包，同 task-controls）；
 * - 标签文案放基础分片 gui/src/i18n/zh-CN.ts 的 `task.status.<状态>` 键——
 *   房间与检查器共用的文案就该在基础分片，不归任何一片所有。
 *
 * tone 返回语义色调名（不返回颜色值也不返回 CSS 类名）：颜色经语义令牌，
 * tone → class 的绑定留在各组件自己的 css module 视图层。
 *
 * 编译期保险：taskStatusMessageKey 的返回类型是 MessageKey——状态机加态而
 * 目录没加 `task.status.<新态>` 键时，这里直接编译不过；STATUS_TONE 是
 * Record<TaskStatus, …>，同样加态即红。运行期判决表见
 * test/unit/gui-task-status.test.ts。
 */
import { TASK_STATUSES, type TaskStatus } from '../../../src/kernel/tasks/state-machine.js';
import type { MessageKey } from '../i18n/index.js';

/** 徽章的语义色调全集（neutral = 无附加色调，只有基础徽章样式）。 */
export const TASK_STATUS_TONES = ['neutral', 'accent', 'warn', 'ok', 'danger'] as const;

export type TaskStatusTone = (typeof TASK_STATUS_TONES)[number];

const STATUS_TONE: Record<TaskStatus, TaskStatusTone> = {
  unassigned: 'neutral',
  assigned: 'accent',
  in_progress: 'accent',
  submitted: 'warn',
  completed: 'ok',
  revision: 'warn',
  blocked: 'danger',
  paused: 'warn',
  cancelled: 'neutral',
};

/** 线上任意字符串 → 状态归一；认不出返回 null（调用侧原样直显，不猜标签）。 */
export function asTaskStatus(value: string): TaskStatus | null {
  return (TASK_STATUSES as readonly string[]).includes(value) ? (value as TaskStatus) : null;
}

/** 状态 → i18n 标签键（`task.status.<状态>`，登记在基础分片 zh-CN.ts）。 */
export function taskStatusMessageKey(status: TaskStatus): MessageKey {
  return `task.status.${status}`;
}

/** 状态 → 徽章语义色调。 */
export function taskStatusTone(status: TaskStatus): TaskStatusTone {
  return STATUS_TONE[status];
}
