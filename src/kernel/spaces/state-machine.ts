import { CoagentError } from '../../shared/errors.js';
import { ACTOR_HUMAN, ACTOR_KERNEL, agentIdOfActor } from '../events/types.js';

/**
 * 协作空间状态机与分权规则（24 号票；SPEC §4 对象模型、§5 协调模型）。
 *
 * ## 它解决的病
 *
 * 本票之前，"谁能看见谁、谁能跟谁通信"有**三套互不一致的推导规则**：
 * `conversations.participants` 显式列表、`tasks` 靠 `delegated_by`/`assignee_agent_id`
 * 两列推导、`projects` 靠 `agent.project_id` 反查。三套并存的必然结果是可达性
 * 判定写成三段特判，而成员关系一旦没有单一权威，规则就会在不同地方长出不同答案，
 * 且不报错——只是某天某条消息没送到。协作空间把这三者收敛成**一张成员表**。
 *
 * ## 空间没有自己的消息流，这是有意的
 *
 * 每个空间锚定一个既有的一等对象（{@link subjectTypeOfKind}）：会话、项目、任务。
 * 事件表的关联字段（`conversation_id` / `project_id` / `task_id`）因此不必新增
 * `space_id` 一列，"消息只存一份、各视图按字段过滤投影"（SPEC §7）也照旧成立。
 * 空间贡献的是**成员关系**，不是第二条消息通道。
 *
 * ## 合法性判断只有这一张纯函数表
 *
 * 与任务/项目状态机同一份纪律：迁移入口只有两类——`spaces/service.ts` 的领域服务
 * 方法，以及经它的 MCP 工具与 REST 路由。SpaceStore 只暴露带 expected 的条件更新。
 */

/**
 * 空间类型。
 *
 * `task_thread` 是任务线程——票上的硬要求「任务线程也必须是一个空间」，
 * 否则查询路径又变成两条（一条查成员表、一条查任务的两列），而那正是要治的病。
 */
export const SPACE_KINDS = ['conversation', 'project', 'task_thread'] as const;
export type SpaceKind = (typeof SPACE_KINDS)[number];

/**
 * 空间是谁开的。**这是审计字段**：票上「成员变动事件要能区分是谁加进来的」的第一半
 * （第二半是 `collaboration_space_members.added_by`）。人加的与 Agent 加的在事后
 * 排查时意义完全不同。
 *
 * - `kernel`：作为另一个对象诞生的副作用被自动开出来（任务线程、项目空间、
 *   `coagent do` 建的人机频道）；
 * - `human`：人显式建的（`coagent space create`）；
 * - `agent`：有职权的 Agent 显式建的（MCP `create_space`）。
 */
export const SPACE_ORIGINS = ['kernel', 'human', 'agent'] as const;
export type SpaceOrigin = (typeof SPACE_ORIGINS)[number];

/**
 * 状态只有两档，**没有"删除"**。
 *
 * 事件日志是永久的，那么"当时谁看得见"也应当可追溯（票上第 10 条验收标准）。
 * 冻结后不可投递、历史可读；删掉的话，三个月后回看一条消息就再也说不清
 * 它当时投给了谁。
 */
export const SPACE_STATUSES = ['active', 'frozen'] as const;
export type SpaceStatus = (typeof SPACE_STATUSES)[number];

export const SPACE_TRIGGERS = ['freeze', 'unfreeze'] as const;
export type SpaceTrigger = (typeof SPACE_TRIGGERS)[number];

/**
 * 成员单位（用户定案原文：「随时添加、移除 Agent 或 Team」）。
 *
 * `team` 档由 05 号票接活：团队标识就是 `~/.coagenthub/teams/` 下的目录名
 * （SPEC §9.1：团队是可携带的文件资产，没有生成 id）。把整个团队拉进一个空间之后，
 * **它的成员 Agent 就以团队身份在这个空间里**——可达性判定会把 `agent:<id>` 与
 * `team:<所属团队>` 两种身份都算上（见 spaces/service.ts 的 identitiesOf）。
 * 不这样做的话，"把整个团队拉进来"就成了一个加得进去、却对投递毫无作用的动作。
 */
export const SPACE_MEMBER_TYPES = ['human', 'agent', 'team'] as const;
export type SpaceMemberType = (typeof SPACE_MEMBER_TYPES)[number];

export interface SpaceMemberRef {
  type: SpaceMemberType;
  id: string;
}

/** 空间锚定的一等对象类型。与 {@link SPACE_KINDS} 一一对应。 */
export const SPACE_SUBJECT_TYPES = ['conversation', 'project', 'task'] as const;
export type SpaceSubjectType = (typeof SPACE_SUBJECT_TYPES)[number];

