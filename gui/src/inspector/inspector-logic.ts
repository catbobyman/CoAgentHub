/**
 * 检查器的纯逻辑层：订阅装配、刷新判据、成员来源解析、端点路径。
 *
 * 与 room-logic.ts 同款纪律：全部 `(输入) -> 输出` 纯函数，React 无关，
 * node:test 里穷举（test/unit/gui-inspector-*.test.ts）。检查器不 import
 * 房间的实现文件——两边并行开发，各自持有自己的规则副本入口是耦合源，
 * 所以这里的判据独立成文并独立测试。
 */

import {
  QUOTA_EVENT_TYPES,
  isQuotaRefreshEvent,
  quotaOpenInput,
  refreshVersion,
} from '../store/event-refresh.js';
import { TASK_STATUSES } from '../../../src/kernel/tasks/state-machine.js';
import { SPACE_STATUSES, type SpaceStatus } from '../../../src/kernel/spaces/state-machine.js';
import { spaceStatusMessageKey, spaceStatusTone } from '../spaces/spaces-logic.js';
import {
  agentStateMessageKey,
  agentStateTone,
  asAgentState,
  asProjectStatus,
  projectStatusMessageKey,
  projectStatusTone,
} from '../dashboard/dashboard-logic.js';
import {
  taskStatusMessageKey,
  taskStatusTone,
  type TaskStatusTone,
} from '../store/task-status.js';
import type { SelectedObject } from '../shell/routing.js';
import type { MessageKey } from '../i18n/index.js';

/** 任务检查器的订阅 id（与房间的 `room:task:<id>` 并存，同一条 WS 连接多路复用）。 */
export function inspectorSubscriptionId(taskId: string): string {
  return `inspector:task:${taskId}`;
}

/** 厂商池刷新订阅的 id。整个检查器同刻只挂一个，固定 id 即可。 */
export const QUOTA_SUBSCRIPTION_ID = 'inspector:quota';

/** 检查器那条厂商池订阅的完整装配（过滤条件与判据同源，见 store/event-refresh）。 */
export function inspectorQuotaOpenInput(): ReturnType<typeof quotaOpenInput> {
  return quotaOpenInput(QUOTA_SUBSCRIPTION_ID);
}

// 厂商池刷新判据与订阅常量已上移共享：store/event-refresh.ts。
// 那两类事件**不挂 taskId 也不挂 projectId**（额度是厂商账号级事实），必须单开
// 一条 types 过滤的订阅——驾驶舱后来在同一个坑上摔过一次，所以判据只留一份。
export { QUOTA_EVENT_TYPES, isQuotaRefreshEvent };

// 状态区的任务详情刷新判据与 TaskMetaBar 同义，已上移共享：
// store/task-refresh.ts 的 isTaskDetailRefreshEvent，这里不再持有副本。

/**
 * 参与者区需要重拉空间成员的事件。task_thread 空间的 space.* 事件带 taskId
 * （spaces/service.ts:1567 correlationOf：subjectType=task → taskId），
 * 所以任务订阅里看得到。member.added/removed/replacement_rolled_back 全归
 * `space.member.` 前缀；空间刚开出来（lifecycle.created）也拉一次。
 */
export function isMembersRefreshEvent(type: string): boolean {
  return type.startsWith('space.member.') || type === 'space.lifecycle.created';
}

/**
 * 任务 → 它的线程空间详情端点。`/api/spaces/:ref` 接受 `task:tsk_…` 形态的
 * subject 引用（space-routes.ts:106-121 + spaces/service.ts:160-184 resolve），
 * 响应 `{space, members, nextCursor, memberCount}`，成员行自带 addedBy/addedAt。
 */
export function taskSpaceDetailPath(taskId: string): string {
  return `/api/spaces/${encodeURIComponent(`task:${taskId}`)}`;
}

/** 成员的 addedBy 来源（actor 串：kernel / human / agent:<id>）。 */
export type MemberSource =
  | { kind: 'kernel' }
  | { kind: 'human' }
  | { kind: 'agent'; agentId: string }
  | { kind: 'unknown'; raw: string };

/**
 * addedBy → 来源判别。认不出的值如实透传（不猜成 kernel——猜错的审计标注
 * 比没有标注更糟）。
 */
