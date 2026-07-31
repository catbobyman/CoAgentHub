import { CoagentError } from '../../shared/errors.js';

/**
 * 任务状态机（SPEC §8.3）。
 *
 * ## 为什么是一张纯函数表，而不是散落在各处的 if
 *
 * SPEC §8.1 要根除的正是 AgentTeams 的 meta.json 漂移：状态由 Agent 自己写文件维护，
 * 于是每个写入点都有一套自己的"什么时候能改成什么"，最后谁也说不清真状态是什么。
 * 这里的对策是把**唯一一份合法性判断**做成纯函数，所有迁移入口（MCP 工具、
 * 人工验收、内核内部重派）在改 DB 之前必须先过它。加新入口不改这张表，
 * 只是多一个调用者；加新状态则必须动这张表，评审时一眼可见。
 *
 * ## 迁移入口只有两类（后续票请沿用）
 *
 *   1. `kernel/tasks/service.ts` 的领域服务方法；
 *   2. 经由 1 的 MCP 工具（Worker 面与派单方面）与 REST 路由。
 *
 * **不存在"直接写 status 列"的路径**——TaskStore 只暴露带 expectedStatus 的
 * 条件更新，绕过状态机就写不进去。
 */

export const TASK_STATUSES = [
  /** 已建立任务现场，但尚未选择执行者 */
  'unassigned',
  /** 已派单，等 Worker 接单 */
  'assigned',
  /** Worker 已 ack，正在干 */
  'in_progress',
  /** 已提交结果，等验收 */
  'submitted',
  /** 已验收通过（终态） */
  'completed',
  /** 被打回，等重派 */
  'revision',
  /** 卡住了，等人解除 */
  'blocked',
  /**
   * 人暂停了仍在执行阶段的任务。
   *
   * 不保存 paused_from：v1 只允许 assigned / in_progress 进入暂停，恢复后一律回
   * assigned 重新 ack。submitted 属于验收链，暂停它会要求同时挂起并重建 Inbox，
   * 所以明确不在这条边上。
   */
  'paused',
  /**
   * 被派单方或人撤单（终态）。
   *
   * **这是 04 号票对 SPEC 的一处补齐，不是自由发挥。** §10 的派单方工具表里写着
   * `cancel_task`、§7 的人类介入原语里写着"暂停/恢复/取消任务"，但 §8.3 的状态图
   * 没画这条边、也没有对应状态。三处必须一致，否则 `cancel_task` 只能是一个
   * 改不动状态的空工具——那正是本项目反复要根除的形态（工具报成功、状态没动）。
   *
   * 选择"新增终态"而不是"删除任务行"：任务目录、事件流、收件箱条目都已经存在，
   * 删行会让它们变成指向空气的孤儿；而撤单本身是需要被审计的一次决定。
   */
  'cancelled',
] as const;

export type TaskStatus = (typeof TASK_STATUSES)[number];

/**
 * 迁移触发器。名字刻意与 SPEC §10 的工具名一致——
 * 读事件日志时能直接看出"这一步是谁按哪个工具按出来的"。
 *
 * `report_blocked` 与 `redispatch` 没有对应的对外工具：
 * 前者是内核读到 result.md 的 BLOCKED 之后自己走的一步（SPEC §8.3 的
 * `submitted --> blocked`），后者是"回炉/解除后重派"（`revision|blocked --> assigned`）。
 */
export const TASK_TRIGGERS = [
  'assign_task',
  'ack_task',
  'submit_task',
  'accept_result',
  'request_revision',
  'report_blocked',
  'redispatch',
  'pause_task',
  'resume_task',
  'retry_task',
  'reassign_task',
  'cancel_task',
  'block_task',
] as const;

export type TaskTrigger = (typeof TASK_TRIGGERS)[number];

interface TransitionRule {
  from: readonly TaskStatus[];
  to: TaskStatus;
  /** 中文说明，进事件日志与错误信息 */
  label: string;
}