const SUBJECT_OF_KIND: Record<SpaceKind, SpaceSubjectType> = {
  conversation: 'conversation',
  project: 'project',
  task_thread: 'task',
};

/** 这一档空间挂在哪种对象上。 */
export function subjectTypeOfKind(kind: SpaceKind): SpaceSubjectType {
  return SUBJECT_OF_KIND[kind];
}

interface SpaceTransitionRule {
  from: readonly SpaceStatus[];
  to: SpaceStatus;
  label: string;
}

const TRANSITIONS: Record<SpaceTrigger, SpaceTransitionRule> = {
  freeze: { from: ['active'], to: 'frozen', label: '冻结空间' },
  unfreeze: { from: ['frozen'], to: 'active', label: '解冻空间' },
};

export function spaceTransitionLabel(trigger: SpaceTrigger): string {
  return TRANSITIONS[trigger].label;
}

/**
 * 校验迁移并返回目标状态；非法则抛 `invalid_transition`（SPEC §10 点名的错误码）。
 *
 * 与任务/项目状态机同款：错误信息里说清当前是什么、能做什么。读它的多半是个 Agent，
 * 只说"不允许"会让它把额度烧在猜谜上。
 */
export function assertSpaceTransition(from: SpaceStatus, trigger: SpaceTrigger): SpaceStatus {
  const rule = TRANSITIONS[trigger];
  if (rule.from.includes(from)) return rule.to;
  throw new CoagentError(
    'invalid_transition',
    trigger === 'freeze'
      ? '这个协作空间已经被冻结了，不能再冻结一次。'
      : '这个协作空间没有被冻结，不需要解冻。',
    { details: { from, trigger, allowedFrom: [...rule.from] } },
  );
}

/**
 * 这个状态下还能不能往空间里投递。
 *
 * 21 号票的投递路径读它：冻结后投递即时失效，且**必须报错而不是静默不投**——
 * 静默不投的症状与"对面还没回"无法区分（本项目红线）。
 */
export function isSpaceDeliverable(status: SpaceStatus): boolean {
  return status === 'active';
}

/**
 * 成员表能被谁改。
 *
 * | 返回 | 含义 |
 * |---|---|
 * | `derived` | 成员由内核推导，**任何手工修改都报错**。改了也会被下一次同步覆盖，而"设了没生效且不报错"是本项目红线 |
 * | `human_only` | 只有人能改。人机频道与人建的空间属于人的组织结构，Agent 往里塞人等于自行扩大人的可见范围 |
 * | `human_and_agent_members` | 人能改（人是最终权威）；作为成员的 Agent 也能在自己的可达范围内改 |
 *
 * 做成一个纯函数而不是一列布尔字段：存成列的话，某一行的 `kind` 与它的
 * 可编辑性可以互相矛盾，而那种数据没人看得出来。06 号票若需要"推导出来的
 * 项目子空间"，加的是一档 `kind`，不是第二列。
 */
export type MemberEditPolicy = 'derived' | 'human_only' | 'human_and_agent_members';

export function memberEditPolicy(space: { kind: SpaceKind; origin: SpaceOrigin }): MemberEditPolicy {
  if (space.kind === 'task_thread') return 'derived';
  if (space.kind === 'conversation' && space.origin !== 'agent') return 'human_only';
  return 'human_and_agent_members';
}

/**
 * 状态由谁驱动。
 *
 * - `kernel`：跟着 subject 走。任务收尾 → 冻结；项目不再接活（paused / completed /
 *   archived）→ 冻结，恢复 → 解冻。手工冻结这类空间要被拒并指向正确入口，
 *   否则就出现"空间说冻结了、项目还在跑"的两个权威。
 * - `manual`：会话空间没有自动驱动源（v1 没有任何路径关闭 conversation），
 *   所以由人（或建它的 Agent）自己冻结。
 */
export type SpaceStatusPolicy = 'kernel' | 'manual';

export function spaceStatusPolicy(kind: SpaceKind): SpaceStatusPolicy {
  return kind === 'conversation' ? 'manual' : 'kernel';
}

const TEAM_ACTOR_PREFIX = 'team:';

/**
 * 成员 → actor 字符串。
 *
 * actor 是事件日志与 `conversations.participants` 用的形态，两边必须能对上——
 * 成员表是权威，participants 是它的派生投影（票上第 5 条：单向同步）。
 */
export function memberToActor(member: SpaceMemberRef): string {
  switch (member.type) {
    case 'human':
      return ACTOR_HUMAN;
    case 'agent':
      return `agent:${member.id}`;
    case 'team':
      return `${TEAM_ACTOR_PREFIX}${member.id}`;
  }
}