export function memberSource(addedBy: string): MemberSource {
  const trimmed = addedBy.trim();
  if (trimmed === 'kernel') return { kind: 'kernel' };
  if (trimmed === 'human') return { kind: 'human' };
  if (trimmed.startsWith('agent:')) {
    const agentId = trimmed.slice('agent:'.length);
    if (agentId !== '') return { kind: 'agent', agentId };
  }
  return { kind: 'unknown', raw: addedBy };
}

// 展示用错误文本与房间同义，已合并到共享 helper：api/error-text.ts 的
// errorText（apiErrorShape 还原、details 保留），这里不再持有副本。

// 事件流 → 刷新版本号的实现已上移共享：store/event-refresh.ts 的 refreshVersion
// （此前驾驶舱 eventCount / 收件箱 inboxRefreshVersion 与它同体三份）。
// 检查器的既有调用点与测试仍从本模块取，行为不变。
export { refreshVersion };

// ===========================================================================
// 3A（28 号票三档）：Context / Changes / Files 三区的纯规则
// ===========================================================================

// ---- 内核只读端点的路径与响应形状（形状由主脑钉死，内核侧并行实现） ----------

/** 任务 → worktree 台账 REST 出口（3A 新端点；此前只能从事件流还原）。 */
export function taskWorktreesPath(taskId: string): string {
  return `/api/tasks/${encodeURIComponent(taskId)}/worktrees`;
}

/** 某仓 active 现场的变更文件清单（无 file 参数 = numstat 清单）。 */
export function taskWorktreeDiffPath(taskId: string, repoName: string): string {
  return `/api/tasks/${encodeURIComponent(taskId)}/worktrees/${encodeURIComponent(repoName)}/diff`;
}

/** 任务目录八项协议投影（GET /api/tasks/:id/files）。 */
export function taskFilesPath(taskId: string): string {
  return `/api/tasks/${encodeURIComponent(taskId)}/files`;
}

/** diff 清单里的一个变更文件。additions/deletions 为 null = 二进制（numstat 给 `-`）。 */
export interface DiffFileEntry {
  path: string;
  status: 'A' | 'M' | 'D';
  additions: number | null;
  deletions: number | null;
}

/** 任务目录协议的一个条目（八项序由内核端点保证，GUI 照序渲染不重排）。 */
export interface TaskFileEntry {
  name: string;
  kind: 'file' | 'dir';
  present: boolean;
  size: number | null;
  /** 仅目录：一层内的文件名清单；文件为 null */
  childNames: string[] | null;
}

// ---- 选中态判定（aria-current） -------------------------------------------

/**
 * 判 aria-current 用的选中态结构投影：只看 kind/repo/file/path 四个字段，
 * 不 import Inspector.tsx 的判别联合——纯逻辑层不依赖组件文件（并行所有权）。
 */
export interface SelectionLike {
  kind: string;
  repo?: string;
  file?: string;
  path?: string;
}

/**
 * Changes 条目是否为当前选中：选中态是 task-diff 且 repo+file 都相符。
 * task-diff 的 file 缺省（回落首个变更文件）时不点亮任何行——回落是 diff 视图
 * 的规则，检查器不复制它（复制到两处，回落规则一改就分叉）。
 */
export function isCurrentChange(selected: SelectionLike, repoName: string, file: string): boolean {
  return selected.kind === 'task-diff' && selected.repo === repoName && selected.file === file;
}

/** Files 条目是否为当前选中：选中态是 task-file 且 path 相符。 */
export function isCurrentFile(selected: SelectionLike, path: string): boolean {
  return selected.kind === 'task-file' && selected.path === path;
}

// ---- 刷新判据（事件只当刷新铃，与 isMembersRefreshEvent 同构） --------------

/**
 * Changes 区需要重拉 worktrees + diff 清单的事件：
 * - `task.worktree.*`：现场增删/清理/降级都会改变"哪些仓可查 diff"；
 * - `agent.tool.result`：Agent 每落一次工具结果，工作区就可能多了变更
 *   （没有更细的"文件变了"事件，这已是最准的铃）。
 */
export function isChangesRefreshEvent(type: string): boolean {
  return type.startsWith('task.worktree.') || type === 'agent.tool.result';
}

/**
 * Files 区需要重拉任务目录清单的事件：
 * - `task.worktree.*`：内核在建/清现场后重写 worktree.md 投影（directory.ts 头注释）；
 * - `agent.tool.result`：Worker 干活会落 plan.md / progress/ / deliverables/；
 * - `task.result.submitted`：result.md 落盘；
 * - `task.status.changed`：状态迁移伴随目录写（结算、打回附注等）。
 */
