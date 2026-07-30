import { CoagentError } from '../../shared/errors.js';
import type { AgentRecord, CreateAgentInput, ListAgentsFilter } from '../agents/types.js';
import type { EventLog } from '../events/event-log.js';
import { ACTOR_HUMAN } from '../events/types.js';
import { TEAM_EVENT_TYPES } from './events.js';
import { assertMemberName, assertTeamName, type TeamYamlDoc } from './schema.js';
import {
  createTeamDir,
  defaultPromptFile,
  loadAllTeamAssets,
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

/** 团队域能对 Agent 做的事。刻意窄：它只能建与列，碰不到状态机的任何迁移。 */
export interface TeamAgentPort {
  create(input: CreateAgentInput): Promise<AgentRecord>;
  list(filter: ListAgentsFilter): Promise<AgentRecord[]>;
}

export interface TeamServiceOptions {
  /** 团队目录根：~/.coagenthub/teams（DataPaths.teams） */
  teamsRoot: string;
  eventLog: EventLog;
  agents: TeamAgentPort;
  onLog?: (message: string) => void;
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
  /** 工作目录（绝对路径）。省略则由调用方补上——本服务不猜 cwd */
  cwd: string;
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
  constructor(private readonly options: TeamServiceOptions) {}

  get teamsRoot(): string {
    return this.options.teamsRoot;
  }

  /** 全部团队。**每次现读文件**——文件是真相，手改即生效。 */
  async list(): Promise<TeamListResult> {
    return loadAllTeamAssets(this.options.teamsRoot);
  }

  /** 一个团队，读不到就抛错。 */
  async require(name: string): Promise<TeamAsset> {
    return loadTeamAsset(this.options.teamsRoot, name);
  }

  /** {@link TeamAssetLookup}：协作空间域用它验 `team:<name>` 成员真的存在。 */
  async requireTeamName(name: string): Promise<string> {
    return (await this.require(name)).name;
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
   * **但只放行"按模板"这一条路**：Leader 的身份提示词必须来自团队资产
   * （`prompts/<成员>.md`）。手写身份起 Leader 的路依然不存在——Manager 的
   * `spawn_worker` 手写分支写死了 `role: 'worker'`，人那一侧要起就得先把它写进
   * 某个团队的 team.yaml。这不是多余的仪式：Leader 是一个团队的组织结构，
   * 它该跟团队一起被人看见、被 git 管起来。
   *
   * ## 一个团队只能有一个活着的 Leader
   *
   * 模板那一侧 {@link TeamAssetService.addMember} 已经挡住"第二个 leader 成员位"，
   * 但**实例那一侧还有一条路**：给同一个 leader 成员位起第二个实例（换个 name）。
   * 两个 Leader 会各维护一份 plan.md、各自派单、各自验收，而团队频道上看起来只是
   * "有人在重复干活"。所以这里也挡一道，并且明确告诉调用方怎么换人。
   */
  async instantiate(request: InstantiateRequest): Promise<InstantiateResult> {
    const { team, member } = await this.requireMember(request.team, request.member);
    if (member.role === 'leader') await this.assertNoLiveLeader(team);

    const agentName = (request.name ?? defaultAgentName(team.name, member.name)).trim();
    const agent = await this.options.agents.create({
      name: agentName,
      vendor: member.vendor,
      cwd: request.cwd,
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
   * 这个团队此刻有没有活着的 Leader 实例（SPEC §5：一个团队一个 Leader）。
   *
   * **`disabled` 不算活着**：人显式停用一个 Leader 正是"换人"的第一步，
   * 若停用之后仍然起不了新的，这道闸门就从"防重复"变成了"锁死"。
   * `error` 算活着——那是个还在册、待人排障的 Leader，多起一个只会让两份
   * plan.md 同时存在，而根因一点没解决。
   *
   * ## 这道闸门守的是"按模板实例化"这条路，人的直接控制面绕得过去
   *
   * `POST /api/agents { role: "leader", teamId }` 与 `coagent agent create --role leader`
   * 不经本服务，因此不受这道闸门约束。这是**故意留的**——SPEC §5：人是最高协调者，
   * 拥有绕过 Manager 的直接确定性控制面。Agent 那一侧绕不过去：`spawn_worker` 的
   * 手写身份分支写死了 `role: 'worker'`，模板分支落在这里。
   */
  private async assertNoLiveLeader(team: TeamAsset): Promise<void> {
    const live = (await this.instances(team.name)).filter(
      (agent) => agent.role === 'leader' && agent.state !== 'disabled',
    );
    if (live.length === 0) return;
    throw new CoagentError(
      'conflict',
      `团队「${team.name}」已经有一个 Leader 在册了：${live.map((a) => `${a.name}（${a.state}）`).join('、')}。` +
        '一个团队只能有一个 Leader（SPEC §5）——两个 Leader 会各维护一份 plan.md、各自派单各自验收，' +
        '而在团队频道上只表现为"有人在重复干活"。' +
        `要换人请先停用现有的那个：\`coagent agent disable ${live[0]!.name}\`，再实例化新的。`,
      {
        details: {
          team: team.name,
          liveLeaders: live.map((a) => ({ id: a.id, name: a.name, state: a.state })),
        },
      },
    );
  }
}

/** 实例化出来的 Agent 默认名。稳定可推导，人一眼能看出它是哪个模板成员。 */
export function defaultAgentName(teamName: string, memberName: string): string {
  return `${teamName}-${memberName}`;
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
