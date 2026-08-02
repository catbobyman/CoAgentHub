import type { VendorId } from '../adapters/types.js';
import type { TaskStatus } from './state-machine.js';
import type { ResultStatus } from './result-document.js';

/**
 * 任务领域类型（SPEC §8）。
 *
 * 命名纪律与 01/02 号票一致：**这里全是小驼峰**，下划线只出现在 SQL 与 store.ts
 * 的行类型里，转换只在 store.ts 做一次。
 */

export interface TaskRecord {
  id: string;
  title: string;
  status: TaskStatus;
  /** 任务目录绝对路径（SPEC §8.2） */
  dir: string;
  /** 派单方：human / agent:<id> */
  delegatedBy: string;
  assigneeAgentId: string | null;
  teamId: string | null;
  projectId: string | null;
  /**
   * plan.md 里对应的节点 id（09 号票；SPEC §8.5 第 3 件感知事）。
   *
   * null 有三种含义且都合法：项目没挂 DAG、这单不属于任何项目、Leader 派单时
   * 没填。**strict 项目下派单必须填**——不填就无从判断依赖是否就绪，
   * 而"判不了就放行"等于闸门失灵且无症状（见 observers/plan.ts 的说明）。
   */
  planNodeId: string | null;
  /** SPEC §5：关单前必须人放行 */
  requiresHumanAcceptance: boolean;
  /** result.md 的结构化状态投影；未提交时为 null */
  resultStatus: ResultStatus | null;
  resultSummary: string | null;
  revisionCount: number;
  /** 最近一次迁移的附注（验收意见 / 打回理由 / 阻塞原因） */
  lastNote: string | null;
  /**
   * 因果链 TTL 的当前计数（21 号票）：连续多少条 Agent 间投递消息未被人发起的
   * 消息或任务状态推进重置。见 loop-guard.ts 的 {@link LoopGuardSettings.maxChainDepth}。
   */
  chainDepth: number;
  /**
   * 无进展预算的当前计数（21 号票）：连续多少条投递消息没有任何状态推进。
   * 只被状态推进重置，比 chainDepth 的重置条件更窄。
   */
  noProgressCount: number;
  createdAt: string;
  updatedAt: string;
}

export interface ListTasksFilter {
  status?: TaskStatus;
  /** 多状态过滤：内核周期监控要一次捞出"还在 Worker 手上"的那几种。 */
  statuses?: readonly TaskStatus[];
  assigneeAgentId?: string;
  /** 派单方（human / agent:<id>）。派单方工具面靠它列"我派出去的活"。 */
  delegatedBy?: string;
  teamId?: string;
  projectId?: string;
  limit?: number;
  /**
   * 排序。默认 `desc`（新的在前，给人看的列表）。
   *
   * 内核周期监控要用 `asc`：它找的是**卡住的**任务，而卡住的多半是老的。
   * 用 desc 配上 limit 截断，最该被发现的那些恰好永远排在窗口之外。
   */
  order?: 'asc' | 'desc';
  /**
   * keyset 游标：只返回 id 严格大于（asc）或小于（desc）它的行。
   *
   * 存在的理由是"分页遍历必须能走完"。id 是 base36 时间戳前缀且唯一，
   * 所以按 id 做 keyset 既稳定又不会漏行——用 OFFSET 的话，遍历过程中
   * 新派的任务会把后面的行往后挤，导致跳过。
   */
  afterId?: string;
}

/**
 * 派单目标的最小画像。
 *
 * 刻意只声明任务域**真正用到**的字段，而不是直接依赖 AgentRecord：
 * 任务服务不该因为 Agent 表加了一列就要跟着改，测试也不必伪造一个完整 Agent。
 * AgentSupervisor 在结构上天然满足 {@link AgentDispatcher}，无需适配层。
 */
export interface TaskAgentRef {
  id: string;
  name: string;
  role?: string;
  state?: string;
  /** CLI 侧的会话存档 id；用于把"这条人机频道用的是哪个会话"记进 conversation */
  sessionId?: string | null;
  /**
   * 执行者所属厂商（11 号票）。**必填**：派单冻结闸门按厂商判（额度是账号级事实，
   * 见 quota/pool.ts 顶部）——做成可选的话，一个缺 vendor 的画像就能绕过冻结闸，
   * 而症状是"冻住了还照派"，不报错。
   */
  vendor: VendorId;
  teamId: string | null;
  projectId: string | null;
}

export interface DispatchMessage {
  text: string;
  actor?: string;
  /** 关联字段：让派单/回炉消息出现在 `coagent watch task:<id>` 里（SPEC §7） */
  taskId?: string | null;
  conversationId?: string | null;
  /**
   * 立即打断当前回合（15 号票；SPEC §6：人可打断，**Agent 间永不互相打断**）。
   *
   * 加在这里不等于任何调用方都能用：真正的执法点只有一个，
   * `AgentSupervisor.send` 里的 `mayInterrupt(actor)`，它只放行人与内核。
   * 任务域把这个字段透传下去而不是自己判一遍——判两遍的下场是某天两处的
   * "谁算人"不一致，而不一致的那一边会静静地放行。
   */
  interrupt?: boolean;
}

