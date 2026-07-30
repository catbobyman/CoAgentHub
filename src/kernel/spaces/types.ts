import type {
  SpaceKind,
  SpaceMemberRef,
  SpaceMemberType,
  SpaceOrigin,
  SpaceStatus,
  SpaceSubjectType,
} from './state-machine.js';

/**
 * 协作空间域的对外类型（24 号票）。
 *
 * 字段名一律小驼峰（线上 JSON 与 TS 侧的统一写法），下划线只出现在 PG 列名与
 * store.ts 的行类型里，转换只在 store.ts 做一次——与 event-log.ts / tasks/store.ts
 * 同款纪律。
 */

export interface SpaceRecord {
  id: string;
  /** 给人看的名字，**不唯一** */
  title: string;
  kind: SpaceKind;
  /** 谁开的这个空间：kernel / human / agent（审计 + 分权） */
  origin: SpaceOrigin;
  status: SpaceStatus;
  /** human / agent:<id> */
  createdBy: string;
  /** 锚定的一等对象：空间的消息流就是它的线程 */
  subjectType: SpaceSubjectType;
  subjectId: string;
  createdAt: string;
  updatedAt: string;
}

export interface SpaceMemberRecord extends SpaceMemberRef {
  /** 谁把它加进来的：human / agent:<id> / kernel */
  addedBy: string;
  addedAt: string;
}

export interface ListSpacesFilter {
  kind?: SpaceKind;
  status?: SpaceStatus;
  /**
   * 只列这个成员所在的空间。
   *
   * 服务层会先把它**展开成身份集合**（一个 Agent 同时以 `agent:<id>` 和
   * 它所属团队的 `team:<name>` 两种身份出现在成员表里），再交给 store。
   * 见 {@link StoreListSpacesFilter.members}。
   */
  member?: SpaceMemberRef;
  /**
   * keyset 游标：只返回 id 严格小于（desc）或大于（asc）它的行。
   *
   * 与 tasks 同款理由：分页遍历必须能走完。用 OFFSET 的话，遍历过程中新建的空间
   * 会把后面的行往后挤，导致跳过（本项目栽过四次，见提交 b432014）。
   */
  afterId?: string;
  order?: 'asc' | 'desc';
  limit?: number;
}

/** 成员枚举的 keyset 游标：主键是 (space_id, member_type, member_id)，所以游标是后两段。 */
export interface MemberCursor {
  type: SpaceMemberType;
  id: string;
}

export interface ListMembersPage {
  members: SpaceMemberRecord[];
  /** 还有下一页时给出游标；null = 走完了 */
  nextCursor: MemberCursor | null;
}

/**
 * 空间服务需要用到的 Agent 查询（只读）。
 *
 * 与 {@link import('../projects/types.js').ProjectAgentLookup} 同款理由做成窄接口：
 * "空间域能对 Agent 做什么"一眼可见——它只能**查一个 Agent 是否存在**，
 * 不能建、不能改、更不能碰它的状态。
 */
export interface SpaceAgentLookup {
  /**
   * 一个 Agent 的规范 id、名字与团队归属。
   *
   * `teamId` 是 05 号票加的，且**不是可选的**：成员表里 `team:<name>` 这一档
   * 生效之后，"这个 Agent 在哪些空间里"的答案必须把它所属团队的成员身份算进去。
   * 拿不到 teamId 就只能少算一半，而少算的症状是"人明明把整个团队拉进来了、
   * 队员却收不到消息"——与"对面还没回"长得一模一样。
   */
  get(idOrName: string): Promise<{ id: string; name: string; teamId: string | null }>;
  /**
   * 某个团队此刻有哪些 Agent（05 号票）。
   *
   * 空间域需要它是因为 `team:<name>` 成员必须能**展开**成具体的收件人：
   * 一个空间里写着"编码小队在这儿"，投递时要回答的却是"这条消息发给谁"。
   * 展开必须在**投递那一刻**做，而不是加成员时把当时的名单固化下来——
   * 后加进团队的 Agent 否则会安静地收不到这个空间的任何消息。
   */
  list(filter: { teamId?: string }): Promise<Array<{ id: string; name: string }>>;
}
