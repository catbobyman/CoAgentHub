import type { Express, Request, Response } from 'express';
import { z } from 'zod';
import { CoagentError } from '../../shared/errors.js';
import { ACTOR_HUMAN } from '../events/types.js';
import type { TeamAssetService } from '../teams/service.js';
import type { AgentRecord } from '../agents/types.js';
import type { TeamAsset, TeamMemberAsset } from '../teams/types.js';
import { isFullyQualifiedAbsolutePath } from '../teams/paths.js';
import { parseOrThrow } from './schemas.js';

/**
 * 团队资产的 REST 面（05 号票；SPEC §13：CLI 与 GUI 共享同一套 Kernel API）。
 *
 * ## 这里没有"整体改写团队"的端点
 *
 * 团队是**文件资产**，文件是真相（票上第 1 条）。想改标题、换厂商、改身份提示词，
 * 正确的动作是**打开文件改**——GUI 编辑器写的也是这些文件（SPEC §9.1）。
 * 给一个 `PUT /api/teams/:name` 就等于造出第二个权威：一次 PUT 会把用户手写的注释、
 * 自己加的字段、prompts/ 里的排版全部抹平，而人看不出是谁抹的。
 *
 * 只有两件事经 REST 做：**建团队目录骨架**与**成员名单的增删**。它们要动的是
 * "有哪些成员"这份内核也要读的名单，而且要留审计事件（谁加的、什么时候）。
 * 增删也刻意是逐个的（与协作空间成员同款理由）：一次"名单改成这样"回答不了
 * "是谁把某个成员去掉的"。
 *
 * ## schema 为什么定义在本文件里而不是 schemas.ts
 *
 * 本票被要求把 `api/server.ts` 的改动压到最小（另有并行票在改那个文件的中间件），
 * 于是团队这一组的路由与校验都收在一个新文件里，只在 server.ts 留一行注册。
 * 纪律不变：**全部 strictObject，未知字段与未知查询参数一律报错**（见 schemas.ts 顶部）。
 */

export interface TeamRoutesOptions {
  teamService: TeamAssetService;
  wrap: (handler: (req: Request, res: Response) => Promise<void> | void) => any;
}

const memberInputSchema = z.strictObject({
  name: z.string().min(1).max(64),
  role: z.enum(['leader', 'worker']).optional(),
  vendor: z.enum(['claude-code', 'codex', 'kimi']).optional(),
  model: z.string().min(1).max(200).nullish(),
  description: z.string().max(2000).nullish(),
});

const createTeamSchema = z.strictObject({
  name: z.string().min(1).max(64),
  title: z.string().min(1).max(200).nullish(),
  description: z.string().max(20_000).nullish(),
  members: z.array(memberInputSchema).max(50).optional(),
  repos: z
    .array(
      z.strictObject({
        name: z.string().min(1).max(120),
        path: z.string().min(1).max(4096),
        description: z.string().max(2000).nullish(),
      }),
    )
    .max(200)
    .optional(),
  actor: z.string().min(1).max(200).optional(),
});

const addMemberSchema = memberInputSchema.extend({
  actor: z.string().min(1).max(200).optional(),
});

const removeMemberSchema = z.strictObject({
  actor: z.string().min(1).max(200).optional(),
});

const instantiateSchema = z.strictObject({
  member: z.string().min(1).max(64),
  name: z.string().min(1).max(100).optional(),
  /**
   * 实例的会话锚点。原样进 `agents.create`，在 supervisor.ts 的 `path.resolve(input.cwd)`
   * 处定型并落库——而 **Agent 的 cwd 没有任何更新通道**（K1）。所以一个借了守护进程
   * 状态才解析得出的路径不是"这次调用错了"，是"这个 Agent 从此每次 resume 都回错地方，
   * 且不报错"。校验只能在这里，落库之后没有第二次机会。
   *
   * ## 为什么是 `isFullyQualifiedAbsolutePath` 而不是 `path.isAbsolute`
   *
   * 同类字段有两档判据：`createAgentSchema.cwd`（schemas.ts）用 `path.isAbsolute`，
   * `startWorkSchema.cwd` 用这个更严的。这里取严的那一档，三条理由：
   *
   * 1. **弱的那一档挡不住本字段要挡的东西。** Node 在 Windows 上把 `\repo` / `/repo`
   *    也判为 absolute，但它们仍继承守护进程的**当前驱动器**（paths.ts:4-8）。
   *    要修的隐患就是"解析基准是守护进程自己的状态"，用 `path.isAbsolute` 等于
   *    只堵了 `./repo` 这一半，另一半原样漏过去且症状完全相同。
   * 2. **团队域的其余路径字段全是这一档**：team.yaml / repos.yaml 里的仓库路径
   *    （teams/store.ts、repos/store.ts）都按完整绝对路径收。实例化的 cwd 通常就是
   *    其中某个仓库目录，同一条路径写在 yaml 里被拒、走 REST 却被收，是自相矛盾。
   * 3. GUI 的前置校验（gui/src/teams/team-actions.ts 的 `isAbsoluteCwd`）也是这一档，
   *    内核不该比自己的闸门还松——那样"闸门放行的都合法"就不再成立。
   *
   * `createAgentSchema.cwd` 仍是弱档，是它自己的历史，不是本字段该向下看齐的理由；
   * 要统一也是把那边收严，别把这边放松。
   */
  cwd: z
    .string()
    .min(1)
    .max(4096)
    .refine(
      (value) => isFullyQualifiedAbsolutePath(value),
      'cwd 必须是完整绝对路径（Windows 请写驱动器或 UNC）——它是这个实例的会话锚点，' +
        '相对路径会按守护进程的目录解析后永久落库，之后每次 resume 都回错地方且不报错',
    ),
  projectId: z.string().min(1).max(128).nullish(),
  actor: z.string().min(1).max(200).optional(),
  autoStart: z.boolean().optional(),
});

