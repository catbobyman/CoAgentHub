import { z } from 'zod';
import { CoagentError } from '../../shared/errors.js';
import { EVENT_QUERY_MAX_LIMIT } from '../events/types.js';

/** 关联字段的共用校验：非空字符串。 */
const correlationId = z.string().min(1).max(128);

export const appendEventSchema = z.object({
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

export const eventQuerySchema = z.object({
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
  z.object({
    type: z.literal('subscribe'),
    id: z.string().min(1).max(100),
    filter: z
      .object({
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
  z.object({ type: z.literal('unsubscribe'), id: z.string().min(1).max(100) }),
  z.object({ type: z.literal('ping') }),
]);

/** 把 zod 校验失败翻译成结构化 CoagentError。 */
export function parseOrThrow<T extends z.ZodTypeAny>(
  schema: T,
  value: unknown,
  what: string,
): z.infer<T> {
  const result = schema.safeParse(value);
  if (result.success) return result.data;
  const issues = result.error.issues.map((i) => ({
    field: i.path.join('.') || '(根)',
    message: i.message,
  }));
  const summary = issues.map((i) => `${i.field}: ${i.message}`).join('；');
  throw new CoagentError('invalid_request', `${what}参数不合法 —— ${summary}`, {
    details: { issues },
  });
}
