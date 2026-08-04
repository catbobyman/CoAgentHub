/**
 * 协作空间面的纯逻辑层（27 号票）。
 *
 * 与 dashboard-logic / inbox-logic / room-logic 同款纪律：全部 `(输入) -> 输出`
 * 纯函数，React 无关，node:test 直测（test/unit/gui-spaces-logic.test.ts、
 * test/unit/gui-spaces-writability.test.ts）。组件只画，不复制任何一行规则。
 *
 * ## 枚举与分权判据一律 import 内核，不在这里抄
 *
 * `SPACE_KINDS` / `SPACE_ORIGINS` / `SPACE_STATUSES` / `SPACE_MEMBER_TYPES` /
 * `SPACE_SUBJECT_TYPES` 与 `memberEditPolicy` / `spaceStatusPolicy` /
 * `assertSpaceTransition` 的唯一真相在 `src/kernel/spaces/state-machine.ts`
 * （16-api-surface.md §5 白名单：该文件只 import shared/errors 与 events/types，
 * 传递依赖里没有 node: 内建，浏览器可安全打包）。
 *
 * 抄一份迁移表的代价不是多写几行，而是内核与 GUI 对同一个空间给出不同答案——
 * 症状是按钮亮着、点下去被拒，或者按钮灰着、其实做得成。两种都属于本项目红线。
 *
 * ## 事件只当刷新铃
 *
 * `space.*` 事件到达只触发重拉（`refreshVersion` 复用 store/event-refresh.ts
 * 那一份），不做乐观更新：一次加成员到底落没落地只有内核说了算。
 */
import { ACTOR_HUMAN } from '../../../src/kernel/events/types.js';
import { SPACE_EVENT_TYPES } from '../../../src/kernel/spaces/events.js';
import {
  assertSpaceTransition,
  formatMemberRef,
  memberEditPolicy,
  spaceStatusPolicy,
  SPACE_KINDS,
  SPACE_MEMBER_TYPES,
  SPACE_ORIGINS,
  SPACE_STATUSES,
  SPACE_SUBJECT_TYPES,
  type SpaceKind,
  type SpaceMemberRef,
  type SpaceMemberType,
  type SpaceOrigin,
  type SpaceStatus,
  type SpaceSubjectType,
  type SpaceTrigger,
} from '../../../src/kernel/spaces/state-machine.js';
import type { Reachability } from '../../../src/kernel/spaces/reachability.js';
import { isLimitReached, isWindowTruncated } from '../dashboard/dashboard-logic.js';
import { refreshVersion } from '../store/event-refresh.js';
import type { TimelineFilter } from '../store/timeline.js';
import type { TaskStatusTone } from '../store/task-status.js';
import type { SelectedObject } from '../shell/routing.js';
import type { MessageKey } from '../i18n/index.js';

export type { Reachability };

// ---------------------------------------------------------------------------
// 线上形状（响应投影；字段一律小驼峰，与 spaces/types.ts 对齐）
// ---------------------------------------------------------------------------

/** SpaceRecord 的线上形态（src/kernel/spaces/types.ts）。 */
export interface SpaceView {
  id: string;
  title: string;
  kind: SpaceKind;
  origin: SpaceOrigin;
  status: SpaceStatus;
  createdBy: string;
  subjectType: SpaceSubjectType;
  subjectId: string;
  createdAt: string;
  updatedAt: string;
}

/** SpaceMemberRecord：**addedBy / addedAt 是审计字段，逐行必须显示**（SPEC 点名）。 */
export interface SpaceMemberView {
  type: SpaceMemberType;
  id: string;
  /** human / agent:<id> / kernel */
  addedBy: string;
  addedAt: string;
}

/** 成员枚举的 keyset 游标（主键的后两段）。 */
export interface MemberCursorView {
  type: SpaceMemberType;
  id: string;
}

