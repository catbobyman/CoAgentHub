/**
 * 团队面的纯判定层（28 号票三档 3B）。
 *
 * 与 spaces-logic / agent-actions 同款纪律：全部 `(输入) -> 输出` 纯函数，
 * 无 DOM、无 React，node:test 直测（test/unit/gui-team-actions.test.ts）。
 * 组件只画，不复制任何一行规则。
 *
 * ## 本文件为什么承担这么多"前置校验"
 *
 * 内核建团队是**建目录在前、校验在后**（teams/service.ts:605-616：createTeamDir
 * 先把目录与 team.yaml 写出去，再 `require(name)` 读回来做跨字段校验），而且
 * **没有删团队端点**（team-routes.ts 顶部注释：团队是文件资产，弃用请自己删目录）。
 * 两件事叠加出一个死局：一次会被 400 的创建请求仍然会在磁盘上留下目录，用户照着
 * 错误提示改完再提交，撞到的却是 409「已存在」——而那个目录里躺着的正是他没建成的
 * 半成品。所以"这些校验能不能省"不是取舍问题：省掉一条就多一种把用户锁死的方式。
 *
 * 逐条拦截点与内核判据：
 * 1. 团队名 / 成员位名字符集   → teams/schema.ts:30 TEAM_NAME_PATTERN + :52 点结尾 + :57 设备名
 * 2. 成员不能为空             → teams/service.ts:592-594（空数组静默回落成 worker1）
 * 3. 成员名不能重复           → teams/schema.ts:248-256
 * 4. 一个团队只能一个 Leader   → teams/schema.ts:268-278
 * 5. 实例化的 cwd 必须绝对     → teams/paths.ts:9 isFullyQualifiedAbsolutePath
 * 6. 最后一名成员不能移出      → teams/service.ts:716-724
 *
 * ## 判据镜像而非 import：为什么，以及怎么防分叉
 *
 * 上面 1 与 5 的唯一真相在 `src/kernel/teams/schema.ts` 与 `src/kernel/teams/paths.ts`，
 * 但两者都不能直接 import 进浏览器包：schema.ts 顶层拖 zod（GUI 侧一个 zod 依赖都
 * 还没有，见 gui/package.json），paths.ts 顶层 import node:path（16-api-surface.md
 * §5「必炸」一档）。做法与 gui/vite.config.ts 镜像 DEFAULT_PORT 同款：**在这里镜像
 * 判据 + 注释锚定真相源 + 由单测跨侧对拍**——test/unit/gui-team-actions.test.ts 直接
 * import 内核的 `assertTeamName`（测试跑在 Node 里，zod 随手可得），拿同一份语料
 * 逐条比对两侧结论。内核改了规则而这里没跟上时，红的是测试，不是用户的磁盘。
 *
 * ## 本波不做 repos
 *
 * `createTeamSchema` 收 `repos[]`，但用户裁决本波只读展示（详情页照 teamView.repos
 * 画，含 `exists`）。所以创建 payload **一个 repos 键都不带**，改管辖去编辑 repos.yaml。
 */
import { TEAM_EVENT_TYPES } from '../../../src/kernel/teams/events.js';
import { TEAM_MEMBER_ROLES, type TeamMemberRole } from '../../../src/kernel/teams/types.js';
import { VENDOR_IDS, type VendorId } from '../../../src/kernel/adapters/types.js';
import { isAgentsRefreshEvent } from '../dashboard/dashboard-logic.js';
import { refreshVersion } from '../store/event-refresh.js';
import type { TimelineFilter } from '../store/timeline.js';
import type { MessageKey, MessageParams } from '../i18n/index.js';

export { TEAM_MEMBER_ROLES, VENDOR_IDS };
export type { TeamMemberRole, VendorId };

// ---------------------------------------------------------------------------
// 线上形状（team-routes.ts 的三个投影；字段一律小驼峰）
// ---------------------------------------------------------------------------

/** `agentView`（team-routes.ts:103）：团队视图只要"是谁、什么状态"。 */
export interface TeamAgentView {
  id: string;
  name: string;
  vendor: string;
  role: string;
  state: string;
  cwd: string;
}

/**
 * `memberView`（team-routes.ts:119）。
 *
 * `identityPrompt` **只在详情响应里有**（列表投影 includePrompt=false，
 * 几个团队 × 每人几 KB 会把一次 list 撑肥）；列表侧靠 `promptChars` 仍能看出
 * "这个成员位的身份是不是空的"。
 */