export function isFilesRefreshEvent(type: string): boolean {
  return (
    type.startsWith('task.worktree.') ||
    type === 'agent.tool.result' ||
    type === 'task.result.submitted' ||
    type === 'task.status.changed'
  );
}

// ---- 执行者工具事件订阅（3A 补的刷新铃；3C 后理由已变，见下） ---------------

/**
 * 按执行者 agentId 单开一路工具事件订阅（types 收窄到 tool.result），
 * 版本号与主订阅相加当合并铃。
 *
 * ## 这条订阅的理由 3C 之后变了，但它仍然必须在
 *
 * 3A 加它时的理由是「工具事件根本不挂 taskId，按 taskId 过滤的主订阅永远
 * 收不到」。3C 的内核改动（agents/events.ts 的 toKernelEventInput 收当前回合
 * 上下文）已经让**新产生的**工具事件带上 taskId，那句话对新事件不再成立。
 *
 * 仍然保留的原因是**改动不追溯**：3C 之前落库的工具事件永远没有 taskId，
 * 主订阅对它们依旧是瞎的。老任务的检查器要能刷新，就得留着这一路。
 * 两路的版本号相加，同一条事件被两路都收到时只是多加一次——版本号只用来
 * 触发重拉，不参与去重，多一次重拉无害。
 */
export function inspectorToolsSubscriptionId(taskId: string): string {
  return `inspector:tools:${taskId}`;
}

/** 执行者工具事件订阅的 open 输入（since:null——纯刷新铃，不回放历史）。 */
export function inspectorToolsOpenInput(
  taskId: string,
  agentId: string,
): { id: string; filter: { agentId: string; types: string[] }; since: null } {
  return {
    id: inspectorToolsSubscriptionId(taskId),
    filter: { agentId, types: ['agent.tool.result'] },
    since: null,
  };
}

// ---- Context 区行模型 ------------------------------------------------------

export type ContextBadgeTone = 'ok' | 'accent' | 'neutral';

/** Context 区一行：标签键 + 值（i18n 键或内核原文）+ 徽章色调。 */
export interface ContextRowModel {
  id: 'spec' | 'plan' | 'acceptance' | 'result';
  labelKey: MessageKey;
  value: { kind: 'key'; key: MessageKey } | { kind: 'raw'; text: string };
  tone: ContextBadgeTone;
}

/** files 清单里 plan.md 是否已产出（Context 区"执行计划"行的判据）。 */
export function isPlanPresent(entries: readonly TaskFileEntry[]): boolean {
  return entries.some((entry) => entry.name === 'plan.md' && entry.present);
}

/**
 * Context 区四行（原型行语义：只读键值行，零按钮）。
 * result.status 是内核文本（SUCCESS / FAILED …），按原样透传不翻译。
 */
export function contextRows(input: {
  spec: string | null;
  planPresent: boolean;
  requiresHumanAcceptance: boolean;
  result: { status: string } | null;
}): ContextRowModel[] {
  return [
    {
      id: 'spec',
      labelKey: 'inspector.context.spec',
      value: {
        kind: 'key',
        key: input.spec !== null ? 'inspector.context.provided' : 'inspector.context.missing',
      },
      tone: input.spec !== null ? 'ok' : 'neutral',
    },
    {
      id: 'plan',
      labelKey: 'inspector.context.plan',
      value: {
        kind: 'key',
        key: input.planPresent ? 'inspector.context.planPresent' : 'inspector.context.planMissing',
      },
      tone: input.planPresent ? 'ok' : 'neutral',
    },
    {
      id: 'acceptance',
      labelKey: 'inspector.context.acceptance',
      value: {
        kind: 'key',
        key: input.requiresHumanAcceptance
          ? 'inspector.context.acceptanceHuman'
          : 'inspector.context.acceptanceAuto',
      },
      tone: input.requiresHumanAcceptance ? 'accent' : 'neutral',
    },
    {
      id: 'result',
      labelKey: 'inspector.context.result',
      value:
        input.result !== null
          ? { kind: 'raw', text: input.result.status }
          : { kind: 'key', key: 'inspector.context.resultMissing' },
      tone: input.result !== null ? 'accent' : 'neutral',
    },
  ];
}

// ---- Changes 区行模型 ------------------------------------------------------