/** `GET /api/spaces` → `{spaces, count}`；**count 是本页条数，不是总数**。 */
export interface SpaceListResponse {
  spaces: SpaceView[];
  count: number;
}

/** `GET /api/spaces/:ref` → SpaceDetail（第一页成员 + SQL 聚合的 memberCount）。 */
export interface SpaceDetailResponse {
  space: SpaceView;
  members: SpaceMemberView[];
  nextCursor: MemberCursorView | null;
  memberCount: number;
}

/** `GET /api/spaces/:ref/members` → keyset 页 + SQL 聚合总数。 */
export interface SpaceMembersResponse {
  spaceId: string;
  members: SpaceMemberView[];
  nextCursor: MemberCursorView | null;
  memberCount: number;
}

// ---------------------------------------------------------------------------
// 订阅装配（WS 事件只当刷新铃；id 自命名空间，撞 id 会抛）
// ---------------------------------------------------------------------------

/** 空间域的全部事件类型。取自内核常量表，不在这里手抄字符串。 */
export const SPACE_EVENT_TYPE_LIST: readonly string[] = Object.values(SPACE_EVENT_TYPES);

/**
 * 需要重拉的事件判据。
 *
 * 用**类型全集**而不是 `startsWith('space.')`：前者在内核加一档事件时由
 * Object.values 自动跟上，后者会把将来任何以 space. 开头的别域事件也算进来。
 */
export function isSpaceRefreshEvent(type: string): boolean {
  return SPACE_EVENT_TYPE_LIST.includes(type);
}

/** 事件流 → 刷新版本号（复用 store/event-refresh.ts 的那一份计数，不再写第二份）。 */
export function spaceRefreshVersion(events: readonly { type: string }[]): number {
  return refreshVersion(events, isSpaceRefreshEvent);
}

export const SPACES_LIST_SUBSCRIPTION_ID = 'spaces:list';

export interface SpaceOpenInput {
  id: string;
  filter: TimelineFilter;
  since: null;
}

/** 清单页订阅：按事件类型过滤（空间不是一个可过滤的关联字段），只要新事件。 */
export function spacesListOpenInput(): SpaceOpenInput {
  return {
    id: SPACES_LIST_SUBSCRIPTION_ID,
    filter: { types: [...SPACE_EVENT_TYPE_LIST] },
    since: null,
  };
}

/**
 * 详情页订阅：类型过滤 **+ 锚定对象的关联字段**。
 *
 * 空间事件挂在它 subject 的关联字段上（`conversation_id` / `project_id` /
 * `task_id`，见 spaces/service.ts 的 correlationOf），events 表没有 space_id 一列。
 * 所以"只收这个空间的事件"只能这么订——否则详情页会被别的空间的成员变动
 * 反复叫醒，每次都白拉一趟。
 */
export function spaceDetailOpenInput(space: {
  id: string;
  subjectType: SpaceSubjectType;
  subjectId: string;
}): SpaceOpenInput {
  return {
    id: `spaces:detail:${space.id}`,
    filter: { ...subjectFilter(space.subjectType, space.subjectId), types: [...SPACE_EVENT_TYPE_LIST] },
    since: null,
  };
}

function subjectFilter(subjectType: SpaceSubjectType, subjectId: string): TimelineFilter {
  switch (subjectType) {
    case 'conversation':
      return { conversationId: subjectId };
    case 'project':
      return { projectId: subjectId };
    case 'task':
      return { taskId: subjectId };
  }
}

// ---------------------------------------------------------------------------
// 路径装配（全部 strictObject：多传一个查询参数就是 400，所以只放已知键）
// ---------------------------------------------------------------------------

/** 清单页页大小。schema 允许 1..1000，取 100 是"一屏能翻完 + 请求不肥"的折中。 */
export const SPACES_PAGE_LIMIT = 100;
/** 成员页大小。同上；详情页第一页由 `GET /api/spaces/:ref` 的 memberLimit 决定。 */
export const MEMBERS_PAGE_LIMIT = 100;

