import path from 'node:path';
import { z } from 'zod';
import { CoagentError } from '../../shared/errors.js';
import { zhErrorMap } from '../../shared/zod-i18n.js';
import { AGENT_STATES } from '../agents/types.js';
import { EVENT_QUERY_MAX_LIMIT } from '../events/types.js';
import { PROJECT_STATUSES } from '../projects/state-machine.js';
import {
  SPACE_KINDS,
  SPACE_MEMBER_TYPES,
  SPACE_STATUSES,
} from '../spaces/state-machine.js';
import { TASK_STATUSES } from '../tasks/state-machine.js';
import { isFullyQualifiedAbsolutePath } from '../teams/paths.js';

/**
 * ## API 字段命名契约：线上一律 **小驼峰**（teamId / projectId / taskId / conversationId）
 *
 * SPEC 正文里写的是 `team_id` / `project_id` 等下划线形式——那是在描述**数据模型与
 * 数据库列名**（Postgres 列名用下划线是惯例，events 表也确实是那样建的），
 * 不是 JSON 线上字段名。JSON/TS 侧统一用小驼峰，与 KernelEvent 接口、WS 推送载荷、
 * GUI/CLI 消费的类型完全一致，全链路只有一种写法。
 *
 * 边界只在 event-log.ts 的 toEvent()/INSERT 处做一次列名 ↔ 字段名映射。
 *
 * **所有 schema 一律 .strict()**：未知字段/未知查询参数必须报错，绝不静默忽略。
 * 原因是 SPEC §7 的核心机制"消息只存一份，各视图按字段过滤投影"——一个拼错的
 * 过滤参数若被忽略，投影就退化成全量返回，在 GUI 上等同于项目视图泄漏其他项目的
 * 事件，且不报错、看起来一切正常。写入侧同理：静默丢弃关联字段会让事件落库却
 * 投影不到任何视图。宁可吵闹地失败。
 */

/** 关联字段的共用校验：非空字符串。 */
const correlationId = z.string().min(1).max(128);

export const appendEventSchema = z.strictObject({
  type: z.string().min(1).max(200),
  actor: z.string().min(1).max(200).optional(),
  teamId: correlationId.nullish(),
  projectId: correlationId.nullish(),
  taskId: correlationId.nullish(),
  conversationId: correlationId.nullish(),
  agentId: correlationId.nullish(),
  payload: z.record(z.unknown()).optional(),
  idempotencyKey: z.string().min(1).max(200).nullish(),
});

/** 查询串里的数字：必须是纯数字，"abc" 要报错而不是变成 NaN/0。 */
const numericParam = (label: string) =>
  z
    .string()
    .regex(/^\d+$/, `${label} 必须是非负整数`)
    .transform(Number);

/**
 * 事件查询里与"投影到哪个对象"无关的那部分：游标、类型、条数、顺序。
 *
 * 单独拆出来是因为按对象投影的端点（如 `/api/agents/:ref/logs`）要用同一套语义，
 * 抄一遍迟早会分叉——两边的 limit 上限不一致这种事没人会立刻发现。
 */
const eventWindowShape = {
  since: numericParam('since').optional(),
  until: numericParam('until').optional(),
  /** 逗号分隔的事件类型列表 */
  types: z
    .string()
    .transform((v) => v.split(',').map((s) => s.trim()).filter(Boolean))
    .optional(),
  /** 类型前缀，如 `notification.`（Inbox 就是这么投影的，见 kernel/inbox/projection.ts） */
  typePrefix: z.string().min(1).max(200).optional(),
  limit: numericParam('limit')
    .refine((n) => n >= 1 && n <= EVENT_QUERY_MAX_LIMIT, `limit 需在 1-${EVENT_QUERY_MAX_LIMIT} 之间`)
    .optional(),
  order: z.enum(['asc', 'desc']).optional(),
};

export const eventQuerySchema = z.strictObject({
  ...eventWindowShape,
  teamId: correlationId.optional(),
  projectId: correlationId.optional(),
  taskId: correlationId.optional(),
  conversationId: correlationId.optional(),
  agentId: correlationId.optional(),
});

