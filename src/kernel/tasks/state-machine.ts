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
 * ## 迁移入口只有两类（04 号票请沿用）
 *
 *   1. `kernel/tasks/service.ts` 的领域服务方法；
 *   2. 经由 1 的 MCP 工具与 REST 路由。
 *
 * **不存在"直接写 status 列"的路径**——TaskStore 只暴露带 expectedStatus 的
 * 条件更新，绕过状态机就写不进去。
 */

export const TASK_STATUSES = [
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
  'ack_task',
  'submit_task',
  'accept_result',
  'request_revision',
  'report_blocked',
  'redispatch',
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
  ack_task: { from: ['assigned'], to: 'in_progress', label: 'Worker 接单' },
  submit_task: { from: ['in_progress'], to: 'submitted', label: 'Worker 提交结果' },
  accept_result: { from: ['submitted'], to: 'completed', label: '验收通过' },
  request_revision: { from: ['submitted'], to: 'revision', label: '打回重做' },
  report_blocked: { from: ['submitted'], to: 'blocked', label: '结果为 BLOCKED，转阻塞' },
  redispatch: { from: ['revision', 'blocked'], to: 'assigned', label: '重新派单' },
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
  if (rule.from.includes(from)) return rule.to;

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
  return status === 'submitted' || status === 'completed' || status === 'blocked';
}

/** 把任意字符串收敛成状态，认不出就抛——DB 里出现未知状态属于数据损坏，不该静默。 */
export function toTaskStatus(value: string): TaskStatus {
  if ((TASK_STATUSES as readonly string[]).includes(value)) return value as TaskStatus;
  throw new CoagentError('internal', `数据库里出现未知的任务状态 "${value}"`, {
    details: { value },
  });
}
