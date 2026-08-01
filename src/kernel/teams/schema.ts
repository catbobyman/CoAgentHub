import { z } from 'zod';
import { CoagentError } from '../../shared/errors.js';
import { zhErrorMap } from '../../shared/zod-i18n.js';
import type { TeamMemberRole } from './types.js';

/**
 * team.yaml / repos.yaml 的**严格** schema（05 号票）。
 *
 * ## 一律 strictObject：未知键报错，绝不静默忽略
 *
 * 与 REST 面同一条纪律（见 api/schemas.ts 顶部），但这里的理由更硬：
 * 这些文件是**人手写的**。`vender: codex` 拼错一个字母，静默忽略的后果是
 * "我明明配了 codex，起来的还是 claude-code"，而人会先去怀疑平台没读文件、
 * 再怀疑缓存、最后才想到是拼写。报一句"未知键 vender，你是想写 vendor 吗"
 * 能把这条排查路径压缩到零。
 *
 * ## 为什么不复用 api/schemas.ts 的 parseOrThrow
 *
 * 依赖方向：`kernel/teams` 不该认识 `kernel/api`（反过来才对——REST 面是团队域的
 * 一个前端）。而且错误的取景框不同：REST 报的是"请求参数不合法"，这里必须报
 * "**哪个文件**的哪个字段不合法"，人要能直接打开那个文件去改。
 */

/**
 * 团队名与成员名的字符集。
 *
 * 团队名同时是**目录名**，所以除了作 id 好用，还得在三个平台上都是合法目录名：
 * 不含 `\ / : * ? " < > |`，不以点或空格结尾，不撞 Windows 的设备名。
 */
export const TEAM_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.\-]{0,63}$/;

/** Windows 上这些名字是设备名，建成目录会以各种诡异方式失败。 */
const WINDOWS_RESERVED = new Set([
  'con', 'prn', 'aux', 'nul', 'clock$',
  ...Array.from({ length: 9 }, (_, i) => `com${i + 1}`),
  ...Array.from({ length: 9 }, (_, i) => `lpt${i + 1}`),
]);

/** 内核工具面占用的 MCP server 名。模板不能覆盖它——覆盖等于把 Agent 的状态通道换掉。 */
const RESERVED_MCP_SERVER_NAME = 'coagenthub';

function assertName(raw: string, what: string): string {
  const name = raw.trim();
  if (!TEAM_NAME_PATTERN.test(name)) {
    throw new CoagentError(
      'invalid_request',
      `${what} "${raw}" 不合法：只能用字母、数字、下划线、连字符与点，首字符必须是字母或数字，最长 64 个字符。` +
        `（团队名同时是目录名，所以不能含路径分隔符与 \\ / : * ? " < > | 这些字符。）`,
      { details: { name: raw } },
    );
  }
  if (name.endsWith('.')) {
    throw new CoagentError('invalid_request', `${what} "${raw}" 不能以点结尾（Windows 上会被静默去掉）。`, {
      details: { name: raw },
    });
  }
  if (WINDOWS_RESERVED.has(name.toLowerCase())) {
    throw new CoagentError(
      'invalid_request',
      `${what} "${raw}" 撞上 Windows 的设备名（${[...WINDOWS_RESERVED].join('、')}），换一个名字。`,
      { details: { name: raw } },
    );
  }
  return name;
}

export const assertTeamName = (raw: string): string => assertName(raw, '团队名');
export const assertMemberName = (raw: string): string => assertName(raw, '成员名');

// ---------------------------------------------------------------------------
// team.yaml
// ---------------------------------------------------------------------------

/** 已实现的 CLI 厂商。与 api/schemas.ts 的 vendorSchema 同源（adapters/registry.ts 登记）。 */
const vendorSchema = z.enum(['claude-code', 'codex', 'kimi']);