/**
 * 内核把消息送到 Agent 的出口。
 *
 * 生产实现就是 {@link import('../agents/supervisor.js').AgentSupervisor}——
 * 它负责"休眠中就先唤醒再投递"（SPEC §7），任务域不必知道这件事。
 */
export interface AgentDispatcher {
  get(idOrName: string): Promise<TaskAgentRef>;
  /**
   * 按角色或团队筛 Agent。
   *
   * `teamId` 是 05 号票加的：协作空间里的 `team:<name>` 成员要在投递那一刻
   * 展开成具体收件人（见 CollaborationSpaceService.agentMembersOf）。
   */
  list(filter: { role?: string; teamId?: string }): Promise<TaskAgentRef[]>;
  send(idOrName: string, message: DispatchMessage): Promise<TaskAgentRef | unknown>;
}

// ---------------------------------------------------------------------------
// 派单的目标仓库（07 号票；设计 07 §七）
// ---------------------------------------------------------------------------

/**
 * 一次派单声明的一个目标仓库。**多仓库 = 数组**（跨仓库任务一任务多 worktree），
 * 刻意不落 tasks 表列——一对多关系装不进一列，真相源是 task_worktrees 台账。
 */
export interface DelegateRepoRef {
  /** Workspace 注册表（~/.coagenthub/repos.yaml）里的仓库名 */
  name: string;
  /**
   * 任务分支起点（裁决点 7）：显式指定的分支/标签/commit。
   * 不指定则取该仓库默认分支（origin/HEAD 解析不出来退回当前 HEAD），
   * 实际用的 base 会写进事件与派单消息——不许静默。
   */
  base?: string;
}

/**
 * 任务域解析"仓库名 → 绝对路径"的端口。生产实现是
 * {@link import('../repos/service.js').RepoRegistryService}——注册表是文件资产，
 * 每次调用现读，这里没有缓存这一层。查不到必须抛 not_found（错误里带已注册名单），
 * 不许静默跳过——派单人说了一个内核不认识的仓库名，多半就是敲错了。
 */
export interface WorkspaceRepoResolver {
  show(name: string): { name: string; path: string };
}

// ---------------------------------------------------------------------------
// 消息投递语义（21 号票）
// ---------------------------------------------------------------------------

/**
 * 三档投递语义，与业务分类解耦（设计推演 §3.3）：
 *
 * - `inform`（默认）：不投递，只落事件日志，人在 GUI/CLI 看得见。
 * - `request`：投递并唤醒，收件人**显式指定**（`to`）且必须可达。
 * - `escalate`：投递并唤醒，收件人**由内核沿派单边解析**；解析不到转人。
 *
 * 完成/验收/取消继续走专用状态工具（submit_task / accept_result / cancel_task），
 * 不占这里的档位。
 */
export const MESSAGE_KINDS = ['inform', 'request', 'escalate'] as const;
export type MessageKind = (typeof MESSAGE_KINDS)[number];

/**
 * `request` 的子类型：纯标签与路由输入，不承担任何投递语义。
 *
 * **`approval` 与 `submit_task` 是两回事**（推演 §4.4 的真实风险）：`approval`
 * 是"请对面为某个决定拍板"，不是"请验收我的成果"——完成/验收永远走专用状态工具。
 */
export const REQUEST_TYPES = ['question', 'decision', 'approval', 'action'] as const;
export type RequestType = (typeof REQUEST_TYPES)[number];

/** `escalate` 的子类型：纯标签与路由输入。 */
export const ESCALATE_REASONS = ['blocked', 'risk', 'conflict', 'timeout', 'loop'] as const;
export type EscalateReason = (typeof ESCALATE_REASONS)[number];

/**
 * 投不到原定收件人的四种理由，穷举（推演 §4.6）。**必须都让调用方看得见**，
 * 绝不静默丢弃：
 *
 * - `chain_ttl` / `no_progress_budget`：撞上防循环三段式的熔断，转人。
 * - `escalated_to_human`：`escalate` 沿派单边解析不到 Agent（派单方是人，
 *   或发起者本身已经是派单方），这是它本来的设计出路，不是失败。
 * - `recipient_undeliverable`：收件人可达（共处未冻结空间），但这一刻投不进去
 *   ——停用、异常、进程起不来。这一档**报错给调用方**，不自动转人：
 *   谁来处理下一步是发起者的判断（换个人 request，或自己 escalate/request_human）。
 */
export const UNDELIVERED_REASONS = [
  'chain_ttl',
  'no_progress_budget',
  'escalated_to_human',
  'recipient_undeliverable',
] as const;
export type UndeliveredReason = (typeof UNDELIVERED_REASONS)[number];

/** `postTaskMessage` 的投递结果：inform 从不尝试；request/escalate 要么投成、要么给出四种理由之一。 */
export type MessageDeliveryOutcome =
  | { attempted: false }
  | {
      attempted: true;
      delivered: true;
      toAgentId: string;
      toAgentName: string;
      /** 经由哪个协作空间判定可达（escalate 沿派单边解析时恒为任务线程本身的空间）。 */
      viaSpaceId: string;
      chainDepth: number;
      noProgressCount: number;
    }
  | {
      attempted: true;
      delivered: false;
      reason: UndeliveredReason;
      detail: string;
      chainDepth?: number;
      noProgressCount?: number;
    };