/** 右列统计：二进制（numstat 给 `-`）或 +N/−N 计数。 */
export type ChangeStats =
  | { kind: 'binary' }
  | { kind: 'counts'; additions: number; deletions: number };

export function changeStatsOf(file: {
  additions: number | null;
  deletions: number | null;
}): ChangeStats {
  if (file.additions === null || file.deletions === null) return { kind: 'binary' };
  return { kind: 'counts', additions: file.additions, deletions: file.deletions };
}

/**
 * 变更路径 → 文件名 + 目录路径（原型 CSS 规格：文件名在前主色，目录在后次色）。
 * 仓根文件 dirPath 为空串，视图侧不渲染次列。
 */
export function splitChangePath(path: string): { fileName: string; dirPath: string } {
  const idx = path.lastIndexOf('/');
  if (idx === -1) return { fileName: path, dirPath: '' };
  return { fileName: path.slice(idx + 1), dirPath: path.slice(0, idx) };
}

/** Changes 区一行（一个变更文件）。 */
export interface ChangeRowModel {
  repoName: string;
  path: string;
  fileName: string;
  dirPath: string;
  status: DiffFileEntry['status'];
  stats: ChangeStats;
  current: boolean;
}

/** 一个仓的 diff 清单 → 行模型（顺序照内核给的清单，不重排）。 */
export function changeRowsForRepo(
  repoName: string,
  files: readonly DiffFileEntry[],
  selected: SelectionLike,
): ChangeRowModel[] {
  return files.map((file) => {
    const { fileName, dirPath } = splitChangePath(file.path);
    return {
      repoName,
      path: file.path,
      fileName,
      dirPath,
      status: file.status,
      stats: changeStatsOf(file),
      current: isCurrentChange(selected, repoName, file.path),
    };
  });
}

// ---- Files 区行模型 --------------------------------------------------------

/** 任务目录八项 → 中文说明键的后缀（directory.ts TASK_DIR_ENTRIES 的名字集合）。 */
const FILE_DESC_SUFFIXES: readonly string[] = [
  'spec',
  'plan',
  'input',
  'progress',
  'result',
  'deliverables',
  'workspace',
  'worktree',
];

/**
 * 条目名 → 中文说明键（spec.md → inspector.files.desc.spec …）。
 * 认不出的名字返回 null（渲染时不给说明）——端点将来加条目时不白屏。
 */
export function fileDescKey(name: string): MessageKey | null {
  const bare = name.replace(/\/+$/, '').replace(/\.md$/, '');
  return FILE_DESC_SUFFIXES.includes(bare) ? (`inspector.files.desc.${bare}` as MessageKey) : null;
}

/** Files 区一行（一个协议条目；目录条目自带可点的一层子行）。 */
export interface FileRowModel {
  name: string;
  kind: TaskFileEntry['kind'];
  descKey: MessageKey | null;
  present: boolean;
  /** 可点 = present 的文件（目录本体不可点，子行才可点） */
  clickable: boolean;
  /** 目录条目的一层子项数；文件或未建目录为 null */
  count: number | null;
  /** 目录的一层子行：path = `目录名/子名`（task-file 选中态的 path） */
  children: { name: string; path: string }[];
}

export function fileRows(entries: readonly TaskFileEntry[]): FileRowModel[] {
  return entries.map((entry) => {
    const withChildren = entry.kind === 'dir' && entry.present && entry.childNames !== null;
    return {
      name: entry.name,
      kind: entry.kind,
      descKey: fileDescKey(entry.name),
      present: entry.present,
      clickable: entry.kind === 'file' && entry.present,
      count: withChildren && entry.childNames !== null ? entry.childNames.length : null,
      children:
        withChildren && entry.childNames !== null
          ? entry.childNames.map((child) => ({ name: child, path: `${entry.name}/${child}` }))
          : [],
    };
  });
}

// ===========================================================================
// 3B（28 号票三档）：会话 / 频道（团队）/ 项目 三个检查器的纯规则
//
// 三个检查器与上面的任务七区并列，各自开一条订阅、各自拉各自的 REST。判据、
// 端点路径、行模型全在这里，组件只画——与 3A 同一条纪律。
// ===========================================================================