// ---------------------------------------------------------------------------
// Agent（02 号票）
// ---------------------------------------------------------------------------

/** 已实现的 CLI 厂商。12/14 号票接 Codex/Kimi 时在这里补，adapters/registry.ts 同步登记。 */
const vendorSchema = z.enum(['claude-code', 'codex', 'kimi']);

export const createAgentSchema = z.strictObject({
  /** 名称是便利别名（SPEC §13），要唯一，可用于 `coagent say agent:<name>` */
  name: z.string().min(1).max(100),
  vendor: vendorSchema,
  /**
   * SPEC §2 约束 4：会话按项目目录作用域，resume 必须回这里。
   *
   * **必须是绝对路径。** 相对路径会按守护进程的当前目录解析，而守护进程的
   * cwd 与调用者毫无关系——CLI 侧已经就地 resolve 过了，但 GUI / curl 直接调
   * 就会把一个错误的目录永久写进库，之后每次 resume 都回错地方且不报错。
   *
   * **可省略**（07 号票路线 C）：省略时由监督者分配 per-Agent 平台家目录
   * `~/.coagenthub/agents/<agentId>/`——恒定、平台独占、不随任务生灭，
   * 这是推荐形态；显式给 cwd 是把 Agent 的会话锚点钉到你选的目录上。
   */
  cwd: z
    .string()
    .min(1)
    .max(4096)
    .refine((value) => path.isAbsolute(value), 'cwd 必须是绝对路径（会话按项目目录作用域，相对路径会解析到守护进程的目录）')
    .optional(),
  role: z.enum(['manager', 'leader', 'worker']).optional(),
  model: z.string().min(1).max(200).nullish(),
  systemPrompt: z.string().max(200_000).nullish(),
  teamId: correlationId.nullish(),
  projectId: correlationId.nullish(),
  /** 默认 true：建完就把常驻进程拉起来 */
  autoStart: z.boolean().optional(),
});

/** 停用：只收一个可选理由，会进事件日志。 */
export const agentDisableSchema = z.strictObject({
  reason: z.string().min(1).max(2000).nullish(),
});

/**
 * 启用：默认**不**立刻拉起进程。
 *
 * 启用一个 Agent 与"让它现在就开始烧额度"是两件事（SPEC §2 约束 2）。
 * 落到 sleeping 之后，下一条定向消息会自然唤醒它并 resume 回原会话。
 */
export const agentEnableSchema = z.strictObject({
  start: z.boolean().optional(),
});

export const listAgentsQuerySchema = z.strictObject({
  // 取值从 AGENT_STATES 派生，杜绝"某处只认三个状态"（见 agents/types.ts 的四态说明）
  state: z.enum(AGENT_STATES).optional(),
  role: z.enum(['manager', 'leader', 'worker']).optional(),
  vendor: vendorSchema.optional(),
  teamId: correlationId.optional(),
  projectId: correlationId.optional(),
});

/** Agent 日志：投影维度由路径上的 :ref 决定，故这里只留时间窗口那部分。 */
export const agentLogsQuerySchema = z.strictObject(eventWindowShape);

/** 无参端点的请求体：一个多余字段都不许有。 */
export const emptyBodySchema = z.strictObject({});

export const agentMessageSchema = z.strictObject({
  text: z.string().min(1).max(1_000_000),
  /**
   * 立即打断当前回合（SPEC §6：人可打断，Agent 间永不互相打断）。
   * 厂商不支持时内核显式报错，不静默降级成排队。
   */
  interrupt: z.boolean().optional(),
  /** 谁说的：human / agent:<id>。默认 human。 */
  actor: z.string().min(1).max(200).optional(),
  idempotencyKey: z.string().min(1).max(200).nullish(),
});

