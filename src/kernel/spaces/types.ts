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
  /** 只列这个成员所在的空间 */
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
  get(idOrName: string): Promise<{ id: string; name: string }>;
}