export interface SpacesListQuery {
  kind?: SpaceKind | null;
  status?: SpaceStatus | null;
  /** keyset 游标：只要 id 严格小于它的行（order=desc，id 字典序即时间序） */
  afterId?: string | null;
  limit?: number;
}

export function spacesListPath(query: SpacesListQuery = {}): string {
  const params = new URLSearchParams();
  if (query.kind != null) params.set('kind', query.kind);
  if (query.status != null) params.set('status', query.status);
  if (query.afterId != null && query.afterId !== '') params.set('afterId', query.afterId);
  // order 显式给出：默认值是 store 的实现细节，写死在这里才不会随内核默认值漂移
  params.set('order', 'desc');
  params.set('limit', String(query.limit ?? SPACES_PAGE_LIMIT));
  return `/api/spaces?${params.toString()}`;
}

export function spaceDetailPath(ref: string, memberLimit = MEMBERS_PAGE_LIMIT): string {
  return `/api/spaces/${encodeURIComponent(ref)}?memberLimit=${String(memberLimit)}`;
}

/**
 * 成员分页。**afterType 与 afterId 必须成对**（内核显式校验：它们是主键的后两段，
 * 只给一个会 400）。
 */
export function spaceMembersPath(
  ref: string,
  options: { after?: MemberCursorView | null; limit?: number } = {},
): string {
  const params = new URLSearchParams();
  if (options.after != null) {
    params.set('afterType', options.after.type);
    params.set('afterId', options.after.id);
  }
  params.set('limit', String(options.limit ?? MEMBERS_PAGE_LIMIT));
  return `/api/spaces/${encodeURIComponent(ref)}/members?${params.toString()}`;
}

/**
 * 可达性查询：**判据在内核，GUI 只负责把问题问出去**（票上第 4 条验收）。
 *
 * 注意端点的真实语义是**两两判定**（from/to 各一个成员引用），不是"候选清单"：
 * 候选池另有来源（Agent 清单 / 团队清单），这条端点回答的是"这两位现在能不能
 * 互相发消息"。见 src/kernel/api/space-routes.ts 的 `/api/spaces/reachability`。
 */
export function reachabilityPath(from: SpaceMemberRef, to: SpaceMemberRef): string {
  const params = new URLSearchParams();
  params.set('from', formatMemberRef(from));
  params.set('to', formatMemberRef(to));
  return `/api/spaces/reachability?${params.toString()}`;
}

// ---------------------------------------------------------------------------
// 写请求的映射（方法 + 路径 + 请求体一处定义，组件只执行）
// ---------------------------------------------------------------------------

export interface SpaceWriteRequest {
  method: 'POST' | 'DELETE';
  path: string;
  /**
   * 请求体。值类型是 unknown 而不是 string：建空间的 `members` 是字符串数组
   * （3B），把它硬塞进 Record<string,string> 只能靠 JSON 预串一次，那等于在
   * GUI 里再造一层序列化。
   */
  body: Record<string, unknown>;
}

/** 加成员：`POST /api/spaces/:ref/members`，actor 由服务端默认成 human。 */
export function addMemberRequest(
  spaceRef: string,
  member: SpaceMemberRef,
  note: string,
): SpaceWriteRequest {
  const trimmed = note.trim();
  return {
    method: 'POST',
    path: `/api/spaces/${encodeURIComponent(spaceRef)}/members`,
    // note 留空就不传：strictObject 收 nullish，但传一个空串等于往事件流里塞噪音
    body: { member: formatMemberRef(member), ...(trimmed === '' ? {} : { note: trimmed }) },
  };
}

/**
 * 移除成员：`DELETE /api/spaces/:ref/members/:member`。
 *
 * 没有"整体覆盖成员名单"的端点，这是内核有意为之：一次 PUT 无法回答
 * "是谁把它移出去的"（space-routes.ts 顶部注释）。
 */