/** WS 客户端 → 服务端的消息。 */
export const wsClientMessageSchema = z.discriminatedUnion('type', [
  z.strictObject({
    type: z.literal('subscribe'),
    id: z.string().min(1).max(100),
    filter: z
      .strictObject({
        teamId: correlationId.optional(),
        projectId: correlationId.optional(),
        taskId: correlationId.optional(),
        conversationId: correlationId.optional(),
        agentId: correlationId.optional(),
        types: z.array(z.string()).optional(),
      })
      .optional(),
    /** 排他游标：补投 seq 大于它的历史事件后再接实时流 */
    since: z.number().int().nonnegative().nullish(),
  }),
  z.strictObject({ type: z.literal('unsubscribe'), id: z.string().min(1).max(100) }),
  z.strictObject({ type: z.literal('ping') }),
]);

/** snake_case → camelCase，仅用于给拼错的调用方一句有用的提示。 */
function toCamelCase(name: string): string {
  return name.replace(/_([a-z])/g, (_, ch: string) => ch.toUpperCase());
}

/** 剥掉 optional / nullable / default / effects 等包装，拿到里面的真实类型。 */
function unwrap(schema: z.ZodTypeAny): z.ZodTypeAny {
  let current = schema;
  for (let i = 0; i < 10; i++) {
    const inner =
      (current as { unwrap?: () => z.ZodTypeAny }).unwrap?.() ??
      (current as { _def?: { innerType?: z.ZodTypeAny; schema?: z.ZodTypeAny } })._def?.innerType ??
      (current as { _def?: { schema?: z.ZodTypeAny } })._def?.schema;
    if (!inner || inner === current) break;
    current = inner;
  }
  return current;
}

function shapeOf(schema: z.ZodTypeAny): Record<string, z.ZodTypeAny> | null {
  const shape = (unwrap(schema) as { shape?: Record<string, z.ZodTypeAny> }).shape;
  return shape ?? null;
}

/**
 * 取出 issue 所在层级的字段名。
 *
 * 必须按 path 往下走而不是只看顶层：WS 的过滤器是嵌在 subscribe 消息里的
 * （path = ['filter']），只看顶层就拿不到 teamId/projectId 这些名字，
 * 提示也就退化成"不认识这个字段"这种没用的话。
 */
function knownKeysAt(schema: z.ZodTypeAny, path: readonly PropertyKey[]): string[] {
  let current: z.ZodTypeAny | null = unwrap(schema);

  for (const segment of path) {
    if (!current) return [];
    const shape = shapeOf(current);
    if (shape) {
      current = shape[String(segment)] ?? null;
      continue;
    }
    // 判别联合：挑出确实带这个字段的那一支
    const options = (current as { options?: z.ZodTypeAny[] }).options;
    if (!options) return [];
    const match = options.map(shapeOf).find((s) => s && String(segment) in s);
    current = match ? (match[String(segment)] ?? null) : null;
  }

  if (!current) return [];
  const shape = shapeOf(current);
  if (shape) return Object.keys(shape);

  // 顶层就是判别联合时，合并各支的字段名
  const options = (current as { options?: z.ZodTypeAny[] }).options;
  if (options) return [...new Set(options.flatMap((o) => Object.keys(shapeOf(o) ?? {})))];
  return [];
}

/**
 * 未知字段的提示文案。
 *
 * 下划线写法是最常见的误用（SPEC 正文用下划线描述数据模型，容易被照搬到 JSON 上），
 * 所以这里专门认出它并直接给出正确写法，把一次困惑的拒绝变成一次自我修正。
 */
function describeUnknownKey(key: string, knownKeys: string[]): string {
  const camel = toCamelCase(key);
  if (camel !== key && knownKeys.includes(camel)) {
    return `未知字段 "${key}"——本接口的字段名用小驼峰，请改用 "${camel}"`;
  }
  return `未知字段 "${key}"${knownKeys.length > 0 ? `，可用字段：${knownKeys.join(' / ')}` : ''}`;
}

/**
 * 把 zod 校验失败翻译成结构化 CoagentError。
 *
 * 显式传 `zhErrorMap` 而不是依赖全局 `z.setErrorMap`：这条路是 REST / WS / CLI 面向
 * 用户的错误的唯一出口，它的文案是不是中文不该取决于"某个模块有没有被 import 过"。
 * 此前这里会直出 `name: String must contain at least 1 character(s)`——
 * 一句英文夹在中文错误里（22 号票顺带项）。
 */
