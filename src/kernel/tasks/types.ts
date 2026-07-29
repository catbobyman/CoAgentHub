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
  /** SPEC §5：关单前必须人放行 */
  requiresHumanAcceptance: boolean;
  /** result.md 的结构化状态投影；未提交时为 null */
  resultStatus: ResultStatus | null;
  resultSummary: string | null;
  revisionCount: number;
  /** 最近一次迁移的附注（验收意见 / 打回理由 / 阻塞原因） */
  lastNote: string | null;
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
  teamId: string | null;
  projectId: string | null;
}

export interface DispatchMessage {
  text: string;
  actor?: string;
  /** 关联字段：让派单/回炉消息出现在 `coagent watch task:<id>` 里（SPEC §7） */
  taskId?: string | null;
  conversationId?: string | null;
}

/**
 * 内核把消息送到 Agent 的出口。
 *
 * 生产实现就是 {@link import('../agents/supervisor.js').AgentSupervisor}——
 * 它负责"休眠中就先唤醒再投递"（SPEC §7），任务域不必知道这件事。
 */
export interface AgentDispatcher {
  get(idOrName: string): Promise<TaskAgentRef>;
  list(filter: { role?: string }): Promise<TaskAgentRef[]>;
  send(idOrName: string, message: DispatchMessage): Promise<TaskAgentRef | unknown>;
}