export function removeMemberRequest(
  spaceRef: string,
  member: SpaceMemberRef,
  note = '',
): SpaceWriteRequest {
  const trimmed = note.trim();
  return {
    method: 'DELETE',
    path: `/api/spaces/${encodeURIComponent(spaceRef)}/members/${encodeURIComponent(
      formatMemberRef(member),
    )}`,
    body: trimmed === '' ? {} : { note: trimmed },
  };
}

/** 冻结 / 解冻：状态只能经这两条迁移，没有直写状态的端点。 */
export function transitionRequest(
  spaceRef: string,
  trigger: SpaceTrigger,
  note = '',
): SpaceWriteRequest {
  const trimmed = note.trim();
  return {
    method: 'POST',
    path: `/api/spaces/${encodeURIComponent(spaceRef)}/${trigger}`,
    body: trimmed === '' ? {} : { note: trimmed },
  };
}

// ---------------------------------------------------------------------------
// 建空间（28 号票三档 3B）：人的编排入口，POST /api/spaces
// ---------------------------------------------------------------------------

/** createSpaceSchema 的 title 上限（z.string().min(1).max(200)）。 */
export const SPACE_TITLE_MAX = 200;

/** createSpaceSchema 的 members 条数上限（z.array(memberRef).max(200)）。 */
export const SPACE_MEMBERS_MAX = 200;

/**
 * 建空间的请求体。
 *
 * **只有 title / actor / members / idempotencyKey 四个键**（createSpaceSchema，
 * schemas.ts:626-640）。`kind` / `status` / `origin` 一个都不能传——不是"传了没用"
 * 而是 strictObject 直接 400：人建的空间恒为会话空间，状态只能经状态机迁移。
 * actor 也不传：REST 的默认 actor 就是 human，显式传一遍等于在 GUI 里多留一处
 * 会漂移的默认值。
 */
export type CreateSpacePayload = { title: string; members?: string[] };

/**
 * 装配建空间的请求体。
 *
 * - title 先 trim 再截到 200（超一个字就被 max(200) 拒）；
 * - members **为空时不带这个键**：`members: []` 与不传在内核里同义（创建者恒被
 *   加入，service.ts:1617-1633），但空数组是往 strictObject 里塞的一个纯噪音键；
 * - 成员一律经 {@link memberKey}（= 内核的 formatMemberRef）成串，`human` 是裸串
 *   ——写成 `human:` 会被 parseMemberRef 的 `sep === length-1` 分支判成 400。
 */
export function buildCreateSpacePayload(input: {
  title: string;
  members: readonly SpaceMemberRef[];
}): CreateSpacePayload {
  const title = input.title.trim().slice(0, SPACE_TITLE_MAX);
  const members = input.members.slice(0, SPACE_MEMBERS_MAX).map(memberKey);
  return { title, ...(members.length === 0 ? {} : { members }) };
}

/** 建空间：`POST /api/spaces`，与增删成员/冻结同走 runSpaceWrite 这一条通道。 */
export function createSpaceRequest(input: {
  title: string;
  members: readonly SpaceMemberRef[];
}): SpaceWriteRequest {
  return { method: 'POST', path: '/api/spaces', body: buildCreateSpacePayload(input) };
}

/** title 必填且 ≤200（trim 后判定，与发出去的值同源）。 */
export function spaceTitleValid(title: string): boolean {
  const trimmed = title.trim();
  return trimmed !== '' && trimmed.length <= SPACE_TITLE_MAX;
}

/**
 * `POST /api/spaces` 的响应：SpaceDetail 摊平 + 一条 conversation
 * （space-routes.ts:81-83；201）。空间与它的会话线程是一起诞生的。
 */
export interface SpaceCreatedResponse extends SpaceDetailResponse {
  conversation: { id: string };
}

// ---------------------------------------------------------------------------
// 三档可写性：本票的核心判据
// ---------------------------------------------------------------------------

