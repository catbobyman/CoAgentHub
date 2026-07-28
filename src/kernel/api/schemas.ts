import { z } from 'zod';
import { CoagentError } from '../../shared/errors.js';
import { EVENT_QUERY_MAX_LIMIT } from '../events/types.js';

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

export const eventQuerySchema = z.strictObject({
  since: numericParam('since').optional(),
  until: numericParam('until').optional(),
  teamId: correlationId.optional(),
  projectId: correlationId.optional(),
  taskId: correlationId.optional(),
  conversationId: correlationId.optional(),
  agentId: correlationId.optional(),
  /** 逗号分隔的事件类型列表 */
  types: z
    .string()
    .transform((v) => v.split(',').map((s) => s.trim()).filter(Boolean))
    .optional(),
  limit: numericParam('limit')
    .refine((n) => n >= 1 && n <= EVENT_QUERY_MAX_LIMIT, `limit 需在 1-${EVENT_QUERY_MAX_LIMIT} 之间`)
    .optional(),
  order: z.enum(['asc', 'desc']).optional(),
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

/** 把 zod 校验失败翻译成结构化 CoagentError。 */
export function parseOrThrow<T extends z.ZodTypeAny>(
  schema: T,
  value: unknown,
  what: string,
): z.infer<T> {
  const result = schema.safeParse(value);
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
