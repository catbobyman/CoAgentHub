import { z } from 'zod';

/**
 * zod 内置报错的中文化。
 *
 * 起因（22 号票顺带项）：`coagent project create ""` 报的是
 * `建项目参数不合法 —— name: String must contain at least 1 character(s)`——
 * 一句英文夹在中文里，而且 "String must contain at least 1 character(s)" 说的是
 * 数据结构，不是用户做错了什么。项目里所有面向用户的输出都是中文，唯独校验失败
 * 这一处漏了，因为它不是我们写的文案，是 zod 的默认值。
 *
 * 只翻译 zod 的**默认**文案：schema 自己给了 message 的（`.refine(fn, '中文…')`）
 * 走的是另一条路，zod 会原样用那句话，本映射碰不到也不该碰。
 */

const TYPE_NAMES: Record<string, string> = {
  string: '字符串',
  number: '数字',
  bigint: '大整数',
  boolean: '布尔值',
  integer: '整数',
  float: '小数',
  date: '日期',
  array: '数组',
  object: '对象',
  function: '函数',
  symbol: 'symbol',
  null: 'null',
  undefined: '未提供',
  nan: 'NaN',
  never: '（不接受任何值）',
  void: 'void',
  unknown: '未知类型',
  map: 'Map',
  set: 'Set',
};

const typeName = (name: unknown): string => TYPE_NAMES[String(name)] ?? String(name);

const quote = (values: readonly unknown[]): string => values.map((v) => `"${String(v)}"`).join(' / ');

/**
 * 中文错误映射。
 *
 * 覆盖不到的 issue 一律回落 `ctx.defaultError`（zod 的英文原文）——**刻意不硬编一句
 * "参数不合法" 兜底**：那样会把"哪里不对"这条唯一有用的信息也一起抹掉，
 * 用户拿到一句正确的废话比拿到一句能查的英文更糟。
 */
export const zhErrorMap: z.ZodErrorMap = (issue, ctx) => {
  switch (issue.code) {
    case z.ZodIssueCode.invalid_type:
      if (issue.received === 'undefined') return { message: '这是必填项' };
      return { message: `期望${typeName(issue.expected)}，实得${typeName(issue.received)}` };

    case z.ZodIssueCode.invalid_literal:
      return { message: `只能是 ${JSON.stringify(issue.expected)}` };

    case z.ZodIssueCode.unrecognized_keys:
      return { message: `多了不认识的字段：${quote(issue.keys)}` };

    case z.ZodIssueCode.invalid_enum_value:
      return { message: `只能是 ${quote(issue.options)}，实得 "${String(issue.received)}"` };

    case z.ZodIssueCode.invalid_union:
      return { message: '取值不符合任何一种允许的形式' };

    case z.ZodIssueCode.invalid_union_discriminator:
      return { message: `type 只能是 ${quote(issue.options)}` };

    case z.ZodIssueCode.invalid_string:
      if (issue.validation === 'regex') return { message: '格式不符合要求' };
      if (typeof issue.validation === 'string') return { message: `不是合法的 ${issue.validation}` };
      return { message: '格式不符合要求' };

    case z.ZodIssueCode.too_small: {
      const min = String(issue.minimum);
      if (issue.type === 'string') {
        return { message: min === '1' ? '不能为空' : `至少要 ${min} 个字符` };
      }
      if (issue.type === 'array') {
        return { message: min === '1' ? '至少要有一项' : `至少要有 ${min} 项` };
      }
      return { message: issue.inclusive ? `不能小于 ${min}` : `必须大于 ${min}` };
    }

    case z.ZodIssueCode.too_big: {
      const max = String(issue.maximum);
      if (issue.type === 'string') return { message: `最多 ${max} 个字符` };
      if (issue.type === 'array') return { message: `最多 ${max} 项` };
      return { message: issue.inclusive ? `不能大于 ${max}` : `必须小于 ${max}` };
    }

    case z.ZodIssueCode.not_multiple_of:
      return { message: `必须是 ${String(issue.multipleOf)} 的整数倍` };

    case z.ZodIssueCode.not_finite:
      return { message: '必须是有限的数字' };

    case z.ZodIssueCode.invalid_date:
      return { message: '不是合法的日期' };

    default:
      return { message: ctx.defaultError };
  }
};

/**
 * 把中文映射装成 zod 的全局默认。
 *
 * 只给**校验不经我们自己代码**的那一路用——MCP SDK 拿着我们声明的 inputSchema
 * 自己 parse，报错直接回给模型，我们插不进去。REST / WS 那一路走
 * `parseOrThrow`，它显式传 errorMap，不依赖这个全局开关。
 */
export function installChineseZodMessages(): void {
  z.setErrorMap(zhErrorMap);
}
