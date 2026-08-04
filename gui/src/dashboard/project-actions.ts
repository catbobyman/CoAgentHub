import {
  allowedProjectTriggers,
  type ProjectStatus,
  type ProjectTrigger,
} from '../../../src/kernel/projects/state-machine.js';
import type { MessageKey } from '../i18n/index.js';

/**
 * 项目生命周期动作条的判定层（28 号票二档；照 store/task-controls.ts 的同型做法）。
 *
 * **唯一真相是 `src/kernel/projects/state-machine.ts` 的导出**：这里没有任何一行
 * 自己的迁移知识，状态机加边/删边，按钮自动跟着变。该文件只依赖 shared/errors，
 * 浏览器可安全打包（16-api-surface.md §5 同一份安全名单纪律）。
 *
 * 按钮亮 ≠ 一定成功（服务端仍会再执法一次并回 invalid_transition）；但按钮的
 * 亮灭必须与状态机一致——亮着按下去 400，或该亮的不亮把人锁在介入原语之外，
 * 都是"设了没生效"红线。
 */

/** 五个动作按钮，顺序即动作条上的展示顺序。 */
export const PROJECT_ACTION_BUTTONS = [
  'activate',
  'resume',
  'pause',
  'complete',
  'archive',
] as const;

export type ProjectActionButton = (typeof PROJECT_ACTION_BUTTONS)[number];

/**
 * 按钮 → 状态机触发器，一一对应（恰好同名，但显式写出映射：状态机改触发器名
 * 时这里编译期就断，而不是靠字符串巧合活着）。
 */
export const PROJECT_ACTION_TRIGGERS: Readonly<Record<ProjectActionButton, ProjectTrigger>> = {
  activate: 'activate',
  resume: 'resume',
  pause: 'pause',
  complete: 'complete',
  archive: 'archive',
};

/** 按钮文案键（键由主脑钉死在 zh-CN-dashboard.ts「28 号票二档」段，只消费不新增）。 */
export const PROJECT_ACTION_LABEL_KEY: Readonly<Record<ProjectActionButton, MessageKey>> = {
  activate: 'dashboard.project.action.activate',
  resume: 'dashboard.project.action.resume',
  pause: 'dashboard.project.action.pause',
  complete: 'dashboard.project.action.complete',
  archive: 'dashboard.project.action.archive',
};

/** 某一状态下各按钮的启用布尔。 */
export type ProjectActionMatrix = Record<ProjectActionButton, boolean>;

/** 全按钮禁用：详情未加载/状态认不出时的兜底（宁可禁用，不许误亮）。 */
export const ALL_PROJECT_ACTIONS_DISABLED: ProjectActionMatrix = {
  activate: false,
  resume: false,
  pause: false,
  complete: false,
  archive: false,
};

/** 当前状态下每个按钮是否可用——唯一判据是 allowedProjectTriggers 的输出。 */
export function projectActionMatrix(status: ProjectStatus): ProjectActionMatrix {
  const allowed = new Set<ProjectTrigger>(allowedProjectTriggers(status));
  return {
    activate: allowed.has(PROJECT_ACTION_TRIGGERS.activate),
    resume: allowed.has(PROJECT_ACTION_TRIGGERS.resume),
    pause: allowed.has(PROJECT_ACTION_TRIGGERS.pause),
    complete: allowed.has(PROJECT_ACTION_TRIGGERS.complete),
    archive: allowed.has(PROJECT_ACTION_TRIGGERS.archive),
  };
}

/**
 * 按钮 → REST 端点路径。
 *
 * `activate` 与 `resume` **共用** `POST /api/projects/:ref/resume`——
 * project-routes.ts 注释明写一个动词双语义（SPEC §13 的命令面只列了 resume，
 * 领域服务按当前状态挑触发器）；GUI 侧文案分开（启动/恢复），端点是同一个。
 */
export function projectActionPath(button: ProjectActionButton, projectRef: string): string {
  const base = `/api/projects/${encodeURIComponent(projectRef)}`;
  switch (button) {
    case 'activate':
    case 'resume':
      return `${base}/resume`;
    case 'pause':
      return `${base}/pause`;
    case 'complete':
      return `${base}/complete`;
    case 'archive':
      return `${base}/archive`;
  }
}

/** note 的长度上限（projectTransitionSchema：`z.string().max(20_000)`）。 */
export const PROJECT_NOTE_MAX = 20_000;

/**
 * 终态动作的可选说明（主脑裁决 2026-08-04：票面「终态确认+理由」成立——
 * `projectTransitionSchema.note`（schemas.ts:565）就是理由的落点，会进事件
 * 与项目活动流）。trim 后为空不带键：strictObject 纪律照旧，"没说"不发空串。
 *
 * 只有完成/归档两个确认步动作收 note；pause/resume/activate 直发按钮不收——
 * 它们没有确认步，塞输入框会把轻动作变重（同一裁决）。
 */
export function projectNotePayload(note: string): { note?: string } {
  const trimmed = note.trim();
  return trimmed === '' ? {} : { note: trimmed };
}

/**
 * 收工请求体（completeProjectSchema：`force` 可选布尔 + 继承的可选 `note`）。
 *
 * 不勾 force 时发 `{}` 而不是 `{force: false}`——schema 里 force 是 optional，
 * "没说"与"显式说不"在事件留痕上是两回事，GUI 不替人把默认值写成显式值。
 */
export function completeProjectPayload(force: boolean, note = ''): { force?: boolean; note?: string } {
  return { ...(force ? { force: true } : {}), ...projectNotePayload(note) };
}