export function parseOrThrow<T extends z.ZodTypeAny>(
  schema: T,
  value: unknown,
  what: string,
): z.infer<T> {
  const result = schema.safeParse(value, { errorMap: zhErrorMap });
  if (result.success) return result.data;

  const issues = result.error.issues.flatMap((i) => {
    // 未知字段：zod 把键名放在 issue.keys 里而不是 path 上，单独展开成逐个字段的提示。
    // 可用字段要按 issue 所在层级取（嵌套的 WS 过滤器就在下一层）。
    if (i.code === 'unrecognized_keys') {
      const knownKeys = knownKeysAt(schema, i.path);
      const prefix = i.path.length > 0 ? `${i.path.join('.')}.` : '';
      return i.keys.map((key) => ({
        field: `${prefix}${key}`,
        message: describeUnknownKey(key, knownKeys),
      }));
    }
    return [{ field: i.path.join('.') || '(根)', message: i.message }];
  });

  const summary = issues.map((i) => `${i.field}: ${i.message}`).join('；');
  throw new CoagentError('invalid_request', `${what}参数不合法 —— ${summary}`, {
    details: { issues },
  });
}

// ---------------------------------------------------------------------------
// 任务 / 会话 / 收件箱（03 号票）
// ---------------------------------------------------------------------------

/**
 * `coagent do` 的内核入口（SPEC §13、§14）。
 *
 * 刻意不叫 `POST /api/tasks`：它做的是「先建 Conversation，执行时才物化 Task」
 * 这一整条链（SPEC §4），而不是单建一个任务。04 号票把 Manager 澄清插进去时
 * 仍然是这个入口，请求形状不变。
 */
export const startWorkSchema = z.strictObject({
  /** 原始诉求，原样落进 spec.md 与会话首条消息 */
  request: z.string().min(1).max(200_000),
  /**
   * 发起调用的客户端 cwd；仅用于按 repos.yaml 路由团队。daemon 不能用自己的 cwd
   * 代替它，否则全局安装的 CLI 与后台进程会稳定地路由到错误目录。
   */
  cwd: z
    .string()
    .min(1)
    .max(4096)
    .refine(
      (value) => isFullyQualifiedAbsolutePath(value),
      'cwd 必须是完整绝对路径（Windows 请写驱动器或 UNC，用于仓库团队路由）',
    )
    .optional(),
  /** 不给就从 request 的首行推导 */
  title: z.string().min(1).max(200).nullish(),
  /** 指定 Worker（id 或名称）；不给则由内核路由并给出理由 */
  agent: z.string().min(1).max(200).nullish(),
  /**
   * 对应项目 plan.md 的节点 id（09 号票）。strict 项目的直派必填——
   * 内核靠它判断依赖有没有就绪。
   */
  nodeId: z.string().min(1).max(128).nullish(),
  /**
   * 要求这次工作必须交给 Manager。它是交互工作台首行的原子前置条件：
   * Manager 在状态探测后消失时，内核必须报错，不能静默退化成直派。
   */
  requireManager: z.boolean().optional(),
  teamId: correlationId.nullish(),
  projectId: correlationId.nullish(),
  actor: z.string().min(1).max(200).optional(),
  /**
   * 关单前是否必须人放行（SPEC §5）。
   *
   * 03 号票期间这个字段在 REST 层被收回：那时没有 Manager，关掉人工验收就没有
   * 任何验收方，任务会永久停在 submitted。04 号票的 Manager 上线后这个理由消失，
   * 于是重新开放；不给时由内核按派单方推定（见 tasks/service.ts 的
   * defaultRequiresHumanAcceptance）。
   */
  requiresHumanAcceptance: z.boolean().optional(),
  /**
   * 绕过 Manager 直接派单（SPEC §12：人拥有绕过 Manager 的直接确定性控制面）。
   * 没有 Manager 时本来就是直派，这个字段只在有 Manager 时起作用。
   */
  direct: z.boolean().optional(),
});