// ---------------------------------------------------------------------------
// 展示映射的三个"认不出就原样直显"投影
//
// 色调与标签键**一律引现成的**（项目状态在 dashboard-logic、任务状态在
// store/task-status、空间状态在 spaces-logic）：同一个枚举在两处各有一份映射，
// 内核加一档时必然漏改其一，症状是同一个状态在两个面显示成不同的东西。
// 这里只补一层"线上字符串认不出怎么办"的归一——三个 as* 都返回 null，
// 调用侧原样直显内核文本，不猜标签。
// ---------------------------------------------------------------------------

/** 一个枚举值的展示投影：认得出给标签键，认不出给原文（labelKey 为 null）。 */
export interface EnumBadgeView {
  labelKey: MessageKey | null;
  /** 内核原文（labelKey 为 null 时视图直显它） */
  raw: string;
  tone: TaskStatusTone;
}

export function asSpaceStatus(value: string): SpaceStatus | null {
  return (SPACE_STATUSES as readonly string[]).includes(value) ? (value as SpaceStatus) : null;
}

/** 协作空间 status → 徽章投影（active/frozen；键与色调复用 spaces-logic）。 */
export function spaceStatusView(status: string): EnumBadgeView {
  const known = asSpaceStatus(status);
  if (known === null) return { labelKey: null, raw: status, tone: 'neutral' };
  return { labelKey: spaceStatusMessageKey(known), raw: status, tone: spaceStatusTone(known) };
}

/** 项目 status → 徽章投影（键与色调复用 dashboard-logic，驾驶舱与检查器同色）。 */
export function projectStatusView(status: string): EnumBadgeView {
  const known = asProjectStatus(status);
  if (known === null) return { labelKey: null, raw: status, tone: 'neutral' };
  return { labelKey: projectStatusMessageKey(known), raw: status, tone: projectStatusTone(known) };
}

/** Agent state → 徽章投影（键与色调复用 dashboard-logic）。 */
export function agentStateView(state: string): EnumBadgeView {
  const known = asAgentState(state);
  if (known === null) return { labelKey: null, raw: state, tone: 'neutral' };
  return { labelKey: agentStateMessageKey(known), raw: state, tone: agentStateTone(known) };
}

// ---------------------------------------------------------------------------
// Agent 画像 join（内核不做这个 join：空间成员行、项目 leader 都只给 id）
// ---------------------------------------------------------------------------

/** `GET /api/agents` 清单里检查器用得着的那部分。 */
export interface AgentProfile {
  id: string;
  name: string;
  state: string;
}

/** join 结果。found=false 时 name 落回 id、state 为 null——绝不编一个名字出来。 */
export interface AgentJoin {
  id: string;
  name: string;
  state: string | null;
  found: boolean;
}

/**
 * agentId → 画像。
 *
 * `agents` 为 null = 清单还没到（或拉失败）：与"清单到了但这个 id 不在里面"
 * 同样落回 id 展示。两种情形都不是错误——Agent 可能已被删除，而一条成员/leader
 * 记录仍指着它，那正是要如实显示 id 的时候。
 */
export function joinAgent(
  agents: ReadonlyMap<string, AgentProfile> | null,
  agentId: string,
): AgentJoin {
  const found = agents?.get(agentId);
  if (found === undefined) return { id: agentId, name: agentId, state: null, found: false };
  return { id: agentId, name: found.name, state: found.state, found: true };
}

// ---------------------------------------------------------------------------
// 会话检查器
// ---------------------------------------------------------------------------

/** 会话检查器的订阅 id（与房间的会话订阅并存，同一条 WS 多路复用）。 */
export function conversationSubscriptionId(conversationId: string): string {
  return `inspector:conversation:${conversationId}`;
}

export function conversationDetailPath(conversationId: string): string {
  return `/api/conversations/${encodeURIComponent(conversationId)}`;
}

/**
 * 会话 → 它的协作空间详情端点。
 *
 * `/api/spaces/:ref` 的 ref 显式接受 `conversation:cnv_…` 形态（space-routes.ts
 * 的 `:ref` 注释 + spaces/service.ts resolve），响应带 `space.status` 与
 * 自带 addedBy/addedAt 的 members——**会话的成员权威在这里**，不是
 * `conversation.participants`（后者没有审计字段，看不出是谁拉进来的）。
 */
export function conversationSpaceDetailPath(conversationId: string): string {
  return `/api/spaces/${encodeURIComponent(`conversation:${conversationId}`)}`;
}

