import {
  formatMemberRef,
  isSpaceDeliverable,
  type SpaceKind,
  type SpaceMemberRef,
  type SpaceOrigin,
  type SpaceStatus,
} from './state-machine.js';

/**
 * 可达性判定（24 号票暴露给 21 号票的接口）。
 *
 * ## 一条规则，不是三段特判
 *
 * **发件人与收件人是否共处同一个未冻结的协作空间。** 本票之前这件事要分三段判：
 * 任务的两个端点、同一个活动项目、会话的参与者列表。三段特判的代价不是难写，
 * 而是三段会慢慢给出不同答案且不报错（详见 state-machine.ts 顶部）。
 *
 * ## 为什么是纯函数
 *
 * 21 号票的投递路径要在**每条消息**上问一次可达性，而它自己还要叠 TTL、
 * 无进展预算、熔断升级三段判断。把 I/O 混进判定里之后，那三段的测试就得连着
 * 一个数据库一起造。所以这里只做判断：**共处空间由调用方查出来传进来**
 * （`CollaborationSpaceService.reachabilityBetween` 是它的 I/O 包装）。
 *
 * ## 为什么是判别联合而不是布尔加错误字符串
 *
 * 21 号票要按"为什么不可达"分别处理：压根没共处要给"经派单方或请人拉你们进同一个
 * 空间"的指引，共处但冻结要说"那条线程已经收尾了"。布尔 + 字符串的形状会让它去
 * 匹配错误文案，而文案是随时会润色的（见 shared/errors.ts：message 不承诺稳定）。
 */

/** 判定需要的空间事实。**含冻结的**——否则分不出"没共处"与"共处但冻结"。 */
export interface ReachabilitySpaceFact {
  id: string;
  title: string;
  kind: SpaceKind;
  origin: SpaceOrigin;
  status: SpaceStatus;
}

export interface ReachabilityInput {
  from: SpaceMemberRef;
  to: SpaceMemberRef;
  /**
   * 双方**共处**的全部空间，含已冻结的。
   *
   * 顺序有意义：`via` 取其中第一个未冻结的，所以调用方应按自己希望的优先级排
   * （服务层按空间 id 升序，即创建时间序——最早把两人放在一起的那个空间优先）。
   */
  sharedSpaces: readonly ReachabilitySpaceFact[];
}

export type Reachability =
  | {
      reachable: true;
      /** 经由哪个空间可达。21 号票把它写进投递事件，人才看得出"凭什么送到" */
      via: ReachabilitySpaceFact;
      /** 还共处哪些未冻结空间。多于一个时 GUI 要能全列出来 */
      alsoIn: readonly ReachabilitySpaceFact[];
    }
  | {
      reachable: false;
      reason: 'same_member';
      message: string;
    }
  | {
      reachable: false;
      reason: 'no_shared_space';
      message: string;
    }
  | {
      reachable: false;
      reason: 'all_shared_spaces_frozen';
      /** 共处过、但都已冻结的空间。错误信息要能指着它说"那条线程已经收尾了" */
      frozen: readonly ReachabilitySpaceFact[];
      message: string;
    };

/** 不可达的三种理由，穷举。21 号票据此分支，不要匹配文案。 */
export type UnreachableReason = Extract<Reachability, { reachable: false }>['reason'];

const sameMember = (a: SpaceMemberRef, b: SpaceMemberRef): boolean =>
  a.type === b.type && a.id === b.id;

/**
 * 判定可达性。**纯函数**：同一份输入永远给同一个答案，不读库、不看时钟。
 */
export function decideReachability(input: ReachabilityInput): Reachability {
  const from = formatMemberRef(input.from);
  const to = formatMemberRef(input.to);

  if (sameMember(input.from, input.to)) {
    return {
      reachable: false,
      reason: 'same_member',
      message: `收件人就是发件人自己（${from}）。要给别人发消息请换一个收件人。`,
    };
  }

  const live = input.sharedSpaces.filter((s) => isSpaceDeliverable(s.status));
  if (live.length > 0) {
    const [via, ...alsoIn] = live;
    return { reachable: true, via: via!, alsoIn };
  }

  const frozen = input.sharedSpaces;
  if (frozen.length > 0) {
    return {
      reachable: false,
      reason: 'all_shared_spaces_frozen',
      frozen,
      message:
        `${from} 与 ${to} 共处过 ${frozen.length} 个协作空间，但它们已全部冻结` +
        `（${frozen.map((s) => `${s.title}[${s.id}]`).join('、')}）——` +
        '冻结意味着那条线程已经收尾，历史可读但不再投递。' +
        '要继续沟通请让人把你们拉进一个新的协作空间，或经派单方转达。',
    };
  }

  return {
    reachable: false,
    reason: 'no_shared_space',
    message:
      `${from} 与 ${to} 不在同一个协作空间里，消息投不过去。` +
      '两条出路：经派单方转达（它同时在两边的任务线程里），' +
      '或请人把你们拉进同一个协作空间（`coagent space add <空间> ' +
      `${to}\`）。`,
  };
}