/** 与 {@link memberToActor} 同形，命名上强调"这是给 CLI / REST 用的引用文本"。 */
export function formatMemberRef(member: SpaceMemberRef): string {
  return memberToActor(member);
}

/**
 * actor 字符串 → 成员。
 *
 * `human` 的各种变体（将来可能出现的 `human:<设备>`）一律收敛成规范值
 * `{human, human}`：SPEC §1.2 定界是**单用户**，把它们当成不同成员会让同一个人
 * 在同一个空间里出现两次，而两次里只有一次会被投递。
 *
 * **内核不是成员**：它是同步动作的执行者（`added_by = kernel`），不是参与者。
 * 把 `kernel` 当成员会让"空间里有谁"这个问题多出一个永远在线、永远不读消息的答案。
 */
export function actorToMember(actor: string): SpaceMemberRef {
  const trimmed = actor.trim();
  if (trimmed === ACTOR_KERNEL) {
    throw new CoagentError(
      'invalid_request',
      '内核不能作为协作空间的成员：它是成员同步的执行者，不是参与者。',
      { details: { actor } },
    );
  }
  const agentId = agentIdOfActor(trimmed);
  if (agentId !== null) return { type: 'agent', id: agentId };
  if (trimmed.startsWith(TEAM_ACTOR_PREFIX)) {
    const id = trimmed.slice(TEAM_ACTOR_PREFIX.length).trim();
    if (id === '') {
      throw new CoagentError('invalid_request', `团队引用缺少 id："${actor}"`, { details: { actor } });
    }
    return { type: 'team', id };
  }
  return { type: 'human', id: ACTOR_HUMAN };
}

/**
 * 解析 CLI / REST 传来的成员引用。
 *
 * 与 {@link actorToMember} 的差别只有一条：**未知前缀必须报错**，不能当成 human。
 * 人在命令行上把 `agent:agt_1` 写成 `worker:agt_1` 时，静默当成"人"会让一次
 * 加成员操作看着成功、实际把人自己又加了一遍。
 */
export function parseMemberRef(raw: string): SpaceMemberRef {
  const trimmed = raw.trim();
  if (trimmed === '') {
    throw new CoagentError('invalid_request', '成员引用不能为空。');
  }
  if (trimmed === ACTOR_HUMAN || trimmed.startsWith(`${ACTOR_HUMAN}:`)) {
    return { type: 'human', id: ACTOR_HUMAN };
  }
  const sep = trimmed.indexOf(':');
  if (sep <= 0 || sep === trimmed.length - 1) {
    throw new CoagentError(
      'invalid_request',
      `成员引用格式应为 human / agent:<id 或名称> / team:<id 或名称>，实得 "${raw}"。`,
      { details: { ref: raw } },
    );
  }
  const type = trimmed.slice(0, sep);
  const id = trimmed.slice(sep + 1).trim();
  if (!(SPACE_MEMBER_TYPES as readonly string[]).includes(type) || id === '') {
    throw new CoagentError(
      'invalid_request',
      `未知的成员单位 "${type}"，可用：${SPACE_MEMBER_TYPES.join(' / ')}（human 不带 id）。`,
      { details: { ref: raw, type } },
    );
  }
  return { type: type as SpaceMemberType, id };
}

/** 把库里的值收敛成类型；认不出即数据损坏，不静默。 */
export function toSpaceKind(value: string): SpaceKind {
  if ((SPACE_KINDS as readonly string[]).includes(value)) return value as SpaceKind;
  throw new CoagentError('internal', `数据库里出现未知的协作空间类型 "${value}"`, {
    details: { value },
  });
}

export function toSpaceOrigin(value: string): SpaceOrigin {
  if ((SPACE_ORIGINS as readonly string[]).includes(value)) return value as SpaceOrigin;
  throw new CoagentError('internal', `数据库里出现未知的协作空间来源 "${value}"`, {
    details: { value },
  });
}

export function toSpaceStatus(value: string): SpaceStatus {
  if ((SPACE_STATUSES as readonly string[]).includes(value)) return value as SpaceStatus;
  throw new CoagentError('internal', `数据库里出现未知的协作空间状态 "${value}"`, {
    details: { value },
  });
}

export function toSpaceMemberType(value: string): SpaceMemberType {
  if ((SPACE_MEMBER_TYPES as readonly string[]).includes(value)) return value as SpaceMemberType;
  throw new CoagentError('internal', `数据库里出现未知的成员单位 "${value}"`, {
    details: { value },
  });
}

export function toSpaceSubjectType(value: string): SpaceSubjectType {
  if ((SPACE_SUBJECT_TYPES as readonly string[]).includes(value)) return value as SpaceSubjectType;
  throw new CoagentError('internal', `数据库里出现未知的空间锚定对象类型 "${value}"`, {
    details: { value },
  });
}