/**
 * 会话检查器重拉判据。
 *
 * 两个前缀都要：`conversation.*` 管本体（改标题、物化任务、派单失败都会动
 * updatedAt 与 links），`space.*` 管线程状态与成员——会话主体空间的事件带
 * conversationId 关联（spaces/service.ts 的 correlationOf：subjectType=conversation
 * → conversationId），所以按 conversationId 过滤的这条订阅看得到它们。
 */
export function isConversationRefreshEvent(type: string): boolean {
  return type.startsWith('conversation.') || type.startsWith('space.');
}

/** `GET /api/conversations/:id` 响应里的一条关联（targetType 是内核枚举）。 */
export interface ConversationLinkLike {
  targetType: string;
  targetId: string;
}

const LINK_LABEL_KEYS: Record<string, MessageKey> = {
  project: 'inspector.conversation.link.project',
  task: 'inspector.conversation.link.task',
  team: 'inspector.conversation.link.team',
  agent: 'inspector.conversation.link.agent',
};

/**
 * 关联条目 → 导航目标。
 *
 * 注意 team 走 `name` 而不是 `id`：团队的寻址键就是目录名（AgentRecord.teamId
 * 存的也是它）。认不出的 targetType 返回 null——条目照样显示（内核有关联这件事
 * 不能瞒），只是不可点，而不是跳去一个猜出来的地址。
 */
export function conversationLinkTarget(link: ConversationLinkLike): SelectedObject | null {
  switch (link.targetType) {
    case 'project':
      return { kind: 'project', id: link.targetId };
    case 'task':
      return { kind: 'task', id: link.targetId };
    case 'team':
      return { kind: 'team', name: link.targetId };
    case 'agent':
      return { kind: 'agent', id: link.targetId };
    default:
      return null;
  }
}

/** 关联区一行：类型标签（认不出为 null，视图直显 targetType）+ 导航目标。 */
export interface ConversationLinkRow {
  targetType: string;
  targetId: string;
  labelKey: MessageKey | null;
  target: SelectedObject | null;
}

export function conversationLinkRows(
  links: readonly ConversationLinkLike[],
): ConversationLinkRow[] {
  return links.map((link) => ({
    targetType: link.targetType,
    targetId: link.targetId,
    labelKey: LINK_LABEL_KEYS[link.targetType] ?? null,
    target: conversationLinkTarget(link),
  }));
}

// ---------------------------------------------------------------------------
// 频道（团队）检查器
// ---------------------------------------------------------------------------

export function teamSubscriptionId(teamName: string): string {
  return `inspector:team:${teamName}`;
}

/**
 * 团队详情端点。**一个查询参数都不许带**：内核那条路由的 query schema 是
 * `z.strictObject({})`（team-routes.ts），带任何参数直接 400。
 */
export function teamDetailPath(teamName: string): string {
  return `/api/teams/${encodeURIComponent(teamName)}`;
}

/**
 * 团队检查器重拉判据。
 *
 * `team.*` 管编制本身（建团队/加人/去人/实例化）；`agent.lifecycle.*` 管实例——
 * 一个成员位有没有活人，是 Agent 的生死决定的，不是团队资产文件决定的。
 * 订阅按 `teamId` 过滤，两类事件都带得上（AgentRecord.teamId 存的就是团队名，
 * agents/events.ts 把它挂进关联字段；teams/service.ts 各处 append 同样带 teamId）。
 */
export function isTeamRefreshEvent(type: string): boolean {
  return type.startsWith('team.') || type.startsWith('agent.lifecycle.');
}

/** teamView.members[].instances[] 的投影（team-routes.ts 的 agentView 子集）。 */
export interface TeamInstanceLike {
  id: string;
  name: string;
  state: string;
}

/** teamView.members[] 的投影（memberView 里编制区用得着的那部分）。 */
export interface TeamMemberLike {
  name: string;
  role: string;
  vendor: string;
  instances?: TeamInstanceLike[];
}

/** 编制区一行：一个**成员位**（槽），instances 才是活人。 */
export interface TeamSlotRow {
  name: string;
  role: string;
  vendor: string;
  instances: TeamInstanceLike[];
  instanceCount: number;
  /** 有没有活实例。false = 这个位只是模板，此刻没人在岗 */
  instantiated: boolean;
}

/**
 * 成员位 → 编制行。
 *
 * 成员位是槽、`instances[]` 才是活人（room-logic.ts mentionOptionsOf 的同款判据：
 * 成员位 `dev` 实例化出来的 Agent 叫 `frontend-dev`，两个命名空间）。把"有 3 个
 * 成员位"说成"有 3 个 Agent 在干活"是这一区最容易犯的谎。
 */
