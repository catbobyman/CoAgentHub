import fs from 'node:fs';
import path from 'node:path';
import { CoagentError } from '../../shared/errors.js';
// 措辞唯一实现（起 Leader 的三条路共用同一句话，见 agents/types.ts 的说明）
import { teamLeaderConflict, wakesOnMessage } from '../agents/types.js';
import type { AgentRecord, CreateAgentInput, ListAgentsFilter } from '../agents/types.js';
import type { EventLog } from '../events/event-log.js';
import { IdempotencyGuard, SerialChains } from '../events/idempotency.js';
import { ACTOR_HUMAN, isHumanActor, type KernelEvent } from '../events/types.js';
import { TEAM_EVENT_TYPES } from './events.js';
import { canonicalPathContains, isFullyQualifiedAbsolutePath } from './paths.js';
import { assertMemberName, assertTeamName, type TeamYamlDoc } from './schema.js';
import {
  createTeamDir,
  defaultPromptFile,
  loadAllTeamAssets,
  loadAllTeamRepositoryAssets,
  loadTeamAsset,
  writePromptIfAbsent,
  writeTeamYaml,
} from './store.js';
import type {
  BrokenTeamAsset,
  TeamAsset,
  TeamAssetLookup,
  TeamMemberAsset,
  TeamMemberRole,
  TeamRepositoryResolution,
  WorkspaceRepoLookup,
} from './types.js';

/**
 * 团队资产领域服务（05 号票；SPEC §5、§9）。
 *
 * ## 它是"按模板实例化"的唯一入口
 *
 * 项目纪律："状态机迁移入口只有两类——领域服务方法，及经它的 MCP 工具与 REST 路由"。
 * 建 Agent 是一次状态机迁移，所以模板 → Agent 这条路只有 {@link TeamAssetService.instantiate}
 * 一处实现，Manager 的 `spawn_worker`（带 team/member 参数）与 REST 都落在它上面。
 * 抄第二份的话，"实例化时该注入哪一份身份提示词"会在两处慢慢分叉，而症状是
 * 某条路起出来的 Worker 行为退化成通用 Worker，且不报错。
 *
 * ## 没有"创建团队"的 MCP 工具，这是分权的一部分
 *
 * SPEC §5：Manager **可从既有模板自主实例化/休眠 Worker；创建新模板、新团队必须经
 * `request_human` 向你申请**。所以本服务的 `create` / `addMember` / `removeMember`
 * 只挂在人的入口（CLI / REST）上，Agent 的工具面里压根不注册——
 * 分权靠"没注册"，不靠"调了再拒"（见 mcp/tools.ts）。
 */

/** 团队域能对 Agent 做的事。刻意窄：建、列、频道定向投递；碰不到状态机迁移。 */
export interface TeamAgentPort {
  create(input: CreateAgentInput): Promise<AgentRecord>;
  list(filter: ListAgentsFilter): Promise<AgentRecord[]>;
  /** 走监督者既有的消息/唤醒链，不在团队域另造进程控制路径。 */
  send?(
    idOrName: string,
    message: { text: string; actor?: string; sourceEvent?: KernelEvent },
  ): Promise<AgentRecord | unknown>;
  /**
   * 这个团队里**活着的** Leader（SPEC §5：一个团队一个 Leader）。
   *
   * 单独一个方法而不是让团队域拿 `list` 的结果自己过滤，是因为"什么算活着"
   * 必须与迁移 009 那条唯一索引的 WHERE 子句同源。写在两处的话，团队域这一侧
   * 与数据库那一侧对"error 态算不算活着"迟早有不同看法，而症状只在运行时出现。
   */
  liveLeaders(teamId: string): Promise<AgentRecord[]>;
}

export interface TeamServiceOptions {
  /** 团队目录根：~/.coagenthub/teams（DataPaths.teams） */
  teamsRoot: string;
  eventLog: EventLog;
  agents: TeamAgentPort;
  /**
   * Workspace 仓库注册表接缝（07 号票，设计 07 §五结论 2/3）。
   *
   * **惰性取值**：每次用到现读一份——注册表是文件资产，手改即生效；装配时读一份
   * 存起来会悄悄过期。daemon 侧装配 `() => loadWorkspaceRepoRegistry(paths.reposFile)`。
   *
   * 缺省 = 未装配，行为如实而不静默降级（与 agents/supervisor.ts 的 paths 同款模式：
   * 可选装配，缺了在需要时响）：name-only 管辖条目走到解析时由装载层
   * （store.ts 的 loadRepos）报"装配缺口"；路由的"已注册但无团队管辖"中间态
   * 退化为通用"未命中"措辞（registeredRepo 为 undefined，见 {@link RepositoryRouteResolution}）。
   */
  workspaceRepos?: () => WorkspaceRepoRouteRegistry;
  onLog?: (message: string) => void;
}

export interface PostHumanChannelMessageInput {
  team: string;
  text: string;
  mention?: string;
  coordinator?: boolean;
  projectId?: string | null;
  actor?: string;
  idempotencyKey?: string | null;
}

export interface PostHumanChannelMessageResult {
  event: KernelEvent;
  team: string;
  mode: 'publish' | 'mention' | 'coordinator';
  deliveredTo: string[];
  undelivered: Array<{ agentId: string; reason: string }>;
  recipient?: string;
  resolution?: 'team_leader' | 'team_has_no_leader_fallback_manager';
}

