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

// ---- 执行者工具事件订阅（主脑复核修正） ------------------------------------

/**
 * 工具事件**不挂 taskId**（agents/events.ts 的 toKernelEventInput 只挂
 * agentId/teamId/projectId）——按 taskId 过滤的主订阅永远收不到
 * `agent.tool.result`，上面两个判据里它形同虚设。修法：按执行者 agentId
 * 单开一路订阅（types 收窄到 tool.result），版本号与主订阅相加当合并铃。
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