const mcpServerSchema = z.strictObject({
  name: z.string().min(1).max(80),
  /**
   * v0 只收 http。理由见 types.ts 的 TeamMcpServerAsset——stdio 形态两家 CLI
   * 的注入路径不同，收下来必然有一家静默丢掉。
   *
   * 用 `refine` 而不是 `z.literal('http')`：literal 报的是 zod 的默认文案
   * （"只能是 http"），而 schema 上挂的 errorMap 会被 validateYamlDoc 传入的
   * 全局中文 errorMap 盖掉（zod 的 contextualErrorMap 优先级最高）。
   * refine 的自定义 message 不走 errorMap，是唯一能保证这段解释真的送到人眼前的写法。
   */
  type: z
    .string()
    .refine((value) => value === 'http', {
      message:
        '本版本只支持 type: http 的 MCP server。stdio 形态（command + args）在 Codex 侧只有 `-c` 覆写可用，' +
        'Windows 上还要过 cmd.exe 的转义，一旦收下就会出现"某一家静默丢掉了这个 server"。',
    })
    .transform((value) => value as 'http'),
  url: z.string().min(1).max(2000),
});

const memberSchema = z.strictObject({
  name: z.string().min(1).max(64),
  role: z.enum(['leader', 'worker']),
  vendor: vendorSchema,
  model: z.string().min(1).max(200).nullish(),
  /** 身份提示词路径，相对团队目录。省略则用 `prompts/<name>.md` */
  prompt: z.string().min(1).max(500).optional(),
  description: z.string().max(2000).nullish(),
  mcpServers: z.array(mcpServerSchema).max(20).optional(),
});

export const teamYamlSchema = z.strictObject({
  /**
   * 团队名。**可省**——省了就以目录名为准。
   *
   * 写了就必须与目录名一致：不一致时不猜哪个对（"团队是可携带资产"意味着人真的会
   * 拷目录并改名，两处不一致最可能就是只改了一处），而是报错让人定夺。
   */
  name: z.string().min(1).max(64).optional(),
  title: z.string().min(1).max(200).optional(),
  description: z.string().max(20_000).nullish(),
  members: z.array(memberSchema).min(1).max(50),
});

export type TeamYamlDoc = z.infer<typeof teamYamlSchema>;

// ---------------------------------------------------------------------------
// repos.yaml
// ---------------------------------------------------------------------------

const repoSchema = z.strictObject({
  name: z.string().min(1).max(120),
  /**
   * 07 号票起**可省**（设计文档 07 §五结论 3，向后兼容的加法）：
   * 省了就去 Workspace 级注册表（~/.coagenthub/repos.yaml）按 name 查路径；
   * 写了就是"这个团队私有地认得这个仓库"。同名但路径与注册表不一致时，
   * 装载层报错不猜（与 team.yaml 的 name ≠ 目录名同一条纪律）。
   * 解析与执法在 store.ts 的 loadRepos——schema 层只管"写没写、形态对不对"。
   */
  path: z.string().min(1).max(4096).optional(),
  description: z.string().max(2000).nullish(),
});

export const reposYamlSchema = z.strictObject({
  repos: z.array(repoSchema).max(200).optional(),
});

export type ReposYamlDoc = z.infer<typeof reposYamlSchema>;

// ---------------------------------------------------------------------------
// 校验入口
// ---------------------------------------------------------------------------

/** 猜一句"你是不是想写 X"。改一个字母的拼写错误是这些文件里最常见的失败。 */
function describeUnknownKey(key: string, known: readonly string[]): string {
  const near = known.find(
    (k) => k.toLowerCase() === key.toLowerCase() || levenshteinWithin1(k.toLowerCase(), key.toLowerCase()),
  );
  return (
    `未知的字段 "${key}"${near !== undefined ? `，你是想写 "${near}" 吗？` : ''}` +
    ` 这一层可用的字段：${known.join(' / ')}。`
  );
}

/** 编辑距离 ≤1（含大小写差异）。够用了：这里只想抓"改一个字母"的拼写错误。 */
function levenshteinWithin1(a: string, b: string): boolean {
  if (Math.abs(a.length - b.length) > 1) return false;
  let i = 0;
  let j = 0;
  let diff = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) {
      i += 1;
      j += 1;
      continue;
    }
    diff += 1;
    if (diff > 1) return false;
    if (a.length > b.length) i += 1;
    else if (a.length < b.length) j += 1;
    else {
      i += 1;
      j += 1;
    }
  }
  return true;
}