type ChannelDeliveryPlan =
  | { mode: 'publish' }
  | { mode: 'mention'; requested: string; target?: AgentRecord }
  | {
      mode: 'coordinator';
      target?: AgentRecord;
      resolution: 'team_leader' | 'team_has_no_leader_fallback_manager';
    };

interface ChannelDeliveryOutcome {
  deliveredTo?: string[];
  undelivered?: Array<{ agentId: string; reason: string }>;
}

/**
 * TeamAssetService 对 Workspace 注册表的全部要求：按名查询（团队 name-only 条目的
 * 路径解析）+ 条目清单（路由的"已注册但无团队管辖"中间态判定）。
 *
 * repos 域的 WorkspaceRepoRegistry 结构上天然满足它；teams 不 import repos 的
 * 存储细节，依赖方向保持 repos → teams 一条（设计 07 §五）。
 */
export interface WorkspaceRepoRouteRegistry extends WorkspaceRepoLookup {
  readonly repos: ReadonlyArray<{ name: string; path: string }>;
}

/**
 * {@link TeamAssetService.resolveRepositoryRoute} 的完整返回：在接口形状
 * （{@link TeamRepositoryResolution}）上多加注册表中间态，供 do 路由区分
 * "已注册但无团队管辖"与"不在任何注册仓库内"（设计 07 §九四档的中间两档）。
 */
export interface RepositoryRouteResolution extends TeamRepositoryResolution {
  /**
   * 调用目录命中的最深注册仓库（嵌套注册取最长匹配，与团队管辖同一份包含判据）。
   * 对象 = 在已注册仓库内；null = 装配了注册表、但不在任何注册仓库内；
   * undefined = 本次未装配注册表，两种情形无法区分，理由文案如实退化为通用"未命中"。
   */
  registeredRepo?: { name: string; path: string } | null;
}

export interface TeamListResult {
  teams: TeamAsset[];
  /** 读不进来的团队目录，原样报出来而不是跳过 */
  broken: BrokenTeamAsset[];
}

export interface CreateTeamRequest {
  name: string;
  title?: string | null;
  description?: string | null;
  members?: ReadonlyArray<{
    name: string;
    role?: TeamMemberRole;
    vendor?: 'claude-code' | 'codex' | 'kimi';
    model?: string | null;
    description?: string | null;
  }>;
  repos?: ReadonlyArray<{ name: string; path: string; description?: string | null }>;
  actor?: string;
}

export interface InstantiateRequest {
  team: string;
  member: string;
  /** Agent 名，省略则用 `<团队>-<成员>` */
  name?: string;
  /**
   * 工作目录（绝对路径）。**省略 = 由监督者分配 per-Agent 平台家目录**
   * （07 号票路线 C，推荐）——本服务不猜 cwd，只原样穿透给 Agent 域。
   * 人的入口（REST / CLI）仍要求显式给，不给由那一层的 schema 拦。
   */
  cwd?: string;
  projectId?: string | null;
  actor?: string;
  autoStart?: boolean;
}

export interface InstantiateResult {
  agent: AgentRecord;
  team: TeamAsset;
  member: TeamMemberAsset;
}

const STUB_PROMPT = (team: string, member: string): string =>
  [
    `# 你是「${team}」团队的 ${member}`,
    '',
    '（这是骨架，请把它改成真正的身份提示词——三层提示词的第二层：**你是谁、擅长什么、什么风格**。）',
    '',
    '## 专长',
    '',
    '- ',
    '',
    '## 风格',
    '',
    '- ',
    '',
    '> 平台协议层（任务纪律、验收流、消息规矩、工具边界）由内核出厂注入，这里不用写。',
    '> 团队拓扑、频道、成员名单、当前任务由内核在拉起进程时注入，这里也不用写。',
    '',
  ].join('\n');

export class TeamAssetService implements TeamAssetLookup {
  private readonly idempotency: IdempotencyGuard;
  private readonly channelMessageChains = new SerialChains();

  constructor(private readonly options: TeamServiceOptions) {
    this.idempotency = new IdempotencyGuard(options.eventLog);
  }

  get teamsRoot(): string {
    return this.options.teamsRoot;
  }

  /** 全部团队。**每次现读文件**——文件是真相，手改即生效。 */
  async list(): Promise<TeamListResult> {
    return loadAllTeamAssets(this.options.teamsRoot, this.workspaceRegistryOrNull());
  }

  /** 一个团队，读不到就抛错。 */
  async require(name: string): Promise<TeamAsset> {
    return loadTeamAsset(this.options.teamsRoot, name, this.workspaceRegistryOrNull());
  }

  /**
   * 装配了注册表就现读一份；没装配返回 null。
   *
   * null ≠ "注册表是空的"：它意味着**这次装配没有注册表可查**。name-only 条目
   * 走到 loadRepos 时会如实报"装配缺口"，而不是被误当成"注册表里没有这个名字"。
   */
  private workspaceRegistryOrNull(): WorkspaceRepoRouteRegistry | null {
    return this.options.workspaceRepos?.() ?? null;
  }

  /** {@link TeamAssetLookup}：协作空间域用它验 `team:<name>` 成员真的存在。 */
  async requireTeamName(name: string): Promise<string> {
    return (await this.require(name)).name;
  }

