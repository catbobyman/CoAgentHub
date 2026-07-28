/**
 * 事件模型（SPEC §7）。
 *
 * 这是整个平台的中枢数据结构：所有消息、状态变更、内核观测都是一条 KernelEvent，
 * 只存一份，各视图按关联字段过滤投影。后续票新增语义时应当**加事件类型**，
 * 而不是加表——除非确实需要可查询的当前态（如任务状态机）。
 */
export interface KernelEvent {
  /** 单调递增游标，用于订阅补收与 per-Agent 消费游标 */
  seq: number;
  /** evt_ 前缀的对象 id */
  id: string;
  /** ISO 8601 时间戳 */
  ts: string;
  /** 命名空间化类型：<域>.<对象>.<动作> */
  type: string;
  /** 产生者：kernel / human / agent:<agent_id> */
  actor: string;

  teamId: string | null;
  projectId: string | null;
  taskId: string | null;
  conversationId: string | null;
  agentId: string | null;

  payload: Record<string, unknown>;
  idempotencyKey: string | null;
}

/** 追加事件的入参。所有关联字段可选。 */
export interface AppendEventInput {
  type: string;
  actor?: string;
  teamId?: string | null;
  projectId?: string | null;
  taskId?: string | null;
  conversationId?: string | null;
  agentId?: string | null;
  payload?: Record<string, unknown>;
  /** 客户端幂等键（SPEC §10）：同键重复追加返回原事件 */
  idempotencyKey?: string | null;
  /** 指定 id，用于重放/测试；默认自动生成 */
  id?: string;
  /** 指定时间戳；默认由数据库取 now() */
  ts?: Date | string;
}

/** 事件过滤器 —— 视图投影的唯一入口。 */
export interface EventQuery {
  /** 排他游标：只返回 seq 大于它的事件 */
  since?: number;
  /** 排他上界 */
  until?: number;
  types?: string[];
  teamId?: string;
  projectId?: string;
  taskId?: string;
  conversationId?: string;
  agentId?: string;
  limit?: number;
  order?: 'asc' | 'desc';
}

export const EVENT_QUERY_DEFAULT_LIMIT = 200;
export const EVENT_QUERY_MAX_LIMIT = 1000;

/**
 * 内核自身产生的事件类型。
 *
 * 业务事件类型（task.* / agent.* / observer.*）由对应票登记，不必集中在此，
 * 但请遵守 <域>.<对象>.<动作> 三段命名，GUI 的时间流按域分组渲染。
 */
export const KERNEL_EVENT_TYPES = {
  daemonStarting: 'kernel.daemon.starting',
  daemonStarted: 'kernel.daemon.started',
  daemonStopping: 'kernel.daemon.stopping',
  postgresReady: 'kernel.postgres.ready',
  migrationsApplied: 'kernel.migrations.applied',
} as const;

/** actor 常量。 */
export const ACTOR_KERNEL = 'kernel';
export const ACTOR_HUMAN = 'human';
export const actorForAgent = (agentId: string): string => `agent:${agentId}`;