/** SPEC §8.3 的状态图，一比一。 */
const TRANSITIONS: Record<TaskTrigger, TransitionRule> = {
  assign_task: { from: ['unassigned'], to: 'assigned', label: '指派执行者' },
  ack_task: { from: ['assigned'], to: 'in_progress', label: 'Worker 接单' },
  submit_task: { from: ['in_progress'], to: 'submitted', label: 'Worker 提交结果' },
  accept_result: { from: ['submitted'], to: 'completed', label: '验收通过' },
  request_revision: { from: ['submitted'], to: 'revision', label: '打回重做' },
  report_blocked: { from: ['submitted'], to: 'blocked', label: '结果为 BLOCKED，转阻塞' },
  redispatch: { from: ['revision', 'blocked'], to: 'assigned', label: '重新派单' },
  pause_task: {
    from: ['assigned', 'in_progress'],
    to: 'paused',
    label: '人暂停任务',
  },
  resume_task: {
    from: ['paused'],
    to: 'assigned',
    label: '人恢复任务，重新待接单',
  },
  retry_task: {
    from: ['blocked'],
    to: 'assigned',
    label: '人重试阻塞任务',
  },
  reassign_task: {
    from: ['assigned', 'in_progress', 'blocked', 'paused'],
    // paused 上改派不隐式恢复；TaskService 会把目标状态收敛回 paused。
    // 这张静态表只能表达一个目标，因此 paused 特例由 assertTransition 返回。
    to: 'assigned',
    label: '人改派任务',
  },
  // 撤单从任何非终态发起都合法（SPEC §10 `cancel_task`）：不该逼派单方先把一个
  // 已经不要了的任务推进到某个"可以取消"的状态才准取消。
  cancel_task: {
    from: ['unassigned', 'assigned', 'in_progress', 'submitted', 'revision', 'blocked', 'paused'],
    to: 'cancelled',
    label: '撤单',
  },
  /**
   * 执行者不在了 —— 内核把在办的任务转阻塞（10 号票补齐）。
   *
   * **这是 SPEC 内部两节不一致的收口，不是自由发挥。** §6 的监督那一段明写
   * "进程意外退出 → 有限次 resume 重试 → 仍失败**任务标 blocked** + 通知你"，
   * 但 §8.3 的状态图只画了 `submitted --> blocked` 这一条入边。少了这条边的话，
   * §6 那句话就没有任何实现路径：一个执行者已经被标异常的任务会永远停在
   * assigned / in_progress，而任何视图上它都跟"正在干"一模一样——
   * 那正是本项目反复要根除的形态。
   *
   * 出边复用既有的 `redispatch`（blocked --> assigned）：人把 Agent 修好之后
   * `coagent inbox reject task:<id>` 就能把它推回去，不需要新的恢复路径。
   */
  block_task: {
    from: ['assigned', 'in_progress'],
    to: 'blocked',
    label: '执行者异常，任务转阻塞',
  },
};

/** 终态：不再有任何合法出边。 */
export function isTerminalStatus(status: TaskStatus): boolean {
  return allowedTriggers(status).length === 0;
}

/** 当前状态下允许的触发器。用于把错误信息写成"你现在能做什么"。 */
export function allowedTriggers(status: TaskStatus): TaskTrigger[] {
  return TASK_TRIGGERS.filter((trigger) => TRANSITIONS[trigger].from.includes(status));
}

export function transitionLabel(trigger: TaskTrigger): string {
  return TRANSITIONS[trigger].label;
}

/**
 * 校验迁移并返回目标状态；非法则抛 `invalid_transition`（SPEC §10 点名的错误码）。
 *
 * 错误信息里带上"当前状态下能做什么"是有意的：调用方多半是个 Agent，
 * 它读到的就是这句话。只说"不允许"会让它反复瞎试，把额度烧在猜谜上。
 */
export function assertTransition(from: TaskStatus, trigger: TaskTrigger): TaskStatus {
  const rule = TRANSITIONS[trigger];
  if (rule.from.includes(from)) {
    if (trigger === 'reassign_task' && from === 'paused') return 'paused';
    return rule.to;
  }

  const allowed = allowedTriggers(from);
  const hint =
    allowed.length > 0
      ? `当前状态下可用的操作是：${allowed.join(' / ')}。`
      : '该任务已进入终态，不能再迁移。';
  throw new CoagentError(
    'invalid_transition',
    `任务当前状态是 ${from}，不能执行 ${trigger}（该操作只允许从 ${rule.from.join(' / ')} 发起）。${hint}`,
    { details: { from, trigger, allowedFrom: [...rule.from], allowedTriggers: allowed } },
  );
}

/**
 * 任务是不是已经"不在 Worker 手上了"。
 *
 * `coagent do --wait` 与将来的脚本化等待都用它判定该不该继续等。
 * 定义放在状态机这里而不是 CLI：它是状态语义的一部分，抄到客户端去的话，
 * 状态机加了新状态时客户端会静静地一直等下去。
 */
export function isSettledStatus(status: string): boolean {
  return (
    status === 'unassigned' ||
    status === 'submitted' ||
    status === 'completed' ||
    status === 'blocked' ||
    status === 'paused' ||
    status === 'cancelled'
  );
}

/**
 * 任务是不是**已经收尾**了：验收通过或撤单，两者都不再占任何人的工期。
 *
 * 与上面的 {@link isSettledStatus} 刻意分开，虽然名字很像：那条问的是
 * "`do --wait` 该不该停下来"，`submitted` 算数（活干完了，在等验收）；
 * 这条问的是"这个任务还占不占项目的工期"，一个等着验收的任务显然还占着。
 * 08 号票的 `close_project` 用的是这一条。同一个词在两个语境里是两个意思，
 * 共用一个函数迟早有一处被改错，所以宁可写两个并在这里说清区别。
 */
export function isTaskSettled(status: string): boolean {
  return status === 'completed' || status === 'cancelled';
}

/** 把任意字符串收敛成状态，认不出就抛——DB 里出现未知状态属于数据损坏，不该静默。 */
export function toTaskStatus(value: string): TaskStatus {
  if ((TASK_STATUSES as readonly string[]).includes(value)) return value as TaskStatus;
  throw new CoagentError('internal', `数据库里出现未知的任务状态 "${value}"`, {
    details: { value },
  });
}