  /**
   * 当前目录 → 管辖团队（SPEC §13）。
   *
   * 这里用路径边界而不是字符串前缀：`C:\shop-old` 不能命中 `C:\shop`。调用 cwd
   * 必须存在且严格 realpath；登记根只在尚未 clone（ENOENT）时保留 resolve 后的
   * 词法路径。已存在路径经 realpath 统一链接别名，同时保留文件系统实际 casing。
   *
   * 装配了 Workspace 注册表时，未命中管辖的分支还会回答"在不在某个**注册**仓库内"
   * （{@link RepositoryRouteResolution.registeredRepo}）——do 路由靠它区分
   * "已注册但无团队管辖"与"不在任何注册仓库内"（设计 07 §九四档的中间两档）。
   */
  async resolveRepositoryRoute(directory: string): Promise<RepositoryRouteResolution> {
    if (!isFullyQualifiedAbsolutePath(directory)) {
      throw new CoagentError(
        'invalid_request',
        `仓库路由的调用目录必须是完整绝对路径，实得「${directory}」。` +
          '相对路径会落到 daemon 自己的 cwd；Windows 的根相对路径还会继承 daemon 当前驱动器。' +
          '请传完整驱动器路径或 UNC 路径。',
        { details: { directory } },
      );
    }

    const displayDirectory = path.resolve(directory);
    const canonicalDirectory = canonicalInvocationDirectory(displayDirectory);
    const workspace = this.workspaceRegistryOrNull();
    const { broken } = await this.list();
    const repositories = loadAllTeamRepositoryAssets(this.options.teamsRoot, workspace);
    if (repositories.broken.length > 0) {
      throw new CoagentError(
        'precondition_failed',
        '无法可靠完成仓库团队路由：以下团队的 repos.yaml 读取或校验失败：' +
          repositories.broken
            .map((team) => `${team.name}（${team.message}）`)
            .join('、') +
          '。修正这些注册表后重试；内核不会在候选集不完整时猜一个团队。',
        {
          details: {
            directory: displayDirectory,
            unreadableRepositoryTeams: repositories.broken,
          },
        },
      );
    }
    const candidates = repositories.teams.flatMap((team) =>
      team.repos.flatMap((repo) => {
        const canonicalRoot = canonicalRepositoryPath(repo.path, {
          teamName: team.name,
          repositoryName: repo.name,
        });
        return canonicalPathContains(canonicalRoot, canonicalDirectory)
          ? [{
              teamName: team.name,
              repositoryName: repo.name,
              repositoryPath: repo.path,
              canonicalRoot,
            }]
          : [];
      }),
    );

    if (candidates.length === 0) {
      return {
        directory: displayDirectory,
        match: null,
        unreadableTeams: broken,
        // 未装配注册表时留 undefined：两种"没命中"无法区分，理由文案如实用通用措辞
        registeredRepo:
          workspace === null ? undefined : deepestRegisteredRepo(workspace, canonicalDirectory),
      };
    }

    // monorepo 根与更深的 service 根同时登记时，最具体的那个才是管辖边界。
    const deepestLength = Math.max(...candidates.map((candidate) => candidate.canonicalRoot.length));
    const deepest = candidates.filter((candidate) => candidate.canonicalRoot.length === deepestLength);
    const teamNames = [...new Set(deepest.map((candidate) => candidate.teamName))].sort();
    if (teamNames.length > 1) {
      throw new CoagentError(
        'conflict',
        `当前目录「${displayDirectory}」在同一最深仓库根上同时命中多个团队：` +
          `${teamNames.join('、')}。内核不会按目录顺序猜选；请用 --team 明确指定，` +
          '并修正重复的 repos.yaml 登记。',
        {
          details: {
            directory: displayDirectory,
            candidates: deepest.map(({ canonicalRoot: _canonicalRoot, ...candidate }) => candidate),
          },
        },
      );
    }

    const unavailableTeam = broken.find((team) => team.name === teamNames[0]);
    if (unavailableTeam !== undefined) {
      throw new CoagentError(
        'precondition_failed',
        `当前目录应由团队「${unavailableTeam.name}」管辖，其 repos.yaml 可读且是最深登记，` +
          `但该团队配置本身已损坏：${unavailableTeam.message}。` +
          '请修正团队资产后重试；内核不会退回较浅仓库的其他团队。',
        {
          details: {
            directory: displayDirectory,
            team: unavailableTeam,
            candidates: deepest.map(({ canonicalRoot: _canonicalRoot, ...candidate }) => candidate),
          },
        },
      );
    }

    // 同一团队可以给同一路径保留多个便利名称；团队归属没有歧义时按名称稳定选一个
    // 仅用于展示，绝不影响实际路由目标。
    const selected = [...deepest].sort((a, b) =>
      a.repositoryName.localeCompare(b.repositoryName, 'zh-CN'),
    )[0]!;
    return {
      directory: displayDirectory,
      match: {
        teamName: selected.teamName,
        repositoryName: selected.repositoryName,
        repositoryPath: selected.repositoryPath,
      },
      unreadableTeams: broken,
    };
  }

  /** 团队里已经实例化出来的 Agent（动态层的成员名单要它，`team show` 也要）。 */
  async instances(teamName: string): Promise<AgentRecord[]> {
    return this.options.agents.list({ teamId: assertTeamName(teamName) });
  }

