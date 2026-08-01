import type { VendorId } from '../adapters/types.js';

/**
 * 团队文件资产的领域类型（05 号票；SPEC §9.1）。
 *
 * ```text
 * ~/.coagenthub/teams/<name>/
 * ├── team.yaml        # 成员名单：CLI 厂商、角色、工具配置
 * ├── prompts/         # 每成员身份提示词（三层裁剪的第二层）
 * └── repos.yaml       # 团队管辖的仓库注册表（07 号票据此建 worktree）
 * ```
 *
 * ## 目录名就是团队标识
 *
 * 没有"团队表"，也没有 `tm_…` 这样的生成 id：团队是**可携带资产**（SPEC §9.1：
 * 可 git 管理、可手改、可分享），而一个只存在于某台机器数据库里的自增 id 会让
 * "把目录拷到另一个 workspace 直接用"变成一次导入迁移。所以 `agents.team_id`、
 * 事件的 `team_id`、协作空间成员表的 `team:<id>` 里存的都是这个目录名。
 *
 * 代价：改团队名 = 改目录名，而历史事件里的旧名字不会跟着改。这是刻意的——
 * 事件是既成事实的记录，追溯性优先于整洁性。
 */

/** 成员在团队里的角色。Manager 是 Workspace 单例，不属于任何团队模板。 */
export const TEAM_MEMBER_ROLES = ['leader', 'worker'] as const;
export type TeamMemberRole = (typeof TEAM_MEMBER_ROLES)[number];

/**
 * 模板作者为成员声明的额外 MCP 工具（SPEC §9.3：差异全在模板层——
 * 身份提示词 + **可选 MCP 工具** + 工作区类型）。
 *
 * v0 只收 `http` 一种：三家 CLI 注入 MCP 的机制各不相同（Claude 走
 * `--mcp-config` 文件，Codex 走 `-c mcp_servers.<name>.url=` 覆写），
 * 而 http 端点是两条路都能表达的唯一形态。stdio 形态（command + args）在
 * Windows 上还要过 cmd.exe 的转义（见 adapters/spawn.ts），一旦支持就会出现
 * "某一家静默丢掉了这个 server"——那正是本项目明令禁止的"设了没生效且不报错"。
 * 所以 schema 层直接拒绝，并说清为什么。
 */
export interface TeamMcpServerAsset {
  /** Agent 侧看到的 server 名。不能叫 `coagenthub`（内核工具面占用了这个名字） */
  name: string;
  type: 'http';
  url: string;
}

export interface TeamMemberAsset {
  /** 成员名。实例化出来的 Agent 默认就叫 `<团队>-<成员>` */
  name: string;
  role: TeamMemberRole;
  vendor: VendorId;
  /** null = 用该厂商的默认模型 */
  model: string | null;
  /** 身份提示词文件，相对团队目录（默认 `prompts/<name>.md`） */
  promptFile: string;
  /**
   * 身份提示词正文（SPEC §9.2 第二层）。
   *
   * **每次从盘上读，不缓存**——"手改文件即生效"（票上第 1 条）是靠"压根没有第二份
   * 真相"实现的，不是靠缓存失效。缓存一上来就得回答"什么时候失效"，而答错的症状是
   * 用户改了提示词、重启 Agent 却还是旧的行为，且不报错。
   */
  identityPrompt: string;
  /** 一句话说清这个成员干什么。会进动态层的成员名单，让队友知道该找谁 */
  description: string | null;
  mcpServers: TeamMcpServerAsset[];
}

export interface TeamRepoAsset {
  name: string;
  /** 绝对路径。相对路径没有明确的基准点，schema 层直接拒绝 */
  path: string;
  description: string | null;
  /**
   * 这个路径此刻存不存在。
   *
   * **不作为校验失败**：模板是可携带资产，拷到另一台机器时仓库多半还没克隆下来，
   * 那时报错等于让模板无法先行分发。但也绝不能静默——`team show` 会把它标出来，
   * 07 号票建 worktree 时才是真正该硬失败的地方。
   */
  exists: boolean;
}

/**
 * Workspace 级仓库注册表的查询接缝（07 号票，设计文档 07 §五结论 2/3）。
 *
 * 团队 repos.yaml 的 `path` 可省：省了就拿 name 到这里查路径；写了 path 但注册表里
 * 同名条目的路径不一样 → 装载层报错不猜。teams 域只声明"我需要这个能力"，
 * 由 repos 域（src/kernel/repos/）的注册表实现它——teams 不认识注册表的存储细节，
 * 于是依赖方向只有 repos → teams 一条。
 */
export interface WorkspaceRepoLookup {
  /** 注册表文件的真实路径。跨文件报错要同时指出团队文件与这个文件。 */
  readonly file: string;
  /** 按仓库名查注册条目；没注册返回 null。line 是条目在文件里的起始行（1 起）。 */
  findByName(name: string): { path: string; line: number | null } | null;
}

export interface TeamAsset {
  /** 目录名 = 团队标识 */
  name: string;
  /** 团队目录绝对路径 */
  dir: string;
  title: string;
  description: string | null;
  members: TeamMemberAsset[];
  repos: TeamRepoAsset[];
  /** 这份资产是从哪几个文件读出来的。`team show` 要能告诉人去改哪个文件 */
  files: {
    teamYaml: string;
    /** null = 这个团队没有 repos.yaml（合法，等于不管辖任何仓库） */
    reposYaml: string | null;
    promptsDir: string;
  };
}

/**
 * 读不进来的团队目录。
 *
 * `list` **不跳过**它，而是原样报出来。跳过的症状是"我明明建了这个团队，
 * `team list` 里没有"，而人无从知道是哪一行写错了——这类静默比报错贵得多。
 */
export interface BrokenTeamAsset {
  name: string;
  dir: string;
  code: string;
  message: string;
}

/** `coagent do` 的调用目录命中的一条仓库登记。 */
export interface TeamRepositoryMatch {
  teamName: string;
  repositoryName: string;
  /** repos.yaml 中写下的绝对路径；用于把路由依据原样展示给人。 */
  repositoryPath: string;
}

/**
 * 仓库目录路由的完整判定结果。
 *
 * 读坏的团队不能静默消失；即使它们与当前目录无关，调用方也要能把“哪些配置没有
 * 参与判定”写进路由理由。匹配冲突则直接抛错，不会返回多个候选让上层再猜一次。
 */
export interface TeamRepositoryResolution {
  directory: string;
  match: TeamRepositoryMatch | null;
  unreadableTeams: BrokenTeamAsset[];
}

/** 团队资产的存在性查询（协作空间域用它验 `team:<name>` 成员真的存在）。 */
export interface TeamAssetLookup {
  /** 团队不存在或读不进来就抛错；成功则返回规范名（= 目录名）。 */
  requireTeamName(name: string): Promise<string>;
  /**
   * 按调用目录匹配 repos.yaml。目录必须是绝对路径；嵌套仓库取最深根，跨团队并列
   * 命中则抛 conflict。它是 CLI、REST 与未来 GUI 共用的唯一仓库路由判据。
   */
  resolveRepositoryRoute(directory: string): Promise<TeamRepositoryResolution>;
}