/** 只建立未指派任务现场；选择执行者走独立的 assign 端点。 */
export const createTaskSchema = z.strictObject({
  title: z.string().min(1).max(200),
  spec: z.string().min(1).max(200_000),
  teamId: correlationId.nullish(),
  projectId: correlationId.nullish(),
  conversationId: correlationId.nullish(),
  actor: z.string().min(1).max(200).optional(),
  requiresHumanAcceptance: z.boolean().optional(),
});

export const listTasksQuerySchema = z.strictObject({
  // 取值全集从状态机那张表来，不在这里手抄一份——抄一份就等于多了一处
  // "加新状态时必须记得同步"的地方，而漏改的症状是新状态永远查不出来。
  status: z.enum(TASK_STATUSES).optional(),
  assigneeAgentId: correlationId.optional(),
  /** 派单方（human / agent:<id>）：看"Manager 派出去的活"用它 */
  delegatedBy: z.string().min(1).max(200).optional(),
  teamId: correlationId.optional(),
  projectId: correlationId.optional(),
  /** keyset 游标：默认 desc 时只返回 id 严格小于它的任务 */
  afterId: correlationId.optional(),
  order: z.enum(['asc', 'desc']).optional(),
  limit: numericParam('limit')
    .refine((n) => n >= 1 && n <= 1000, 'limit 需在 1-1000 之间')
    .optional(),
});

// ---------------------------------------------------------------------------
// 会话与 Manager（04 号票）
// ---------------------------------------------------------------------------

export const createConversationSchema = z.strictObject({
  title: z.string().min(1).max(200),
  actor: z.string().min(1).max(200).optional(),
  /** 参与者：human / agent:<id>。不给则只有创建者 */
  participants: z.array(z.string().min(1).max(200)).max(50).optional(),
});

/**
 * 人在人机频道里说话（SPEC §4：Conversation 一等对象）。
 *
 * 这是 03 号票留的空缺：那时会话只在 `POST /api/work` 那条链里被写入，
 * 因为还没有第二个说话的人。Manager 上线后澄清是**双向**的，
 * 人必须有一条把回答说回去的路，否则澄清一轮就断在这里。
 */
export const conversationMessageSchema = z.strictObject({
  text: z.string().min(1).max(200_000),
  actor: z.string().min(1).max(200).optional(),
  idempotencyKey: z.string().min(1).max(200).nullish(),
});

/** 会话线程：投影维度由路径上的会话 id 决定，故只留时间窗口那部分。 */
export const conversationEventsQuerySchema = z.strictObject(eventWindowShape);

/**
 * 建/取 Workspace 的 Manager 单例（SPEC §5）。
 *
 * 幂等：已存在就原样返回，**不改它的配置**——把 vendor / cwd 改掉等于换一个
 * 会话作用域，原来的对话历史会静默丢失（SPEC §2 约束 4）。要换请显式删旧的。
 */
export const ensureManagerSchema = z.strictObject({
  name: z.string().min(1).max(100).optional(),
  vendor: vendorSchema.optional(),
  cwd: z
    .string()
    .min(1)
    .max(4096)
    .refine((value) => path.isAbsolute(value), 'cwd 必须是绝对路径')
    .optional(),
  model: z.string().min(1).max(200).nullish(),
  systemPrompt: z.string().max(200_000).nullish(),
  autoStart: z.boolean().optional(),
});

/** 任务线程：投影维度由路径上的任务 id 决定，故只留时间窗口那部分。 */
export const taskEventsQuerySchema = z.strictObject(eventWindowShape);

// ---------------------------------------------------------------------------
// 任务检查器只读面（28 号票三档）
// ---------------------------------------------------------------------------

/**
 * worktree 差异查询：file 省略 = 变更清单，给了 = 单文件 patch。
 *
 * "以 - 开头"在这里就地拒绝：file 会跟在 `git diff … -- <file>` 的 `--` 之后，
 * git 在 `--` 后不解释参数，但这条防线不该只有一道——schema 拦下之后，
 * 未来有人把 file 挪到别的 git 调用里也不会顺手打开参数注入的门。
 */