  /**
   * 成员位 → 已实例化的 Agent。动态层与 `team show` 共用这一份对应关系。
   *
   * ## 对应关系怎么建立，以及为什么会有 `unmatched`
   *
   * 实例化时 Agent 名默认是 `<团队>-<成员>`，多起几个同类的可以叫
   * `<团队>-<成员>-2`。对应关系就按这个前缀建立（按成员名**从长到短**匹配，
   * 于是 `dev` 与 `dev-backend` 两个成员并存时不会认错）。
   *
   * 但 Manager 可以给实例任意起名，人也能直接 `coagent agent create --team`。
   * 那些对不上任何成员位的 Agent 落进 `unmatched` 并**照样展示出来**——
   * 悄悄不显示的症状是"团队里明明有三个 Agent 在烧额度，`team show` 只看到两个"。
   */
  async roster(teamName: string): Promise<{
    team: TeamAsset;
    members: Array<{ member: TeamMemberAsset; instances: AgentRecord[] }>;
    unmatched: AgentRecord[];
  }> {
    const team = await this.require(teamName);
    const agents = await this.instances(team.name);
    const claimed = new Set<string>();
    // 长名字优先：成员 dev 与 dev-backend 并存时，Agent「t-dev-backend」该归后者
    const byLongestName = [...team.members].sort((a, b) => b.name.length - a.name.length);
    const matched = new Map<string, AgentRecord[]>();
    for (const member of byLongestName) {
      const prefix = defaultAgentName(team.name, member.name);
      const mine = agents.filter(
        (agent) =>
          !claimed.has(agent.id) && (agent.name === prefix || agent.name.startsWith(`${prefix}-`)),
      );
      for (const agent of mine) claimed.add(agent.id);
      matched.set(member.name, mine);
    }
    return {
      team,
      // 输出顺序跟着 team.yaml 的名单走，不跟着上面那个排序走
      members: team.members.map((member) => ({
        member,
        instances: matched.get(member.name) ?? [],
      })),
      unmatched: agents.filter((agent) => !claimed.has(agent.id)),
    };
  }

  /**
   * 这个 Agent 是按哪个模板成员起出来的（没有就是 null）。
   *
   * 拉进程时要用它取模板声明的额外 MCP 工具（SPEC §9.3：可选 MCP 工具）。
   * **每次都现读文件**，与别处同理：人改了 team.yaml 的 mcpServers，
   * 下一次拉起这个 Agent 就该生效。
   */
  async memberOfAgent(agent: {
    id: string;
    teamId: string | null;
  }): Promise<TeamMemberAsset | null> {
    if (agent.teamId === null || agent.teamId.trim() === '') return null;
    const roster = await this.roster(agent.teamId);
    const entry = roster.members.find((item) =>
      item.instances.some((instance) => instance.id === agent.id),
    );
    return entry?.member ?? null;
  }

  async summary(): Promise<{ total: number; broken: number; members: number }> {
    const { teams, broken } = await this.list();
    return {
      total: teams.length,
      broken: broken.length,
      members: teams.reduce((sum, team) => sum + team.members.length, 0),
    };
  }

  /** 人在团队频道发布消息；默认档只是公告，不产生任何 Agent 投递副作用。 */
  async postHumanChannelMessage(
    input: PostHumanChannelMessageInput,
  ): Promise<PostHumanChannelMessageResult> {
    const actor = input.actor ?? ACTOR_HUMAN;
    const teamName = assertTeamName(input.team);
    return this.channelMessageChains.run(teamName, () =>
      this.idempotency.run(
        'post_human_team_channel_message',
        {
          callerId: actor,
          subjectId: teamName,
          key: input.idempotencyKey ?? null,
        },
        () => this.doPostHumanChannelMessage(input),
      ),
    );
  }

  private async doPostHumanChannelMessage(
    input: PostHumanChannelMessageInput,
  ): Promise<PostHumanChannelMessageResult> {
    const actor = input.actor ?? ACTOR_HUMAN;
    if (!isHumanActor(actor)) {
      throw new CoagentError(
        'invalid_request',
        `这条通道只给人用（当前 actor 是 "${actor}"）。` +
          'Agent 往线程说话请用 `send_message`（kind: inform / request / escalate）。',
        { details: { actor, team: input.team } },
      );
    }
    const team = await this.require(input.team);
    const plan = await this.resolveChannelDelivery(team.name, input);
    const event = await this.appendChannelMessage(team.name, actor, input, plan);
    if (plan.mode === 'publish') return channelMessageResult(event, team.name, plan);

    const target = plan.target;
    if (target === undefined) {
      const agentId = plan.mode === 'mention' ? plan.requested : 'coordinator';
      const reason =
        plan.mode === 'mention'
          ? `目标「${plan.requested}」不属于团队「${team.name}」的实例成员，未投递。`
          : `团队「${team.name}」没有可解析的协调者，未投递。`;
      return channelMessageResult(event, team.name, plan, {
        undelivered: [{ agentId, reason }],
      });
    }
    if (!wakesOnMessage(target.state)) {
      return channelMessageResult(event, team.name, plan, {
        undelivered: [
          {
            agentId: target.id,
            reason: `Agent「${target.name}」当前状态为 ${target.state}，消息不会唤醒它。`,
          },
        ],
      });
    }
    const send = this.options.agents.send;
    if (send === undefined) {
      return channelMessageResult(event, team.name, plan, {
        undelivered: [{ agentId: target.id, reason: '团队频道消息投递端口未装配，未投递。' }],
      });
    }
    try {
      await send.call(this.options.agents, target.id, {
        actor,
        text: renderHumanChannelMention(team.name, input.text, plan.mode === 'coordinator'),
        sourceEvent: event,
      });
    } catch (error) {
      return channelMessageResult(event, team.name, plan, {
        undelivered: [
          { agentId: target.id, reason: error instanceof Error ? error.message : String(error) },
        ],
      });
    }
    return channelMessageResult(event, team.name, plan, { deliveredTo: [target.id] });
  }