function knownKeysAt(schema: z.ZodTypeAny, path: readonly (string | number)[]): string[] {
  let current: z.ZodTypeAny = schema;
  for (const segment of path) {
    const def = (current as unknown as { _def?: { typeName?: string } })._def;
    if (def?.typeName === 'ZodArray') {
      current = (current as unknown as z.ZodArray<z.ZodTypeAny>).element;
      continue;
    }
    if (def?.typeName === 'ZodObject') {
      const shape = (current as unknown as z.ZodObject<z.ZodRawShape>).shape;
      const next = shape[String(segment)];
      if (next === undefined) return [];
      current = next;
      continue;
    }
    return [];
  }
  const def = (current as unknown as { _def?: { typeName?: string } })._def;
  if (def?.typeName === 'ZodArray') current = (current as unknown as z.ZodArray<z.ZodTypeAny>).element;
  const finalDef = (current as unknown as { _def?: { typeName?: string } })._def;
  if (finalDef?.typeName !== 'ZodObject') return [];
  return Object.keys((current as unknown as z.ZodObject<z.ZodRawShape>).shape);
}

/**
 * 按 schema 校验一份已解析的 YAML 文档，失败时报**带文件名与字段路径**的中文错误。
 */
export function validateYamlDoc<T extends z.ZodTypeAny>(
  schema: T,
  value: unknown,
  file: string,
): z.infer<T> {
  const result = schema.safeParse(value, { errorMap: zhErrorMap });
  if (result.success) return result.data;

  const issues = result.error.issues.flatMap((issue) => {
    if (issue.code === 'unrecognized_keys') {
      const known = knownKeysAt(schema, issue.path);
      const prefix = issue.path.length > 0 ? `${issue.path.join('.')}.` : '';
      return issue.keys.map((key) => ({
        field: `${prefix}${key}`,
        message: describeUnknownKey(key, known),
      }));
    }
    return [{ field: issue.path.join('.') || '(根)', message: issue.message }];
  });

  throw new CoagentError(
    'invalid_request',
    `${file} 不合法 —— ${issues.map((i) => `${i.field}: ${i.message}`).join('；')}`,
    { details: { file, issues } },
  );
}

/** 成员名单的跨字段校验（schema 管不到的那些）。 */
export function assertMembersConsistent(
  members: readonly { name: string; role: TeamMemberRole; mcpServers?: readonly { name: string }[] }[],
  file: string,
): void {
  const seen = new Set<string>();
  for (const member of members) {
    const name = assertMemberName(member.name);
    if (seen.has(name)) {
      throw new CoagentError(
        'invalid_request',
        `${file} 里成员名 "${name}" 重复。成员名要唯一——它同时是身份提示词文件名与实例化后的 Agent 名。`,
        { details: { file, member: name } },
      );
    }
    seen.add(name);
    for (const server of member.mcpServers ?? []) {
      if (server.name === RESERVED_MCP_SERVER_NAME) {
        throw new CoagentError(
          'invalid_request',
          `${file} 里成员 "${name}" 声明了名叫 ${RESERVED_MCP_SERVER_NAME} 的 MCP server，` +
            '这个名字被内核工具面占用了（它是 Agent 改变平台状态的唯一通道）。请换一个名字。',
          { details: { file, member: name, server: server.name } },
        );
      }
    }
  }
  // 一个团队最多一个 Leader：SPEC §5 的三层结构里 Leader 是团队内的唯一拆解者，
  // 两个 Leader 各维护一份 plan.md 就是 AgentTeams "两个权威" 那类漂移的翻版。
  const leaders = members.filter((m) => m.role === 'leader').map((m) => m.name);
  if (leaders.length > 1) {
    throw new CoagentError(
      'invalid_request',
      `${file} 里有 ${leaders.length} 个 leader（${leaders.join('、')}）。一个团队只能有一个 Leader——` +
        '两个 Leader 会各维护一份 plan.md，谁验收谁的活就没有单一答案了（SPEC §5）。',
      { details: { file, leaders } },
    );
  }
}