export interface TeamMemberView {
  name: string;
  role: string;
  vendor: string;
  model: string | null;
  promptFile: string;
  promptChars: number;
  identityPrompt?: string;
  description: string | null;
  mcpServers: unknown[];
  instances: TeamAgentView[];
}

/** `team.repos` 的线上形态。`exists` 是内核现读磁盘的结论，必须如实画出来。 */
export interface TeamRepoView {
  name: string;
  path: string;
  description: string | null;
  exists: boolean;
}

/** `teamView`（team-routes.ts:136）。团队没有 id——目录名就是标识。 */
export interface TeamView {
  name: string;
  title: string | null;
  description: string | null;
  dir: string;
  files: { teamYaml: string; reposYaml: string; promptsDir: string };
  members: TeamMemberView[];
  memberCount: number;
  repos: TeamRepoView[];
  /** 挂着本团队、却对不上任何成员位的 Agent。**不能省略**（16-api-surface.md §6 第 6 条） */
  unmatchedInstances: TeamAgentView[];
}

/** 读不进来的团队资产。与 teams 并列返回，**不合并、不省略**（同上）。 */
export interface BrokenTeamView {
  name: string;
  dir: string;
  code: string;
  message: string;
}

/**
 * `GET /api/teams` → `{teams, broken, count}`。
 *
 * **无分页、无过滤**：query 是空 strictObject（team-routes.ts:161），带任何参数
 * 都是 400。`count` 就是 `teams.length`（:170），不是"总数 vs 本页"那种二义。
 */
export interface TeamListResponse {
  teams: TeamView[];
  broken: BrokenTeamView[];
  count: number;
}

/** `POST /api/teams/:name/members` → 201。`promptCreated` 分辨骨架提示词是新写的还是本来就有。 */
export interface AddMemberResponse {
  team: TeamView;
  member: TeamMemberView;
  promptCreated: boolean;
}

/**
 * `DELETE /api/teams/:name/members/:member` → 200。
 *
 * `promptFileKept` 与 `liveInstances` 是内核**刻意**返回的两件事：移出只改名单，
 * 提示词文件保留、已起的实例继续活着（team-routes.ts:265-269）。两者都要画出来，
 * 否则人会以为移出成员顺带把 Agent 也收了。
 */
export interface RemoveMemberResponse {
  team: TeamView;
  removed: string;
  /** 相对团队目录的提示词文件路径 */
  promptFileKept: string;
  liveInstances: TeamAgentView[];
}

/** `POST /api/teams/:name/instantiate` → 201。 */
export interface InstantiateResponse {
  agent: TeamAgentView;
  team: string;
  member: string;
  promptFile: string;
}

// ---------------------------------------------------------------------------
// 名字判据（镜像 teams/schema.ts:30-64，单测跨侧对拍）
// ---------------------------------------------------------------------------

/**
 * 团队名与成员位名的字符集。**镜像** `src/kernel/teams/schema.ts:30`。
 *
 * 团队名同时是目录名，所以除了作标识好用，还得在三个平台上都是合法目录名。
 * 中文名不在这个字符集里——它会被内核 400，而那一次 400 已经把目录建出来了。
 */
export const TEAM_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.\-]{0,63}$/;

/**
 * Windows 设备名。**镜像** `src/kernel/teams/schema.ts:33-37`，连生成方式都照抄，
 * 免得"com1..com9"这种边界在两侧各写各的。
 */
const WINDOWS_RESERVED: ReadonlySet<string> = new Set([
  'con',
  'prn',
  'aux',
  'nul',
  'clock$',
  ...Array.from({ length: 9 }, (_, index) => `com${index + 1}`),
  ...Array.from({ length: 9 }, (_, index) => `lpt${index + 1}`),
]);

/**
 * 团队名 / 成员位名是否合法（两者同规则——内核也是同一个 `assertName`）。
 *
 * 判定对 **trim 之后**的值做，与真正发出去的值同源：内核也是先 trim 再校验
 * （schema.ts:43），不然"末尾多一个空格"会在本地过、到内核被拒。
 */