  private async resolveChannelDelivery(
    teamName: string,
    input: PostHumanChannelMessageInput,
  ): Promise<ChannelDeliveryPlan> {
    if (input.coordinator === true) {
      const leader = (await this.options.agents.liveLeaders(teamName))[0];
      if (leader !== undefined) {
        return { mode: 'coordinator', target: leader, resolution: 'team_leader' };
      }
      // Manager 是 Workspace 协调者，不是团队成员；协调者档刻意豁免 mention 的成员限制。
      return {
        mode: 'coordinator',
        target: (await this.options.agents.list({ role: 'manager' }))[0],
        resolution: 'team_has_no_leader_fallback_manager',
      };
    }
    if (input.mention === undefined) return { mode: 'publish' };
    return {
      mode: 'mention',
      requested: input.mention,
      target: (await this.options.agents.list({ teamId: teamName })).find(
        (agent) => agent.id === input.mention || agent.name === input.mention,
      ),
    };
  }

  private appendChannelMessage(
    teamName: string,
    actor: string,
    input: PostHumanChannelMessageInput,
    plan: ChannelDeliveryPlan,
  ): Promise<KernelEvent> {
    const target = plan.mode === 'publish' ? undefined : plan.target;
    const payload =
      plan.mode === 'coordinator'
        ? {
            text: input.text,
            mention: target?.id ?? null,
            coordinator: true,
            recipient: target?.id ?? null,
            resolution: plan.resolution,
          }
        : {
            text: input.text,
            mention: plan.mode === 'mention' ? plan.requested : null,
            ...(plan.mode === 'mention' ? { recipient: target?.id ?? null } : {}),
          };
    // 事件先落、投递在后：send 失败也不能让频道里的原话消失。
    return this.options.eventLog.append({
      type: TEAM_EVENT_TYPES.channelMessage,
      actor,
      teamId: teamName,
      projectId: input.projectId ?? null,
      payload,
    });
  }

  // -------------------------------------------------------------------------
  // 人的编排面（CLI / REST）。Agent 走不到这里——它必须 request_human。
  // -------------------------------------------------------------------------

  async create(request: CreateTeamRequest): Promise<TeamAsset> {
    const name = assertTeamName(request.name);
    const actor = request.actor ?? ACTOR_HUMAN;
    const members: TeamYamlDoc['members'] = (
      request.members !== undefined && request.members.length > 0
        ? request.members
        : [{ name: 'worker1', role: 'worker' as const }]
    ).map((member) => ({
      name: assertMemberName(member.name),
      role: member.role ?? 'worker',
      vendor: member.vendor ?? 'claude-code',
      ...(member.model !== undefined && member.model !== null ? { model: member.model } : {}),
      ...(member.description !== undefined && member.description !== null
        ? { description: member.description }
        : {}),
    }));

    const dir = createTeamDir(this.options.teamsRoot, {
      name,
      title: request.title ?? name,
      description: request.description ?? null,
      members,
      ...(request.repos !== undefined ? { repos: [...request.repos] } : {}),
      prompts: Object.fromEntries(members.map((m) => [m.name, STUB_PROMPT(name, m.name)])),
    });

    // 建完立刻读回来：写出去的文件必须自己读得进来。读不回来说明写入侧与校验侧
    // 对不上，那种不一致要在建团队这一刻炸掉，而不是等到第一次实例化。
    const asset = await this.require(name);
    await this.options.eventLog.append({
      type: TEAM_EVENT_TYPES.assetCreated,
      actor,
      teamId: name,
      payload: {
        team: name,
        dir,
        members: asset.members.map((m) => ({ name: m.name, role: m.role, vendor: m.vendor })),
      },
    });
    this.options.onLog?.(`团队「${name}」已建（${dir}）`);
    return asset;
  }

  async addMember(request: {
    team: string;
    member: string;
    role?: TeamMemberRole;
    vendor?: 'claude-code' | 'codex' | 'kimi';
    model?: string | null;
    description?: string | null;
    actor?: string;
  }): Promise<{ team: TeamAsset; member: TeamMemberAsset; promptCreated: boolean }> {
    const asset = await this.require(request.team);
    const memberName = assertMemberName(request.member);
    if (asset.members.some((m) => m.name === memberName)) {
      throw new CoagentError(
        'conflict',
        `团队「${asset.name}」里已经有成员 "${memberName}" 了。` +
          '要改它的厂商或身份提示词请直接改文件——team.yaml 与 prompts/ 是真相，手改即生效。',
        { details: { team: asset.name, member: memberName } },
      );
    }
    const role = request.role ?? 'worker';
    if (role === 'leader' && asset.members.some((m) => m.role === 'leader')) {
      throw new CoagentError(
        'conflict',
        `团队「${asset.name}」已经有 Leader（${asset.members.find((m) => m.role === 'leader')!.name}）了。` +
          '一个团队只能有一个 Leader（SPEC §5）——两个 Leader 会各维护一份 plan.md。',
        { details: { team: asset.name, member: memberName } },
      );
    }

    const promptCreated = writePromptIfAbsent(
      asset.dir,
      defaultPromptFile(memberName),
      STUB_PROMPT(asset.name, memberName),
    );
    writeTeamYaml(asset.dir, {
      name: asset.name,
      title: asset.title,
      description: asset.description,
      members: [
        ...asset.members.map(toYamlMember),
        {
          name: memberName,
          role,
          vendor: request.vendor ?? 'claude-code',
          ...(request.model !== undefined && request.model !== null ? { model: request.model } : {}),
          ...(request.description !== undefined && request.description !== null
            ? { description: request.description }
            : {}),
        },
      ],
    });

    const updated = await this.require(asset.name);
    const member = updated.members.find((m) => m.name === memberName)!;
    await this.options.eventLog.append({
      type: TEAM_EVENT_TYPES.memberAdded,
      actor: request.actor ?? ACTOR_HUMAN,
      teamId: updated.name,
      payload: {
        team: updated.name,
        member: member.name,
        role: member.role,
        vendor: member.vendor,
        promptFile: member.promptFile,
        promptCreated,
      },
    });
    return { team: updated, member, promptCreated };
  }