export const worktreeDiffQuerySchema = z.strictObject({
  file: z
    .string()
    .min(1)
    .max(4096)
    .refine((value) => !value.startsWith('-'), 'file 不能以 "-" 开头（它会作为 git 的路径参数）')
    .optional(),
});

/** 任务目录内单文件读取。路径的逃逸判定在 tasks/directory.ts 的读函数里，只有一份。 */
export const taskFileContentQuerySchema = z.strictObject({
  path: z.string().min(1).max(4096),
});

export const listConversationsQuerySchema = z.strictObject({
  limit: numericParam('limit')
    .refine((n) => n >= 1 && n <= 1000, 'limit 需在 1-1000 之间')
    .optional(),
});

export const inboxQuerySchema = z.strictObject({
  /** 传 true 连已处理的一并返回 */
  includeResolved: z.enum(['true', 'false']).transform((v) => v === 'true').optional(),
  limit: numericParam('limit')
    .refine((n) => n >= 1 && n <= 1000, 'limit 需在 1-1000 之间')
    .optional(),
});

export const inboxApproveSchema = z.strictObject({
  note: z.string().max(4000).nullish(),
  /**
   * 越过"仅 SUCCESS / SUCCESS_WITH_NOTES 算成功"的闸门（SPEC §5：人是最高协调者）。
   * 默认 false —— 不设这道闸门的话，"仅前两者算成功"就只是一句写在文档里的话。
   */
  force: z.boolean().optional(),
});

/** 划掉一条观察者提醒（09 号票）。note 可省——多数时候人只是看过了。 */
export const inboxDismissSchema = z.strictObject({
  note: z.string().max(2000).nullish(),
});

export const inboxRejectSchema = z.strictObject({
  /** 打回理由是必填的：不说为什么的返工只会原样再来一遍 */
  reason: z.string().min(1).max(20_000),
});

/**
 * 人往任务线程插话（15 号票；SPEC §7 人类介入原语之首）。
 *
 * 与 {@link conversationMessageSchema} 分开而不是共用：这一条多一个 `interrupt`，
 * 而人机频道那条**刻意没有**——会话是"说了等回"的形态，打断一个正在组织回答的
 * Manager 没有意义。共用一个 schema 就等于让 `--interrupt` 在会话上被静默忽略。
 */
export const taskMessageSchema = z.strictObject({
  text: z.string().min(1).max(200_000),
  /**
   * 立即打断收件人当前的回合（SPEC §6：人可打断，Agent 间永不互相打断）。
   * 默认排队——回合结束后按"历史区 + 当前消息"注入。
   */
  interrupt: z.boolean().optional(),
  /** 谁说的，默认 human。传 `agent:<id>` 会被内核拒绝：Agent 有自己的通道。 */
  actor: z.string().min(1).max(200).optional(),
  idempotencyKey: z.string().min(1).max(200).nullish(),
});

/**
 * 撤单（SPEC §7 的人类介入原语）。
 *
 * reason 必填：撤单是终态且不可恢复，事后只有这句话能解释"这活为什么没了"。
 */
export const cancelTaskSchema = z.strictObject({
  reason: z.string().min(1).max(20_000),
  actor: z.string().min(1).max(200).optional(),
});

/** 人对任务执行可恢复状态动作时的公共请求体。 */
export const taskTransitionSchema = z.strictObject({
  note: z.string().max(20_000).nullish(),
  actor: z.string().min(1).max(200).optional(),
  idempotencyKey: z.string().min(1).max(200).nullish(),
});

/** 首次指派只接受 Agent 引用与可选说明。 */
export const assignTaskSchema = taskTransitionSchema.extend({
  assignee: z.string().min(1).max(200),
});

/** 改派不改变任务本体，只要求一个可解析为 Worker 的新执行者。 */
export const reassignTaskSchema = taskTransitionSchema.extend({
  assignee: z.string().min(1).max(200),
});