const postChannelMessageSchema = z
  .strictObject({
    text: z.string().min(1).max(100_000),
    mention: z.string().min(1).max(200).optional().describe('团队实例成员的 id 或名称'),
    coordinator: z
      .boolean()
      .optional()
      .describe('解析团队 Leader；无 Leader 回落 Workspace Manager（Manager 不受成员限制）'),
    projectId: z.string().min(1).max(128).nullish(),
    idempotencyKey: z.string().min(1).max(200).nullish(),
    actor: z.string().min(1).max(200).optional(),
  })
  .superRefine((input, ctx) => {
    if (input.mention !== undefined && input.coordinator === true) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['coordinator'],
        message: 'mention 与 coordinator 是互斥的频道档位，不能同时提供',
      });
    }
  });

/** Agent 的精简投影：团队视图只需要"是谁、什么状态"，不该把凭据之类的东西带出来。 */
const agentView = (agent: AgentRecord): Record<string, unknown> => ({
  id: agent.id,
  name: agent.name,
  vendor: agent.vendor,
  role: agent.role,
  state: agent.state,
  cwd: agent.cwd,
});

/**
 * 成员投影。
 *
 * `includePrompt` 决定带不带身份提示词全文：列表不带（几个团队 × 每人几 KB
 * 会把一次 `team list` 撑成几十 KB），详情带（`team show` 与 GUI 编辑器要看它）。
 * 不带的时候给 `promptChars` —— 让"这个成员的身份是不是空的"仍然看得出来。
 */
const memberView = (
  member: TeamMemberAsset,
  instances: AgentRecord[],
  includePrompt: boolean,
): Record<string, unknown> => ({
  name: member.name,
  role: member.role,
  vendor: member.vendor,
  model: member.model,
  promptFile: member.promptFile,
  promptChars: member.identityPrompt.length,
  ...(includePrompt ? { identityPrompt: member.identityPrompt } : {}),
  description: member.description,
  mcpServers: member.mcpServers,
  instances: instances.map(agentView),
});

const teamView = (
  team: TeamAsset,
  roster: Array<{ member: TeamMemberAsset; instances: AgentRecord[] }>,
  unmatched: AgentRecord[],
  includePrompt: boolean,
): Record<string, unknown> => ({
  name: team.name,
  title: team.title,
  description: team.description,
  dir: team.dir,
  files: team.files,
  members: roster.map((entry) => memberView(entry.member, entry.instances, includePrompt)),
  memberCount: team.members.length,
  repos: team.repos,
  // 对不上任何成员位的 Agent 也要露出来：藏起来的症状是"团队里明明有三个 Agent
  // 在烧额度，show 只看到两个"
  unmatchedInstances: unmatched.map(agentView),
});