  async removeMember(request: {
    team: string;
    member: string;
    actor?: string;
  }): Promise<{ team: TeamAsset; removed: TeamMemberAsset; promptFileKept: string; instances: AgentRecord[] }> {
    const asset = await this.require(request.team);
    const memberName = assertMemberName(request.member);
    const removed = asset.members.find((m) => m.name === memberName);
    if (removed === undefined) {
      throw new CoagentError(
        'not_found',
        `团队「${asset.name}」里没有成员 "${memberName}"。现有成员：${asset.members.map((m) => m.name).join('、')}。`,
        { details: { team: asset.name, member: memberName } },
      );
    }
    if (asset.members.length === 1) {
      throw new CoagentError(
        'invalid_request',
        `"${memberName}" 是团队「${asset.name}」的最后一个成员，移掉之后 team.yaml 就没有成员名单了（schema 要求至少一个）。` +
          '要弃用整个团队请直接删掉目录 —— 那是你的文件，平台不替你删。',
        { details: { team: asset.name, member: memberName, dir: asset.dir } },
      );
    }

    // 已经按这个成员实例化出来的 Agent **不动**：它可能手上正有活，而"从名单里
    // 去掉一个模板成员"与"停掉一个在跑的进程"是两件事。如实返回让调用方说出来，
    // 否则人会以为移除成员顺带把 Agent 也收了。
    //
    // 认定"哪些实例属于这个成员位"必须复用 {@link TeamAssetService.roster} 那一套
    // 前缀匹配。早先这里是 `name === <团队>-<成员>` 精确匹配，于是同一成员位起的
    // 第二个实例（`<团队>-<成员>-2`）不会被算进来——警告整条消失，而人以为
    // 移除成员时平台已经替他检查过了。两处规则分叉正是这类静默的来源。
    //
    // **必须在改名单之前问**：改完之后这个成员位已经不在 team.yaml 里了，
    // roster 自然也就找不到它，实例会全部落进 unmatched，警告照样消失。
    const instances =
      (await this.roster(asset.name)).members.find((entry) => entry.member.name === memberName)
        ?.instances ?? [];

    writeTeamYaml(asset.dir, {
      name: asset.name,
      title: asset.title,
      description: asset.description,
      members: asset.members.filter((m) => m.name !== memberName).map(toYamlMember),
    });

    const updated = await this.require(asset.name);
    await this.options.eventLog.append({
      type: TEAM_EVENT_TYPES.memberRemoved,
      actor: request.actor ?? ACTOR_HUMAN,
      teamId: updated.name,
      payload: {
        team: updated.name,
        member: memberName,
        // 身份提示词文件保留：那是模板作者写的内容，内核不删用户的文字
        promptFileKept: removed.promptFile,
        liveInstances: instances.map((a) => ({ id: a.id, name: a.name, state: a.state })),
      },
    });
    return { team: updated, removed, promptFileKept: removed.promptFile, instances };
  }

  // -------------------------------------------------------------------------
  // 按模板实例化（Manager 自主，SPEC §5）
  // -------------------------------------------------------------------------

  /** 取成员规格，顺带把"这个成员现在能不能实例化"判掉。 */
  async requireMember(teamName: string, memberName: string): Promise<{
    team: TeamAsset;
    member: TeamMemberAsset;
  }> {
    const team = await this.require(teamName);
    const member = team.members.find((m) => m.name === memberName.trim());
    if (member === undefined) {
      throw new CoagentError(
        'not_found',
        `团队「${team.name}」里没有成员 "${memberName}"。可用成员：` +
          team.members.map((m) => `${m.name}（${m.role}/${m.vendor}）`).join('、'),
        { details: { team: team.name, member: memberName } },
      );
    }
    return { team, member };
  }