function assetNameValid(raw: string): boolean {
  const name = raw.trim();
  if (!TEAM_NAME_PATTERN.test(name)) return false;
  // 以点结尾在 Windows 上会被静默去掉，内核单独拒一次（schema.ts:52）
  if (name.endsWith('.')) return false;
  return !WINDOWS_RESERVED.has(name.toLowerCase());
}

export function teamNameValid(raw: string): boolean {
  return assetNameValid(raw);
}

export function memberNameValid(raw: string): boolean {
  return assetNameValid(raw);
}

// ---------------------------------------------------------------------------
// cwd 判据（镜像 teams/paths.ts:9-23 的语义，但取两平台的并集）
// ---------------------------------------------------------------------------

/** `C:\…` / `C:/…`。`C:foo` 是**驱动器相对**路径，不算完整绝对路径。 */
const WINDOWS_DRIVE = /^[A-Za-z]:[\\/]/;

/** `\\server\share…`（正反斜杠都收，Windows API 两者等价）。 */
const WINDOWS_UNC = /^[\\/]{2}[^\\/]+[\\/]+[^\\/]+/;

/** `\\.\PhysicalDrive0` 一类设备命名空间：内核显式拒（paths.ts:14）。 */
const WINDOWS_DEVICE_NAMESPACE = /^[\\/]{2}\.[\\/]/;

/**
 * 实例化的工作目录是否是**完整绝对路径**。
 *
 * ## 为什么 GUI 这一侧还要再守一遍
 *
 * 内核 `instantiateSchema.cwd`（team-routes.ts）已经按
 * `isFullyQualifiedAbsolutePath` 收严了——曾经它只有 `min(1).max(4096)`，
 * 相对路径会按**守护进程自己的 cwd** 解析后永久写进 Agent 记录（cwd 无更新通道），
 * 之后每次 resume 都回错地方且不报错。那个洞已经补上，所以这里不再是最后一道闸。
 *
 * 留着是因为它守的是另一件事：**在提交前就把话说清楚**。表单里敲了个相对路径，
 * 就地标红比"提交 → 400 → 从错误详情里反推是哪个字段"快一整轮；判据两边一致时，
 * 前置校验放行的必然被内核收下，不会出现"GUI 说行、内核说不行"的错位。
 *
 * ## 为什么取并集而不是照抄 paths.ts
 *
 * 内核的 `isFullyQualifiedAbsolutePath`（teams/paths.ts:9）按 `process.platform`
 * 分档：非 win32 时只要 `path.isAbsolute` 即可。浏览器**不知道守护进程跑在哪个
 * 平台上**，猜错任一边都会放过一个坏值，所以这里取两平台"完整绝对"的并集：
 * POSIX 的 `/…`、Windows 的盘符与 UNC。代价是 Linux 上的 `C:\x` 也会被放行——
 * 那是个能被内核/文件系统立刻发现的错，比静默解析到守护进程目录轻得多。
 */
export function isAbsoluteCwd(raw: string): boolean {
  const value = raw.trim();
  if (value === '') return false;
  if (WINDOWS_DEVICE_NAMESPACE.test(value)) return false;
  if (WINDOWS_DRIVE.test(value)) return true;
  if (WINDOWS_UNC.test(value)) return true;
  return value.startsWith('/');
}

// ---------------------------------------------------------------------------
// 长度上限（对齐 team-routes.ts 的 schema，超长在构造处截断而不是让内核 400）
// ---------------------------------------------------------------------------

/** `createTeamSchema.name` / `memberInputSchema.name`：`min(1).max(64)`。 */
export const TEAM_NAME_MAX = 64;
export const MEMBER_NAME_MAX = 64;
/** `createTeamSchema.title`：`min(1).max(200).nullish()`——**空串会被拒**，故空即不带键。 */
export const TEAM_TITLE_MAX = 200;
/** `createTeamSchema.description`：`max(20000).nullish()`。 */
export const TEAM_DESCRIPTION_MAX = 20_000;
/** `createTeamSchema.members`：`max(50)`。 */
export const TEAM_MEMBERS_MAX = 50;
/** `instantiateSchema.name`：`min(1).max(100).optional()`。 */
export const INSTANCE_NAME_MAX = 100;
/** `instantiateSchema.cwd`：`min(1).max(4096)`。 */
export const CWD_MAX = 4096;

