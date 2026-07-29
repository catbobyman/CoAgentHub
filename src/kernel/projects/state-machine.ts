import { CoagentError } from '../../shared/errors.js';

/**
 * 项目状态机（SPEC §4：`draft → active → paused → completed → archived`，**入库**）。
 *
 * ## 与任务状态机同一份纪律
 *
 * 合法性判断只有这一张纯函数表，所有迁移入口在改 DB 之前必须先过它。
 * 迁移入口只有两类（沿用 03/04 号票的约定）：
 *
 *   1. `kernel/projects/service.ts` 的领域服务方法；
 *   2. 经由 1 的 MCP 工具（`create_project` / `close_project`）与 REST 路由。
 *
 * **不存在"直接写 status 列"的路径**——ProjectStore 只暴露带 expectedStatus 的
 * 条件更新（{@link ProjectStore.transition}），绕过状态机就写不进去。
 *
 * ## Project 与 Leader / DAG 解耦（SPEC §4）
 *
 * 这张表里没有任何一条边依赖"有没有 Leader"或"有没有 plan.md"：
 * 无 DAG 的项目合法，换掉甚至删掉 Leader 项目照样在跑。Leader 是项目的一个
 * **可空属性**，不是它的构成要件——这正是 §4 点名要避免的耦合。
 */

export const PROJECT_STATUSES = [
  /** 已登记、还没开工。可直接创建出来占个位，也可以被人改主意后归档掉 */
  'draft',
  /** 在跑 */
  'active',
  /** 人为暂停（SPEC §7 的人类介入原语） */
  'paused',
  /** 目标达成，收工 */
  'completed',
  /** 归档（终态）。GUI 左树的「已归档」区就是它（SPEC §12.1） */
  'archived',
] as const;

export type ProjectStatus = (typeof PROJECT_STATUSES)[number];

/**
 * 迁移触发器。
 *
 * `activate` 与 `resume` 刻意分成两个触发器而不是合成一个：
 * 事件日志里"启动了一个新项目"与"把暂停的项目恢复了"是两件事，
 * 合并之后 GUI 时间流与项目活动页就只能显示一句含糊的"变成 active 了"。
 * 对外的动词仍然只有一个（CLI 的 `project resume`、REST 的 `/resume`），
 * 由领域服务按当前状态挑触发器，见 {@link ProjectService.activate}。
 */
export const PROJECT_TRIGGERS = ['activate', 'pause', 'resume', 'complete', 'archive'] as const;

export type ProjectTrigger = (typeof PROJECT_TRIGGERS)[number];

interface TransitionRule {
  from: readonly ProjectStatus[];
  to: ProjectStatus;
  /** 中文说明，进事件日志与错误信息 */
  label: string;
}

const TRANSITIONS: Record<ProjectTrigger, TransitionRule> = {
  activate: { from: ['draft'], to: 'active', label: '启动项目' },
  pause: { from: ['active'], to: 'paused', label: '暂停项目' },
  resume: { from: ['paused'], to: 'active', label: '恢复项目' },
  // 完成只能从"干过活"的状态发起：一个从没启动过的 draft 说自己 completed 是撒谎，
  // 而项目完成会进人机频道汇报、会成为统计口径，谎报的代价比多按一次 activate 大。
  complete: { from: ['active', 'paused'], to: 'completed', label: '项目完成' },
  /**
   * 归档从任何未归档状态发起都合法。
   *
   * 与 04 号票给 `cancel_task` 的理由同款：归档是**收纳**动作，不是成功判定。
   * 只允许 `completed → archived` 的话，一个建错的 draft 项目就再也没有出口——
   * 平台没有删除项目的操作（删了会让它的任务、事件、会话关联全变成孤儿），
   * 于是它会永远挂在 GUI 左树上，而那正是人最不能忍受的一类脏数据。
   */
  archive: { from: ['draft', 'active', 'paused', 'completed'], to: 'archived', label: '归档项目' },
};

/** 终态：不再有任何合法出边。 */
export function isTerminalProjectStatus(status: ProjectStatus): boolean {
  return allowedProjectTriggers(status).length === 0;
}

/** 当前状态下允许的触发器。用于把错误信息写成"你现在能做什么"。 */
export function allowedProjectTriggers(status: ProjectStatus): ProjectTrigger[] {
  return PROJECT_TRIGGERS.filter((trigger) => TRANSITIONS[trigger].from.includes(status));
}

export function projectTransitionLabel(trigger: ProjectTrigger): string {
  return TRANSITIONS[trigger].label;
}

/**
 * 这个状态下还能不能往项目里派新活。
 *
 * `draft` 也算可派：项目刚建出来、还没显式启动时挂上第一个任务是最自然的动作，
 * 逼人先按一次"启动"只会让 `--project` 变成一个动不动就报错的参数。
 * 反过来 `paused` / `completed` / `archived` 一律拒绝——往一个已暂停的项目里
 * 继续派单，等于人按下的暂停键根本没生效（SPEC §7 的人类介入原语）。
 */
export function isProjectOpenForWork(status: ProjectStatus): boolean {
  return status === 'draft' || status === 'active';
}

/**
 * 校验迁移并返回目标状态；非法则抛 `invalid_transition`（SPEC §10 点名的错误码）。
 *
 * 错误信息里带上"当前状态下能做什么"，理由与任务状态机相同：读它的多半是个 Agent，
 * 只说"不允许"会让它反复瞎试，把额度烧在猜谜上。
 */
export function assertProjectTransition(
  from: ProjectStatus,
  trigger: ProjectTrigger,
): ProjectStatus {
  const rule = TRANSITIONS[trigger];
  if (rule.from.includes(from)) return rule.to;

  const allowed = allowedProjectTriggers(from);
  const hint =
    allowed.length > 0
      ? `当前状态下可用的操作是：${allowed.join(' / ')}。`
      : '该项目已归档，进入终态，不能再迁移。';
  throw new CoagentError(
    'invalid_transition',
    `项目当前状态是 ${from}，不能执行 ${trigger}（该操作只允许从 ${rule.from.join(' / ')} 发起）。${hint}`,
    { details: { from, trigger, allowedFrom: [...rule.from], allowedTriggers: allowed } },
  );
}

/** 把任意字符串收敛成状态，认不出就抛——DB 里出现未知状态属于数据损坏，不该静默。 */
export function toProjectStatus(value: string): ProjectStatus {
  if ((PROJECT_STATUSES as readonly string[]).includes(value)) return value as ProjectStatus;
  throw new CoagentError('internal', `数据库里出现未知的项目状态 "${value}"`, {
    details: { value },
  });
}