export function teamSlotRows(members: readonly TeamMemberLike[]): TeamSlotRow[] {
  return members.map((member) => {
    const instances = member.instances ?? [];
    return {
      name: member.name,
      role: member.role,
      vendor: member.vendor,
      instances,
      instanceCount: instances.length,
      instantiated: instances.length > 0,
    };
  });
}

/** teamView.repos[] 的投影（exists 是内核现算的"路径此刻在不在"）。 */
export interface TeamRepoLike {
  name: string;
  path: string;
  description?: string | null;
  exists: boolean;
}

/** 管辖范围一行。statusKey 必渲染——路径没了却不说，等于让人对着空目录派单。 */
export interface TeamRepoRow {
  name: string;
  path: string;
  exists: boolean;
  statusKey: MessageKey;
  tone: TaskStatusTone;
}

export function teamRepoRows(repos: readonly TeamRepoLike[]): TeamRepoRow[] {
  return repos.map((repo) => ({
    name: repo.name,
    path: repo.path,
    exists: repo.exists,
    statusKey: repo.exists ? 'inspector.team.repoExists' : 'inspector.team.repoMissing',
    tone: repo.exists ? 'ok' : 'danger',
  }));
}

// ---------------------------------------------------------------------------
// 项目检查器
// ---------------------------------------------------------------------------

export function projectSubscriptionId(projectRef: string): string {
  return `inspector:project:${projectRef}`;
}

/**
 * 项目详情端点。query 只认 `activityLimit`（1..200），检查器不显示活动流，
 * 因此一个参数都不带——默认 20 条活动随响应回来，读了不用即可。
 */
export function projectDetailPath(projectRef: string): string {
  return `/api/projects/${encodeURIComponent(projectRef)}`;
}

/**
 * 项目检查器重拉判据：`project.*`（状态迁移、leader 换人、属性改写）与
 * `task.status.changed`（任务概况的计数直接跟着它变）。
 *
 * 刻意不含 `task.*` 全前缀：任务的高频事件（工具、消息）不改变这一区显示的任何
 * 一格，跟着它们重拉只是白烧请求（与 dashboard-logic 那条"刻意窄"同款考量）。
 */
export function isProjectRefreshEvent(type: string): boolean {
  return type.startsWith('project.') || type === 'task.status.changed';
}

/** 任务概况一行：状态 + 计数（labelKey 为 null = 内核给了个不认识的状态，直显原文）。 */
export interface TaskCountRow {
  status: string;
  labelKey: MessageKey | null;
  tone: TaskStatusTone;
  count: number;
}

/**
 * `taskCountByStatus` → 逐状态行。
 *
 * 它是 SQL 聚合的真数，但**是 Record 不是全键对象**：某状态一个任务都没有时那个
 * 键根本不存在，读它必须 `?? 0`（直接读会拿到 undefined，渲染成 "NaN" 或空白）。
 * 行序按状态机的 TASK_STATUSES；内核将来加态而目录没跟上时，taskStatusMessageKey
 * 那侧编译期就红。认不出的键（老数据/新态）追加在后面，如实显示原文，不丢。
 */
export function taskCountRows(counts: Readonly<Record<string, number>>): TaskCountRow[] {
  const rows: TaskCountRow[] = TASK_STATUSES.map((status) => ({
    status,
    labelKey: taskStatusMessageKey(status),
    tone: taskStatusTone(status),
    count: counts[status] ?? 0,
  }));
  for (const [status, count] of Object.entries(counts)) {
    if ((TASK_STATUSES as readonly string[]).includes(status)) continue;
    rows.push({ status, labelKey: null, tone: 'neutral', count: count ?? 0 });
  }
  return rows;
}

/**
 * 项目任务总数 = `taskCountByStatus` 各值之和。
 *
 * **不能拿 `tasks.length` 当总数**：那个数组内核硬编码 limit 500，项目超过 500 单
 * 时它会停在 500，而聚合计数是全量真数。认不出的状态键同样计入——总数少算一个
 * 任务，比显示一个不认识的状态名糟糕得多。
 */
export function taskCountTotal(counts: Readonly<Record<string, number>>): number {
  let total = 0;
  for (const count of Object.values(counts)) {
    if (typeof count === 'number' && Number.isFinite(count)) total += count;
  }
  return total;
}