/**
 * 状态机允不允许这次迁移。
 *
 * 借 {@link assertSpaceTransition} 的抛错来问，**刻意不在这里重列一张
 * from/to 表**：重列的那张表迟早与内核那张分叉，而分叉的症状是按钮亮着、
 * 点下去被拒（或者反过来）。异常在这里是"不允许"的表达方式，不是错误。
 */
export function canTransition(from: SpaceStatus, trigger: SpaceTrigger): boolean {
  try {
    assertSpaceTransition(from, trigger);
    return true;
  } catch {
    return false;
  }
}

/**
 * 人在这个空间上能做什么（GUI 的操作者恒是人，SPEC §5：人是最高协调者）。
 *
 * 三档来自 SPEC 与 24 号票，判据全部转述自内核的两个纯函数，不新造规则：
 *
 * | kind | 成员增删 | 冻结/解冻 | 依据 |
 * |---|---|---|---|
 * | `conversation` | ✅（active 时） | ✅ | memberEditPolicy ≠ derived；spaceStatusPolicy = manual |
 * | `project` | ✅（active 时） | ❌ | 同上；状态跟着项目走（kernel 驱动） |
 * | `task_thread` | ❌ **任何时候都不给按钮** | ❌ | memberEditPolicy = derived |
 *
 * 冻结态另有一层：`assertMayEditMembers` 对非 allowFrozen 的调用会拒
 * （spaces/service.ts），所以冻结的会话空间只剩「解冻」一个动作。**不给按钮**
 * 与「给了按钮但会被拒」不是一回事：后者是把内核的规则复制到用户的试错里。
 */
export interface SpaceWritePolicy {
  canAddMember: boolean;
  canRemoveMember: boolean;
  canFreeze: boolean;
  canUnfreeze: boolean;
  /** 成员只读时说明为什么；可写时为 null */
  memberReadonlyKey: MessageKey | null;
  /** 状态由内核跟着 subject 驱动时的说明；手工档为 null */
  statusNoteKey: MessageKey | null;
}

export function spaceWritePolicy(space: {
  kind: SpaceKind;
  origin: SpaceOrigin;
  status: SpaceStatus;
}): SpaceWritePolicy {
  const editPolicy = memberEditPolicy(space);
  const derived = editPolicy === 'derived';
  const frozen = space.status === 'frozen';
  const manualStatus = spaceStatusPolicy(space.kind) === 'manual';
  // 人恒可编辑非 derived 的空间：human_only 与 human_and_agent_members 两档
  // 都把人放行（assertMayEditMembers：isHumanActor 直接 return）。
  const membersEditable = !derived && !frozen;
  return {
    canAddMember: membersEditable,
    canRemoveMember: membersEditable,
    canFreeze: manualStatus && canTransition(space.status, 'freeze'),
    canUnfreeze: manualStatus && canTransition(space.status, 'unfreeze'),
    memberReadonlyKey: derived
      ? 'spaces.write.derivedNote'
      : frozen
        ? 'spaces.write.frozenNote'
        : null,
    statusNoteKey: manualStatus ? null : 'spaces.write.kernelStatusNote',
  };
}

// ---------------------------------------------------------------------------
// 窗口截断：不许把窗口内条数当总数
// ---------------------------------------------------------------------------

/**
 * 成员窗口有没有列全。**两条判据取或**：
 *
 * - `nextCursor !== null`：内核明说还有下一页；
 * - `shown < memberCount`：SQL 聚合的真数比屏上多（17 号票踩过的坑——
 *   把窗口内条数当总数，然后静默截断）。
 *
 * 单看 nextCursor 不够：并发加成员会让"这一页刚好取完"与"确实还有"重合。
 */
export function isMemberWindowTruncated(
  shown: number,
  memberCount: number,
  nextCursor: MemberCursorView | null,
): boolean {
  return nextCursor !== null || isWindowTruncated(shown, memberCount);
}