export function registerTeamRoutes(app: Express, options: TeamRoutesOptions): void {
  const { teamService, wrap } = options;

  app.get(
    '/api/teams',
    wrap(async (req: Request, res: Response) => {
      parseOrThrow(z.strictObject({}), req.query, '团队查询');
      const { teams, broken } = await teamService.list();
      const views = [];
      for (const team of teams) {
        const roster = await teamService.roster(team.name);
        views.push(teamView(team, roster.members, roster.unmatched, false));
      }
      // broken 与 teams 并列返回，不合并、不省略：读不进来的团队必须能被看见，
      // 否则症状是"我明明建了这个团队，list 里没有"而人不知道哪一行写错了。
      res.json({ teams: views, broken, count: views.length });
    }),
  );

  app.post(
    '/api/teams',
    wrap(async (req: Request, res: Response) => {
      const input = parseOrThrow(createTeamSchema, req.body ?? {}, '建团队');
      const team = await teamService.create({
        name: input.name,
        title: input.title ?? null,
        description: input.description ?? null,
        ...(input.members !== undefined ? { members: input.members } : {}),
        ...(input.repos !== undefined ? { repos: input.repos } : {}),
        actor: input.actor ?? ACTOR_HUMAN,
      });
      const roster = await teamService.roster(team.name);
      res.status(201).json(teamView(team, roster.members, roster.unmatched, true));
    }),
  );

  app.get(
    '/api/teams/:name',
    wrap(async (req: Request, res: Response) => {
      parseOrThrow(z.strictObject({}), req.query, '团队详情查询');
      const roster = await teamService.roster(String(req.params.name));
      res.json(teamView(roster.team, roster.members, roster.unmatched, true));
    }),
  );

  app.post(
    '/api/teams/:name/messages',
    wrap(async (req: Request, res: Response) => {
      const input = parseOrThrow(postChannelMessageSchema, req.body ?? {}, '团队频道发言');
      const posted = await teamService.postHumanChannelMessage({
        team: String(req.params.name),
        text: input.text,
        ...(input.mention !== undefined ? { mention: input.mention } : {}),
        ...(input.coordinator !== undefined ? { coordinator: input.coordinator } : {}),
        projectId: input.projectId ?? null,
        ...(input.idempotencyKey ? { idempotencyKey: input.idempotencyKey } : {}),
        ...(input.actor !== undefined ? { actor: input.actor } : {}),
      });
      res.status(202).json({
        team: posted.team,
        eventId: posted.event.id,
        mode: posted.mode,
        deliveredTo: posted.deliveredTo,
        undelivered: posted.undelivered,
        ...(posted.recipient !== undefined ? { recipient: posted.recipient } : {}),
        ...(posted.resolution !== undefined ? { resolution: posted.resolution } : {}),
      });
    }),
  );

  app.post(
    '/api/teams/:name/members',
    wrap(async (req: Request, res: Response) => {
      const input = parseOrThrow(addMemberSchema, req.body ?? {}, '加成员');
      const result = await teamService.addMember({
        team: String(req.params.name),
        member: input.name,
        ...(input.role !== undefined ? { role: input.role } : {}),
        ...(input.vendor !== undefined ? { vendor: input.vendor } : {}),
        model: input.model ?? null,
        description: input.description ?? null,
        actor: input.actor ?? ACTOR_HUMAN,
      });
      const roster = await teamService.roster(result.team.name);
      res.status(201).json({
        team: teamView(result.team, roster.members, roster.unmatched, false),
        member: memberView(result.member, [], true),
        // 骨架提示词是新写的还是本来就有，调用方要能分辨：本来就有意味着这次没动它
        promptCreated: result.promptCreated,
      });
    }),
  );

  app.delete(
    '/api/teams/:name/members/:member',
    wrap(async (req: Request, res: Response) => {
      const input = parseOrThrow(
        removeMemberSchema,
        Object.keys(req.body ?? {}).length > 0 ? req.body : req.query,
        '移除成员',
      );
      const result = await teamService.removeMember({
        team: String(req.params.name),
        member: decodeURIComponent(String(req.params.member)),
        actor: input.actor ?? ACTOR_HUMAN,
      });
      const roster = await teamService.roster(result.team.name);
      res.json({
        team: teamView(result.team, roster.members, roster.unmatched, false),
        removed: result.removed.name,
        // 身份提示词文件保留（那是模板作者写的内容），已经起出来的实例也不动——
        // 两件事都必须说出来，否则人会以为移除成员顺带把 Agent 也收了
        promptFileKept: result.promptFileKept,
        liveInstances: result.instances.map(agentView),
      });
    }),
  );

  /** 人这一侧的"按模板实例化"。Agent 那一侧是 Manager 的 `spawn_worker`，同一个领域方法。 */
  app.post(
    '/api/teams/:name/instantiate',
    wrap(async (req: Request, res: Response) => {
      const input = parseOrThrow(instantiateSchema, req.body ?? {}, '按模板实例化');
      const result = await teamService.instantiate({
        team: String(req.params.name),
        member: input.member,
        ...(input.name !== undefined ? { name: input.name } : {}),
        cwd: input.cwd,
        projectId: input.projectId ?? null,
        actor: input.actor ?? ACTOR_HUMAN,
        ...(input.autoStart !== undefined ? { autoStart: input.autoStart } : {}),
      });
      res.status(201).json({
        agent: agentView(result.agent),
        team: result.team.name,
        member: result.member.name,
        promptFile: result.member.promptFile,
      });
    }),
  );

  /**
   * 显式挡住"整体改写团队"的意图，而不是让它落到兜底的 404。
   *
   * 404「未知接口」读起来像"这个功能还没做"，于是下一个人就会去把它做出来——
   * 而那恰恰会造出第二个权威（同 space-routes.ts 的同款处置）。
   */
  for (const method of ['patch', 'put'] as const) {
    app[method]('/api/teams/:name', () => {
      throw new CoagentError(
        'invalid_request',
        '团队不支持经 API 整体改写：团队是文件资产，文件才是真相。' +
          '标题、厂商、模型、身份提示词请直接改 `~/.coagenthub/teams/<名字>/` 下的 team.yaml 与 prompts/，' +
          '改完下一次拉起 Agent 就生效。成员增删用 `POST|DELETE /api/teams/:name/members`（会留审计事件）。',
      );
    });
  }
}