// ---------------------------------------------------------------------------
// 项目（08 号票）
// ---------------------------------------------------------------------------

/**
 * 建项目。**直接创建与升格共用这一个 schema、这一个端点、这一个领域服务**
 * （SPEC §4：GUI / CLI / MCP 三面不得各自维护创建逻辑）。
 *
 * 区别只有一个字段：给了 `from` 就是升格，不给就是直接创建。做成两个端点的话，
 * "新项目的默认状态是什么""Leader 要不要校验"这类细节会在两处慢慢分叉。
 */
export const createProjectSchema = z.strictObject({
  name: z.string().min(1).max(200),
  goal: z.string().max(20_000).nullish(),
  actor: z.string().min(1).max(200).optional(),
  /** Leader 的 id 或名称；可空——无 Leader 的项目合法（SPEC §4） */
  leaderAgentId: z.string().min(1).max(200).nullish(),
  /** 09 号票的 strict 标记（SPEC §8.5）：本票只存不执法 */
  strict: z.boolean().optional(),
  /** 09 号票的 DAG 挂载点：Leader 那份 plan.md 的路径。为空即"无 DAG"，合法 */
  planPath: z.string().min(1).max(4096).nullish(),
  /** 建完直接启动（draft → active）。升格时恒为真，不必给 */
  activate: z.boolean().optional(),
  /** 升格来源（SPEC §4：Conversation / Task 可升格为 Project） */
  from: z
    .strictObject({
      type: z.enum(['conversation', 'task']),
      id: correlationId,
    })
    .optional(),
  idempotencyKey: z.string().min(1).max(200).nullish(),
});

export const listProjectsQuerySchema = z.strictObject({
  // 取值全集从状态机那张表来，不在这里手抄一份
  status: z.enum(PROJECT_STATUSES).optional(),
  leaderAgentId: correlationId.optional(),
  limit: numericParam('limit')
    .refine((n) => n >= 1 && n <= 1000, 'limit 需在 1-1000 之间')
    .optional(),
});

export const projectDetailQuerySchema = z.strictObject({
  activityLimit: numericParam('activityLimit')
    .refine((n) => n >= 1 && n <= 200, 'activityLimit 需在 1-200 之间')
    .optional(),
});

/** 项目活动流：投影维度由路径上的项目 id 决定，故只留时间窗口那部分。 */
export const projectEventsQuerySchema = z.strictObject(eventWindowShape);

/** 状态迁移的公共请求体。note 会进事件与项目活动流。 */
export const projectTransitionSchema = z.strictObject({
  note: z.string().max(20_000).nullish(),
  actor: z.string().min(1).max(200).optional(),
  idempotencyKey: z.string().min(1).max(200).nullish(),
});

/**
 * 收工（`close_project`）。
 *
 * `force` 是人的越权门（SPEC §5：人是最高协调者）：项目下还有没完的任务时，
 * 只有显式 force 才准收工。默认拒绝——不设这道闸门的话，"项目完成"这个状态
 * 就只是一句谁都能按的口号。
 */
export const completeProjectSchema = projectTransitionSchema.extend({
  force: z.boolean().optional(),
});

/** 换 / 删 Leader（SPEC §4：换/删 Leader 项目仍在）。null = 摘掉 Leader。 */
export const setProjectLeaderSchema = z.strictObject({
  leaderAgentId: z.string().min(1).max(200).nullable(),
  actor: z.string().min(1).max(200).optional(),
});

// ---------------------------------------------------------------------------
// 协作空间（24 号票）
// ---------------------------------------------------------------------------

/**
 * 成员引用：`human` / `agent:<id 或名称>` / `team:<id 或名称>`。
 *
 * 校验只做形状（非空、有冒号或恰好是 human），语义解析在
 * `spaces/state-machine.ts` 的 `parseMemberRef`——**同一份解析只写一处**，
 * 因为 CLI、REST、MCP 三面都要认同一批写法，抄三份必然分叉。
 */
const memberRef = z.string().min(1).max(300);