/**
 * 空间清单这一页是不是装满了。
 *
 * `GET /api/spaces` 的 `count` **就是 `spaces.length`**（space-routes.ts:57），
 * 没有总数字段——所以"装满即可能还有"是这里唯一诚实的说法，绝不能把 count
 * 显示成"共 N 个空间"（16-api-surface.md §6 硬约束 4：count 含义要分辨）。
 */
export function isSpacePageFull(shown: number, limit: number = SPACES_PAGE_LIMIT): boolean {
  return isLimitReached(shown, limit);
}

/** 下一页的 keyset 游标：本页最后一行的 id；本页为空则没有下一页。 */
export function nextSpaceCursor(spaces: readonly SpaceView[]): string | null {
  const last = spaces[spaces.length - 1];
  return last === undefined ? null : last.id;
}

/** 追加下一页并按 id 去重（重叠由并发写造成，重复行会让 React key 撞车）。 */
export function appendSpacePage(
  loaded: readonly SpaceView[],
  page: readonly SpaceView[],
): SpaceView[] {
  const seen = new Set(loaded.map((space) => space.id));
  return [...loaded, ...page.filter((space) => !seen.has(space.id))];
}

/** 成员同款去重追加（键是 type+id，即成员表主键的后两段）。 */
export function appendMemberPage(
  loaded: readonly SpaceMemberView[],
  page: readonly SpaceMemberView[],
): SpaceMemberView[] {
  const seen = new Set(loaded.map(memberKey));
  return [...loaded, ...page.filter((member) => !seen.has(memberKey(member)))];
}

/** 成员的稳定键：`human` / `agent:<id>` / `team:<name>`（内核的 actor 形态）。 */
export function memberKey(member: SpaceMemberRef): string {
  return formatMemberRef(member);
}

/**
 * 成员的展示文本。与 {@link memberKey} 同一个函数是有意的：屏上看到的引用
 * 必须与 CLI 里能直接粘贴的引用一模一样（`coagent space remove <空间> <这一串>`）。
 */
export const memberRefText = memberKey;

/**
 * GUI 的操作者恒是人（SPEC §5：人是最高协调者，也是 REST 的默认 actor）。
 * 可达性查询的 from 端、以及"我在不在这个空间里"都用它。
 */
export const HUMAN_MEMBER: SpaceMemberRef = { type: 'human', id: ACTOR_HUMAN };

// ---------------------------------------------------------------------------
// 展示映射（Record 而不是 switch：内核加一档枚举而目录没加键时，这里编译期红）
// ---------------------------------------------------------------------------

const KIND_KEYS: Record<SpaceKind, MessageKey> = {
  conversation: 'spaces.kind.conversation',
  project: 'spaces.kind.project',
  task_thread: 'spaces.kind.task_thread',
};

const ORIGIN_KEYS: Record<SpaceOrigin, MessageKey> = {
  kernel: 'spaces.origin.kernel',
  human: 'spaces.origin.human',
  agent: 'spaces.origin.agent',
};

const STATUS_KEYS: Record<SpaceStatus, MessageKey> = {
  active: 'spaces.status.active',
  frozen: 'spaces.status.frozen',
};

const MEMBER_TYPE_KEYS: Record<SpaceMemberType, MessageKey> = {
  human: 'spaces.memberType.human',
  agent: 'spaces.memberType.agent',
  team: 'spaces.memberType.team',
};

const SUBJECT_KEYS: Record<SpaceSubjectType, MessageKey> = {
  conversation: 'spaces.subject.conversation',
  project: 'spaces.subject.project',
  task: 'spaces.subject.task',
};

export function spaceKindMessageKey(kind: SpaceKind): MessageKey {
  return KIND_KEYS[kind];
}

export function spaceOriginMessageKey(origin: SpaceOrigin): MessageKey {
  return ORIGIN_KEYS[origin];
}

export function spaceStatusMessageKey(status: SpaceStatus): MessageKey {
  return STATUS_KEYS[status];
}