export const DEFAULT_MEMBER_ROLE: TeamMemberRole = 'worker';
/** 厂商默认取 VENDOR_IDS 首位（claude-code），与 dashboard 的新建 Agent 同源。 */
export const DEFAULT_MEMBER_VENDOR: VendorId = VENDOR_IDS[0];

// ---------------------------------------------------------------------------
// 草稿 → payload（strictObject：多一键就是 400，空串/未填字段一律不带键）
// ---------------------------------------------------------------------------

/** 编制行的表单态。role / vendor 是显式选择，所以显式发。 */
export interface MemberDraft {
  name: string;
  role: TeamMemberRole;
  vendor: VendorId;
}

export function emptyMemberDraft(): MemberDraft {
  return { name: '', role: DEFAULT_MEMBER_ROLE, vendor: DEFAULT_MEMBER_VENDOR };
}

export interface TeamCreateDraft {
  name: string;
  title: string;
  description: string;
  members: readonly MemberDraft[];
}

export type MemberPayload = {
  name: string;
  role: TeamMemberRole;
  vendor: VendorId;
};

export type CreateTeamPayload = {
  name: string;
  title?: string;
  description?: string;
  members: MemberPayload[];
};

/**
 * `memberInputSchema` 的请求体。字段叫 **`name`**（不是 `member`）——加成员端点
 * 与建团队里的成员元素共用同一个 schema（team-routes.ts:63 `addMemberSchema =
 * memberInputSchema.extend(...)`），写成 `member` 会被 strictObject 直接 400。
 *
 * `model` / `description` 本波不暴露：它们的唯一权威是 team.yaml，详情页已指路。
 */
export function buildMemberPayload(draft: MemberDraft): MemberPayload {
  return {
    name: draft.name.trim().slice(0, MEMBER_NAME_MAX),
    role: draft.role,
    vendor: draft.vendor,
  };
}

/** 加成员 payload 与建团队里的成员元素同形；`actor` 不带（内核默认 ACTOR_HUMAN）。 */
export function buildAddMemberPayload(draft: MemberDraft): MemberPayload {
  return buildMemberPayload(draft);
}

/**
 * `POST /api/teams` 的请求体。
 *
 * - `title` / `description` 空白**不带键**：schema 是 `min(1)`，空串是 400；
 * - `members` **恒带且非空**：空数组会被服务层静默回落成 `[{name:'worker1'}]`
 *   （service.ts:592-594），用户会得到一个自己没建过的成员；
 * - `repos` 一律不带（本波只读展示）；
 * - `actor` 不带（内核默认 ACTOR_HUMAN）。
 */
export function buildCreateTeamPayload(draft: TeamCreateDraft): CreateTeamPayload {
  const title = draft.title.trim().slice(0, TEAM_TITLE_MAX);
  const description = draft.description.trim().slice(0, TEAM_DESCRIPTION_MAX);
  return {
    name: draft.name.trim().slice(0, TEAM_NAME_MAX),
    ...(title === '' ? {} : { title }),
    ...(description === '' ? {} : { description }),
    members: draft.members.slice(0, TEAM_MEMBERS_MAX).map(buildMemberPayload),
  };
}

export interface InstantiateDraft {
  /** 成员位名（不是 Agent 名）；由调用点从行上带下来，用户改不了 */
  member: string;
  /** Agent 名；留空用内核默认 `<团队>-<成员位>`（service.ts:1035） */
  name: string;
  cwd: string;
  autoStart: boolean;
}

export type InstantiatePayload = {
  member: string;
  cwd: string;
  name?: string;
  autoStart?: false;
};

/**
 * `POST /api/teams/:name/instantiate` 的请求体。
 *
 * - `name` 留空**不带键**：内核落 `<团队>-<成员位>`。同一成员位起第二个实例时
 *   这个默认名会撞上第一个实例的 Agent 名（409），所以表单要说清"第二个得自己起名"；
 * - `autoStart` 勾选**不带键**（与内核默认 true 同义，payload 保持最小），
 *   不勾发 `autoStart:false`——与 buildAgentPayload 同一条纪律；
 * - `projectId` / `actor` 不暴露。
 */
export function buildInstantiatePayload(draft: InstantiateDraft): InstantiatePayload {
  const name = draft.name.trim().slice(0, INSTANCE_NAME_MAX);
  return {
    member: draft.member,
    cwd: draft.cwd.trim().slice(0, CWD_MAX),
    ...(name === '' ? {} : { name }),
    ...(draft.autoStart ? {} : { autoStart: false as const }),
  };
}