/**
 * 建协作空间（人的编排入口）。
 *
 * **没有 kind 参数**，这是故意的：人显式建的空间恒为会话空间（一条线程 + 一张成员表）。
 * 项目空间与任务线程空间由内核跟着项目/任务一起开——让人手工建一个"项目空间"
 * 就等于允许出现没有项目的项目空间，那是第二个权威的开端。
 *
 * **没有 status 参数**：状态只能经状态机迁移（/freeze、/unfreeze）。
 */
export const createSpaceSchema = z.strictObject({
  title: z.string().min(1).max(200),
  actor: z.string().min(1).max(200).optional(),
  /** 初始成员；不给则只有创建者。人无边界——可以跨项目、跨团队拉任何 Agent */
  members: z.array(memberRef).max(200).optional(),
  /** 空间名不唯一，重试超时的创建会静默建出第二个——所以这条链必须可幂等 */
  idempotencyKey: z.string().min(1).max(200).nullish(),
});

export const listSpacesQuerySchema = z.strictObject({
  // 取值全集从状态机那张表来，不在这里手抄一份
  kind: z.enum(SPACE_KINDS).optional(),
  status: z.enum(SPACE_STATUSES).optional(),
  /** 只列这个成员所在的空间，如 `member=agent:agt_1` */
  member: memberRef.optional(),
  /** keyset 游标：只返回 id 小于（desc）/ 大于（asc）它的行 */
  afterId: correlationId.optional(),
  order: z.enum(['asc', 'desc']).optional(),
  limit: numericParam('limit')
    .refine((n) => n >= 1 && n <= 1000, 'limit 需在 1-1000 之间')
    .optional(),
});

/** 空间详情：成员是 keyset 分页的，所以这里只有页大小。 */
export const spaceDetailQuerySchema = z.strictObject({
  memberLimit: numericParam('memberLimit')
    .refine((n) => n >= 1 && n <= 1000, 'memberLimit 需在 1-1000 之间')
    .optional(),
});

/** 成员枚举：keyset 游标是主键的后两段。 */
export const listSpaceMembersQuerySchema = z.strictObject({
  afterType: z.enum(SPACE_MEMBER_TYPES).optional(),
  afterId: z.string().min(1).max(200).optional(),
  limit: numericParam('limit')
    .refine((n) => n >= 1 && n <= 1000, 'limit 需在 1-1000 之间')
    .optional(),
});

export const addSpaceMemberSchema = z.strictObject({
  member: memberRef,
  actor: z.string().min(1).max(200).optional(),
  note: z.string().max(4000).nullish(),
});

export const removeSpaceMemberSchema = z.strictObject({
  actor: z.string().min(1).max(200).optional(),
  note: z.string().max(4000).nullish(),
});

/** 冻结 / 解冻。note 会进空间事件与它 subject 的线程。 */
export const spaceTransitionSchema = z.strictObject({
  note: z.string().max(20_000).nullish(),
  actor: z.string().min(1).max(200).optional(),
});

/**
 * 可达性查询（21 号票会在内核内部直接调服务，这条端点是给人和 GUI 排查用的）。
 *
 * 两个成员是不是共处同一个未冻结的空间。做成 REST 端点的理由是"消息为什么没送到"
 * 会是最常问的问题之一，而让人自己去比对两份空间列表等于把判定逻辑复制到人的脑子里。
 */
export const reachabilityQuerySchema = z.strictObject({
  from: memberRef,
  to: memberRef,
});

/**
 * 改项目属性。**这里没有 status**，这是故意的：状态只能经状态机迁移
 * （SPEC §4），所以 `PATCH {status}` 会被 strict 校验拒掉，路由层还会额外
 * 给一句指向正确入口的话，见 api/project-routes.ts。
 *
 * 没传的字段一律不动；要清空请显式传 null。
 */
export const updateProjectSchema = z.strictObject({
  goal: z.string().max(20_000).nullish(),
  strict: z.boolean().optional(),
  planPath: z.string().min(1).max(4096).nullish(),
  actor: z.string().min(1).max(200).optional(),
});