export function spaceMemberTypeMessageKey(type: SpaceMemberType): MessageKey {
  return MEMBER_TYPE_KEYS[type];
}

export function spaceSubjectMessageKey(subjectType: SpaceSubjectType): MessageKey {
  return SUBJECT_KEYS[subjectType];
}

/** frozen 必须一眼看得出来（票上第 1 条验收：frozen 如实标注）。 */
export function spaceStatusTone(status: SpaceStatus): TaskStatusTone {
  return status === 'frozen' ? 'warn' : 'ok';
}

/** 来源色调：内核自动开的与人/Agent 建的在排查时意义完全不同，给不同的重量。 */
export function spaceOriginTone(origin: SpaceOrigin): TaskStatusTone {
  return origin === 'human' ? 'accent' : 'neutral';
}

/**
 * 锚定对象 → 选中态（点进 A 时间流）。
 *
 * 空间自己**没有消息流**（SPEC §12.2 明写、state-machine.ts 顶部注释），
 * 所以详情页唯一的"看消息"入口就是这条：把人送到 subject 的时间流上。
 */
export function subjectSelection(
  subjectType: SpaceSubjectType,
  subjectId: string,
): SelectedObject {
  switch (subjectType) {
    case 'conversation':
      return { kind: 'conversation', id: subjectId };
    case 'project':
      return { kind: 'project', id: subjectId };
    case 'task':
      return { kind: 'task', id: subjectId };
  }
}

// ---------------------------------------------------------------------------
// 候选池（人无边界；已在空间里的成员从候选里剔掉，但窗口没列全时要说清）
// ---------------------------------------------------------------------------

export interface MemberCandidate {
  member: SpaceMemberRef;
  /** 展示名：Agent 的 name / 团队名 */
  label: string;
  /** 已在（已知的）成员窗口里 */
  alreadyIn: boolean;
}

/**
 * 候选清单：Agent 与团队各一批，标注"已在空间里"而不是直接抹掉。
 *
 * 抹掉的话，成员窗口没列全时会出现"它明明在里面、候选里却没有"的错觉。
 * 标注 + 禁用是诚实的做法；而且窗口没列全时调用方还要补一句提醒
 * （`spaces.candidates.dedupeCaveat`）。
 */
export function memberCandidates(input: {
  agents: readonly { id: string; name: string }[];
  teams: readonly { name: string }[];
  knownMembers: readonly SpaceMemberRef[];
}): MemberCandidate[] {
  const known = new Set(input.knownMembers.map(memberKey));
  const agents = input.agents.map((agent): MemberCandidate => {
    const member: SpaceMemberRef = { type: 'agent', id: agent.id };
    return { member, label: agent.name, alreadyIn: known.has(memberKey(member)) };
  });
  const teams = input.teams.map((team): MemberCandidate => {
    const member: SpaceMemberRef = { type: 'team', id: team.name };
    return { member, label: team.name, alreadyIn: known.has(memberKey(member)) };
  });
  return [...agents, ...teams];
}

// ---------------------------------------------------------------------------
// 枚举全集（筛选器用；顺序即内核声明顺序，不在 GUI 里重排）
// ---------------------------------------------------------------------------

export const SPACE_KIND_OPTIONS: readonly SpaceKind[] = SPACE_KINDS;
export const SPACE_STATUS_OPTIONS: readonly SpaceStatus[] = SPACE_STATUSES;
export const SPACE_ORIGIN_OPTIONS: readonly SpaceOrigin[] = SPACE_ORIGINS;
export const SPACE_MEMBER_TYPE_OPTIONS: readonly SpaceMemberType[] = SPACE_MEMBER_TYPES;
export const SPACE_SUBJECT_OPTIONS: readonly SpaceSubjectType[] = SPACE_SUBJECT_TYPES;

export type {
  SpaceKind,
  SpaceMemberRef,
  SpaceMemberType,
  SpaceOrigin,
  SpaceStatus,
  SpaceSubjectType,
  SpaceTrigger,
};