// ---------------------------------------------------------------------------
// 前置校验：草稿 → 第一条拦路的文案
// ---------------------------------------------------------------------------

/** 一条拦截理由：文案键 + 插值参数（团队名/成员名是数据，经参数带进文案）。 */
export interface DraftProblem {
  key: MessageKey;
  params?: MessageParams;
}

/**
 * 建团队草稿的第一条拦截理由；`null` 表示可以提交。
 *
 * 顺序按"用户改起来的先后"排：先名字、再有没有成员、再成员各自的名字、
 * 最后跨成员的两条（重名、双 Leader）。每一条都对应内核会 400 的一种情况，
 * 而那次 400 会留下一个建了一半的目录（见文件头）。
 */
export function teamCreateProblem(draft: TeamCreateDraft): DraftProblem | null {
  if (!teamNameValid(draft.name)) return { key: 'teams.create.nameInvalid' };
  if (draft.members.length === 0) return { key: 'teams.create.needMember' };

  const seen = new Set<string>();
  for (const member of draft.members) {
    if (!memberNameValid(member.name)) return { key: 'teams.create.memberNameInvalid' };
    const name = member.name.trim();
    if (seen.has(name)) return { key: 'teams.create.duplicateMember', params: { name } };
    seen.add(name);
  }

  if (draft.members.filter((member) => member.role === 'leader').length > 1) {
    return { key: 'teams.create.duplicateLeader' };
  }
  return null;
}

/**
 * 加成员草稿的第一条拦截理由。
 *
 * 重名与双 Leader 在这里也要拦：内核 `addMember` 改完 team.yaml 会重新读回校验，
 * 撞上这两条一样是 400——只是这次坏掉的不是新目录，而是**已有团队的 team.yaml**。
 */
export function memberAddProblem(
  draft: MemberDraft,
  existing: readonly { name: string; role: string }[],
): DraftProblem | null {
  if (!memberNameValid(draft.name)) return { key: 'teams.create.memberNameInvalid' };
  const name = draft.name.trim();
  if (existing.some((member) => member.name === name)) {
    return { key: 'teams.create.duplicateMember', params: { name } };
  }
  if (draft.role === 'leader' && existing.some((member) => member.role === 'leader')) {
    return { key: 'teams.create.duplicateLeader' };
  }
  return null;
}

/** 实例化草稿的第一条拦截理由（cwd 那条是内核漏掉的那一条，见 isAbsoluteCwd）。 */
export function instantiateProblem(draft: InstantiateDraft): DraftProblem | null {
  if (draft.cwd.trim() === '') return { key: 'teams.instantiate.cwdRequired' };
  if (!isAbsoluteCwd(draft.cwd)) return { key: 'teams.instantiate.cwdAbsolute' };
  return null;
}

/**
 * 这名成员能不能移出编制。
 *
 * 判据 = `service.ts:716-724`：团队至少要有一名成员（team.yaml 的 schema 是
 * `members.min(1)`），最后一名移不掉。本地先判是为了**不给按钮**而不是"给了按钮
 * 再让内核拒"——后者是把内核的规则复制到用户的试错里。
 */
export function canRemoveMember(memberCount: number): boolean {
  return memberCount > 1;
}

/** 在册实例数：各成员位实例求和。`unmatchedInstances` 不计入——它单独一块展示。 */
export function teamInstanceCount(team: { members: readonly { instances: readonly unknown[] }[] }): number {
  let total = 0;
  for (const member of team.members) total += member.instances.length;
  return total;
}

/** 角色 → 文案键。认不出的取值原样直显（内核加角色时这里不猜标签）。 */
export function memberRoleMessageKey(role: string): MessageKey | null {
  return role === 'leader'
    ? 'teams.members.role.leader'
    : role === 'worker'
      ? 'teams.members.role.worker'
      : null;
}

// ---------------------------------------------------------------------------
// 路径装配（query 是空 strictObject：多一个参数就是 400，所以一个都不拼）
// ---------------------------------------------------------------------------

export function teamsListPath(): string {
  return '/api/teams';
}

export function teamDetailPath(name: string): string {
  return `/api/teams/${encodeURIComponent(name)}`;
}

