/**
 * 事件模型（SPEC §7）。
 *
 * 这是整个平台的中枢数据结构：所有消息、状态变更、内核观测都是一条 KernelEvent，
 * 只存一份，各视图按关联字段过滤投影。后续票新增语义时应当**加事件类型**，
 * 而不是加表——除非确实需要可查询的当前态（如任务状态机）。
 *
 * ## 命名约定（全项目统一，别再纠结）
 *
 * - **数据库列名用下划线**：`team_id` / `project_id` / `task_id` / `conversation_id`
 *   （Postgres 惯例，events 表就是这么建的）。SPEC §7 正文写的正是这一层。
 * - **JSON / TS 侧一律小驼峰**：`teamId` / `projectId` / …，REST 请求与响应、
 *   WS 推送载荷、GUI 与 CLI 消费的类型全都是它。
 * - 两者的转换只发生在 event-log.ts 的 INSERT 与 toEvent() 各一次，别处不要再转。
 *
 * API 层对未知字段一律报错而非忽略（见 api/schemas.ts 顶部注释），
 * 所以把 SPEC 里的下划线写法照搬进 JSON 会立刻收到一条指明正确写法的 400，
 * 不会静默丢字段。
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
  /**
   * 类型前缀过滤，如 `notification.`。
   *
   * 存在的理由是 Inbox：SPEC §4 说它是对 `notification.*` 这一族事件的投影，
   * 而这一族会随各票不断新增（agent 失败、任务待验收、预算告警…）。
   * 若只有精确 types，Inbox 就得维护一张"当前有哪些通知类型"的清单，
   * 而漏登记一个类型的后果是那类事件**永远不出现在收件箱里**且毫无报错。
   */
  typePrefix?: string;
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

/**
 * `agent:<id>` → id；不是 Agent actor 就返回 null。
 *
 * 用途是判定"这个任务的派单方是不是一个能被投递验收请求的 Agent"（SPEC §5 验收链）。
 * 解析规则只写这一处：散在各处 `startsWith('agent:')` 的话，某天 actor 格式一变
 * 就会有一半地方静默地把 Manager 认成人，而症状是验收请求发不出去也不报错。
 * **CLI 侧也一律用它**，别在渲染代码里再写一次前缀判断。
 */
export const agentIdOfActor = (actor: string | null | undefined): string | null => {
  if (typeof actor !== 'string') return null;
  const prefix = 'agent:';
  if (!actor.startsWith(prefix)) return null;
  const id = actor.slice(prefix.length).trim();
  return id === '' ? null : id;
};

/**
 * 这个 actor 是不是"人"。
 *
 * 用途是决定关单权（SPEC §5：标了需人工验收的任务只有人能放行）。
 * 判定按排除法：不是 Agent、也不是内核，就是人。这样将来 actor 里出现
 * `human:<设备>` 之类的变体也仍然被算作人，而**内核绝不会被误认成人**——
 * 后者才是危险方向：内核自动关掉一个本该等人放行的任务，人根本不会知道。
 */
export const isHumanActor = (actor: string | null | undefined): boolean =>
  typeof actor === 'string' && actor !== ACTOR_KERNEL && agentIdOfActor(actor) === null;