  /**
   * 按模板实例化一个成员。
   *
   * ## leader 档在 06 号票解锁
   *
   * 05 号票在这里显式拒绝过 `leader`，理由是平台协议层（SPEC §9.2 第一层）按角色
   * 出厂而那一份还不存在——放行等于起出一个拿着派单/验收工具、却没被告知
   * "任务目录归谁、哪些结果不许 accept、不越级是什么意思"的派单方。
   * 06 号票补上了 `LEADER_PROTOCOL_PROMPT`，那个前提消失了，所以这里放行。
   *
   * **Agent 那一侧仍然只有"按模板"这一条路**：Manager 的 `spawn_worker` 手写身份
   * 分支写死了 `role: 'worker'`，所以一个 Leader 必然带着团队资产里那份身份提示词
   * 出生——它是团队的组织结构，该跟团队一起被人看见、被 git 管起来。
   *
   * **人那一侧不受此限**：`POST /api/agents { role: "leader", teamId }` 与
   * `coagent agent create --role leader` 不经本服务，人可以手写身份起一个 Leader。
   * 这是 SPEC §5 的"人是最高协调者、拥有绕过 Manager 的直接确定性控制面"，不是漏。
   *
   * ## 一个团队只能有一个活着的 Leader，执法在数据库
   *
   * 真正的执法者是迁移 009 的唯一索引（`role='leader' AND state<>'disabled'`），
   * 因为起 Leader 有三条互不相交的路，其中"把停用的重新启用"这一条最阴——
   * 见那条迁移的注释。这里先查一次只为把冲突翻译成人话，与 Manager 单例同款；
   * 措辞复用 {@link teamLeaderConflict}，于是三条路上说的是同一句话。
   */
  async instantiate(request: InstantiateRequest): Promise<InstantiateResult> {
    const { team, member } = await this.requireMember(request.team, request.member);
    if (member.role === 'leader') await this.assertNoLiveLeader(team);

    const agentName = (request.name ?? defaultAgentName(team.name, member.name)).trim();
    const agent = await this.options.agents.create({
      name: agentName,
      vendor: member.vendor,
      // 省略时不在这里补默认值：per-Agent 家目录由监督者分配（07 号票路线 C）
      ...(request.cwd !== undefined ? { cwd: request.cwd } : {}),
      role: member.role,
      model: member.model,
      // 身份层就是模板里那份提示词（SPEC §9.2 第二层）。平台协议层由监督者按角色
      // 注入，动态层由监督者在拉进程时注入——三层的组装点只有一处（prompts/protocol.ts）。
      systemPrompt: member.identityPrompt,
      teamId: team.name,
      ...(request.projectId !== undefined ? { projectId: request.projectId } : {}),
      ...(request.autoStart !== undefined ? { autoStart: request.autoStart } : {}),
    });

    await this.options.eventLog.append({
      type: TEAM_EVENT_TYPES.memberInstantiated,
      actor: request.actor ?? ACTOR_HUMAN,
      teamId: team.name,
      agentId: agent.id,
      ...(request.projectId ? { projectId: request.projectId } : {}),
      payload: {
        team: team.name,
        member: member.name,
        agentId: agent.id,
        agentName: agent.name,
        vendor: agent.vendor,
        role: agent.role,
        cwd: agent.cwd,
        promptFile: member.promptFile,
        identityPromptChars: member.identityPrompt.length,
      },
    });
    this.options.onLog?.(
      `已按模板实例化：团队 ${team.name} 的 ${member.name} → Agent ${agent.name}（${agent.id}）`,
    );
    return { agent, team, member };
  }

  /**
   * 起 Leader 之前的**友好前置检查**。真正的执法者是迁移 009 的唯一索引。
   *
   * 判据不在这里重写一遍，而是走 {@link TeamAgentPort.liveLeaders}——它与索引的
   * WHERE 子句逐字同源。在这里手写一遍 `role === 'leader' && state !== 'disabled'`
   * 的话，两处迟早分叉，而分叉的症状是"这里查得到、索引却拦不住"（或反过来）。
   */
  private async assertNoLiveLeader(team: TeamAsset): Promise<void> {
    const live = await this.options.agents.liveLeaders(team.name);
    if (live.length > 0) throw teamLeaderConflict(team.name, live);
  }
}

/**
 * 调用目录命中的最深**注册**仓库（不管辖归属，只回答"在不在某个注册仓库内"）。
 *
 * 包含判据与团队管辖同款（canonicalPathContains + realpath 归一）；注册条目可能
 * 尚未 clone，ENOENT 保留词法路径（与团队登记同款纪律），其余解析失败 fail-closed。
 * 嵌套注册取最长匹配：注册了 /a 又注册了 /a/sub，在 /a/sub/x 里取 sub（设计 07 §九）。
 */
function deepestRegisteredRepo(
  registry: WorkspaceRepoRouteRegistry,
  canonicalDirectory: string,
): { name: string; path: string } | null {
  let deepest: { name: string; path: string; canonicalRoot: string } | null = null;
  for (const repo of registry.repos) {
    let canonicalRoot = path.resolve(repo.path);
    try {
      canonicalRoot = fs.realpathSync.native(canonicalRoot);
    } catch (error) {
      const code = filesystemErrorCode(error);
      if (code !== 'ENOENT') {
        throw new CoagentError(
          'precondition_failed',
          `Workspace 注册表登记的仓库「${repo.name}」无法解析真实路径` +
            `（${repo.path}，${code ?? '未知文件系统错误'}）。` +
            '只有尚未 clone 导致的 ENOENT 可以保留词法路径；权限错误或符号链接循环不会被静默忽略。',
          {
            details: {
              repositoryName: repo.name,
              repositoryPath: repo.path,
              filesystemCode: code,
            },
            cause: error,
          },
        );
      }
      // 尚未 clone 的注册条目保留 resolve 后的词法路径
    }
    if (!canonicalPathContains(canonicalRoot, canonicalDirectory)) continue;
    if (deepest === null || canonicalRoot.length > deepest.canonicalRoot.length) {
      deepest = { name: repo.name, path: repo.path, canonicalRoot };
    }
  }
  return deepest === null ? null : { name: deepest.name, path: deepest.path };
}