// ---------------------------------------------------------------------------
// 写请求计划（怎么算在这里，怎么发在 team-write.ts）
// ---------------------------------------------------------------------------

export interface TeamWriteRequest {
  method: 'POST' | 'DELETE';
  path: string;
  /** 恒有值：strictObject 下"没有 body"与"空对象"不是一回事，一律发对象 */
  body: Record<string, unknown>;
}

export function createTeamRequest(draft: TeamCreateDraft): TeamWriteRequest {
  return { method: 'POST', path: teamsListPath(), body: buildCreateTeamPayload(draft) };
}

export function addMemberRequest(team: string, draft: MemberDraft): TeamWriteRequest {
  return {
    method: 'POST',
    path: `${teamDetailPath(team)}/members`,
    body: buildAddMemberPayload(draft),
  };
}

/** `removeMemberSchema` 只收 `{actor?}`；actor 不带，内核落 ACTOR_HUMAN。 */
export function removeMemberRequest(team: string, member: string): TeamWriteRequest {
  return {
    method: 'DELETE',
    path: `${teamDetailPath(team)}/members/${encodeURIComponent(member)}`,
    body: {},
  };
}

export function instantiateRequest(team: string, draft: InstantiateDraft): TeamWriteRequest {
  return {
    method: 'POST',
    path: `${teamDetailPath(team)}/instantiate`,
    body: buildInstantiatePayload(draft),
  };
}

// ---------------------------------------------------------------------------
// 订阅装配（事件只当刷新铃，不做乐观更新）
// ---------------------------------------------------------------------------

/**
 * 会改变"编制长什么样"的团队事件。
 *
 * 刻意**排除** `team.channel.message`：频道发言不动编制，把它算进刷新判据的话，
 * 一支聊得热闹的团队会让详情页反复白拉。频道消息有它自己的去处（`{kind:'team'}`
 * 时间流），不该从这里叫醒资源页。
 */
export const TEAM_ROSTER_EVENT_TYPES: readonly string[] = [
  TEAM_EVENT_TYPES.assetCreated,
  TEAM_EVENT_TYPES.memberAdded,
  TEAM_EVENT_TYPES.memberRemoved,
  TEAM_EVENT_TYPES.memberInstantiated,
];

export function isTeamRosterEvent(type: string): boolean {
  return TEAM_ROSTER_EVENT_TYPES.includes(type);
}

/** 清单页的刷新判据：只认编制类事件。 */
export function teamsListRefreshVersion(events: readonly { type: string }[]): number {
  return refreshVersion(events, isTeamRosterEvent);
}

/**
 * 详情页的刷新判据：编制类事件 **+ Agent 生命周期**。
 *
 * 后者是因为详情页逐行画着实例的 `state`：一个实例被停用/唤醒之后编制没变、
 * 但屏上那颗状态徽章就过期了。判据复用 dashboard-logic 的 `isAgentsRefreshEvent`
 * （前缀判定），不在这里再抄一份前缀。
 */
export function teamDetailRefreshVersion(events: readonly { type: string }[]): number {
  return refreshVersion(events, (type) => isTeamRosterEvent(type) || isAgentsRefreshEvent(type));
}

export interface TeamOpenInput {
  id: string;
  filter: TimelineFilter;
  since: null;
}

export const TEAMS_LIST_SUBSCRIPTION_ID = 'teams:list';

/** 清单页订阅：按事件类型过滤（跨团队，没有可用的关联字段），只要新事件。 */
export function teamsListOpenInput(): TeamOpenInput {
  return {
    id: TEAMS_LIST_SUBSCRIPTION_ID,
    filter: { types: [...TEAM_ROSTER_EVENT_TYPES] },
    since: null,
  };
}

/**
 * 详情页订阅：按 `team_id` 过滤，**不带 types**。
 *
 * 不带 types 是有意的：这条订阅要同时收编制事件与本团队 Agent 的生命周期事件，
 * 而后者的类型全集没有一个内核导出的常量（dashboard 那侧也是按前缀判的）。
 * 手抄一份类型清单在这里就是分叉的种子，所以宁可宽订、窄判——多收到的（频道
 * 消息一类）由 `teamDetailRefreshVersion` 挡掉，一次白拉都不会发生。
 */
export function teamDetailOpenInput(name: string): TeamOpenInput {
  return { id: `teams:detail:${name}`, filter: { teamId: name }, since: null };
}