/** 路径比较专用规范化；展示仍保留 repos.yaml 原文。 */
function canonicalInvocationDirectory(value: string): string {
  let resolved: string;
  try {
    resolved = fs.realpathSync.native(value);
  } catch (error) {
    throw new CoagentError(
      'invalid_request',
      `仓库路由的调用 cwd 必须是已存在且可解析的真实目录，实得「${value}」。`,
      { details: { directory: value }, cause: error },
    );
  }
  let isDirectory: boolean;
  try {
    isDirectory = fs.statSync(resolved).isDirectory();
  } catch (error) {
    throw new CoagentError(
      'invalid_request',
      `仓库路由的调用 cwd 在真实路径确认后已无法读取，实得「${value}」。`,
      { details: { directory: value }, cause: error },
    );
  }
  if (!isDirectory) {
    throw new CoagentError(
      'invalid_request',
      `仓库路由的调用 cwd 必须指向目录，实得「${value}」。`,
      { details: { directory: value } },
    );
  }
  return resolved;
}

function canonicalRepositoryPath(
  value: string,
  context: { teamName: string; repositoryName: string },
): string {
  let resolved = path.resolve(value);
  let exists = false;
  try {
    resolved = fs.realpathSync.native(resolved);
    exists = true;
  } catch (error) {
    const code = filesystemErrorCode(error);
    if (code !== 'ENOENT') {
      throw new CoagentError(
        'precondition_failed',
        `团队「${context.teamName}」的仓库「${context.repositoryName}」无法解析真实路径` +
          `（${value}，${code ?? '未知文件系统错误'}）。` +
          '只有尚未 clone 导致的 ENOENT 可以保留词法路径；权限错误或符号链接循环不会被静默忽略。',
        {
          details: {
            teamName: context.teamName,
            repositoryName: context.repositoryName,
            repositoryPath: value,
            filesystemCode: code,
          },
          cause: error,
        },
      );
    }
    // 可携带团队资产允许仓库尚未 clone；只有 ENOENT 退回词法路径。
  }
  if (exists) {
    let isDirectory: boolean;
    try {
      isDirectory = fs.statSync(resolved).isDirectory();
    } catch (error) {
      throw new CoagentError(
        'precondition_failed',
        `团队「${context.teamName}」的仓库「${context.repositoryName}」在真实路径确认后已无法读取` +
          `（${value}，${filesystemErrorCode(error) ?? '未知文件系统错误'}）。`,
        {
          details: {
            teamName: context.teamName,
            repositoryName: context.repositoryName,
            repositoryPath: value,
            filesystemCode: filesystemErrorCode(error),
          },
          cause: error,
        },
      );
    }
    if (!isDirectory) {
      throw new CoagentError(
        'precondition_failed',
        `团队「${context.teamName}」的仓库「${context.repositoryName}」必须登记目录，` +
          `但真实路径指向了普通文件或其他非目录对象（${value}）。`,
        {
          details: {
            teamName: context.teamName,
            repositoryName: context.repositoryName,
            repositoryPath: value,
          },
        },
      );
    }
  }
  return resolved;
}

function filesystemErrorCode(error: unknown): string | null {
  if (typeof error !== 'object' || error === null || !('code' in error)) return null;
  return typeof error.code === 'string' ? error.code : null;
}

function channelMessageResult(
  event: KernelEvent,
  team: string,
  plan: ChannelDeliveryPlan,
  delivery: ChannelDeliveryOutcome = {},
): PostHumanChannelMessageResult {
  const target = plan.mode === 'publish' ? undefined : plan.target;
  return {
    event,
    team,
    mode: plan.mode,
    deliveredTo: delivery.deliveredTo ?? [],
    undelivered: delivery.undelivered ?? [],
    ...(target === undefined ? {} : { recipient: target.id }),
    ...(plan.mode === 'coordinator' ? { resolution: plan.resolution } : {}),
  };
}

/** 实例化出来的 Agent 默认名。稳定可推导，人一眼能看出它是哪个模板成员。 */
export function defaultAgentName(teamName: string, memberName: string): string {
  return `${teamName}-${memberName}`;
}

/** 频道点名要明确标出来源；它不是任务指派，也不授予收件人越权派活能力。 */
function renderHumanChannelMention(teamName: string, text: string, coordinator: boolean): string {
  return [
    coordinator ? `【团队频道·请协调者】${teamName}` : `【团队频道 @你】${teamName}`,
    '',
    '人说：',
    '',
    text.trim(),
    '',
    '这是一条频道点名，不是任务指派。请按你的既有角色与工具边界处理或回应。',
  ].join('\n');
}

function toYamlMember(member: TeamMemberAsset): TeamYamlDoc['members'][number] {
  return {
    name: member.name,
    role: member.role,
    vendor: member.vendor,
    ...(member.model !== null ? { model: member.model } : {}),
    // 默认路径不写回文件：写回去等于把一个内核推导出来的默认值固化成用户的显式配置，
    // 下次默认规则一改，这些固化值就成了看不出来的例外。
    ...(member.promptFile !== defaultPromptFile(member.name) ? { prompt: member.promptFile } : {}),
    ...(member.description !== null ? { description: member.description } : {}),
    ...(member.mcpServers.length > 0 ? { mcpServers: member.mcpServers } : {}),
  };
}
