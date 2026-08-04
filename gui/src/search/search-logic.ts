/**
 * 全局搜索的纯判定层（28 号票三档 3C）。
 *
 * 与 tree.ts / create-logic.ts 同款纪律：全部 `(输入) -> 输出` 纯函数，无 DOM、
 * 无 React，node:test 直测（test/unit/gui-search.test.ts）。SearchLayer 只画，
 * 不复制这里的任何一行规则。
 *
 * ## 匹配面：标题级子串，且**刻意不按状态过滤**
 *
 * 匹配只看名字/标题（项目 name、任务 title、会话 title、团队 name），大小写不敏感
 * 的 `includes`。不搜内容——内核没有任何检索端点，"搜内容"只能靠把正文全拉下来，
 * 那是另一个数量级的账。
 *
 * 不按状态过滤是有意的：左树把了结的任务与归档的项目藏起来了（tree.ts 的
 * `isTaskSettled` 与 archived 分区），**搜索正是找它们的那条路**。搜索里再滤一遍
 * 状态，等于让"我记得有这么个任务"变成死路。
 *
 * ## 天花板：200 条窗口，窗口外的搜不到
 *
 * 三份清单来自外壳的 `TreeSources`，各自只有最近 200 条（useShellData.ts 的
 * `LIST_LIMIT`）。内核既没有检索端点，`/api/projects` 与 `/api/conversations` 连
 * keyset 游标都不暴露——所以窗口外的对象**真的搜不到**，UI 必须用 `search.truncated`
 * 说出来。{@link SEARCH_WINDOW} 是那个 200 的镜像，单测直接读 useShellData.ts 源码
 * 对拍，改了一侧忘了另一侧时红的是测试。
 */
import type { MessageKey } from '../i18n/index.js';
import type { SelectedObject } from '../shell/routing.js';
import type { TreeSources } from '../shell/tree.js';
import { LIST_LIMIT } from '../shell/useShellData.js';

/**
 * 可搜索窗口大小 = 外壳三份清单各自的条数上限。
 *
 * 3C 复核时收拢成**直接引用**：此前是镜像常量 + 单测跨文件对拍，
 * 但那份常量本来就该导出——搜索能搜到什么，取决于外壳拉了什么。
 */
export const SEARCH_WINDOW = LIST_LIMIT;

export type SearchKind = 'project' | 'task' | 'conversation' | 'team';

/** 分组渲染顺序（写死：项目 → 任务 → 会话 → 团队）。 */
export const SEARCH_KIND_ORDER: readonly SearchKind[] = [
  'project',
  'task',
  'conversation',
  'team',
];

/**
 * 组标题键，同时充当结果行右侧的类型标签——两处是同一个词（"项目"/"任务"/
 * "会话"/"团队"），没有必要为标签再钉四个键。
 */
export const SEARCH_GROUP_TITLE_KEYS: Readonly<Record<SearchKind, MessageKey>> = {
  project: 'search.group.projects',
  task: 'search.group.tasks',
  conversation: 'search.group.conversations',
  team: 'search.group.teams',
};

/**
 * 团队清单项的最小投影。团队没有 id（目录名就是标识），也没有 updatedAt——
 * 排序的次级判据对它退到名字（见 {@link compareEntries}）。
 */
export interface SearchTeamSummary {
  name: string;
}

/** `GET /api/teams` 响应里搜索用得上的部分。 */
export interface SearchTeamListResponse {
  teams: readonly { name: string }[];
  broken: readonly { name: string }[];
}

export interface SearchResult {
  /** 全层唯一键（'task:tsk_x' 形态），也是键盘高亮的定位依据 */
  key: string;
  kind: SearchKind;
  /** 对象显示名（内核产生的文本按原样展示，不进 i18n 目录） */
  label: string;
  /** 类型标签的文案键 */
  kindLabelKey: MessageKey;
  /** 点击/回车即导航的路由对象 */
  select: SelectedObject;
}

export interface SearchGroup {
  kind: SearchKind;
  titleKey: MessageKey;
  results: SearchResult[];
}

export interface SearchInput {
  /** 外壳已拉好的三份清单（各 200 条窗口） */
  sources: TreeSources;
  /** 团队清单；`null` = 还没拉到或拉失败——其余三类照常可搜，不因此整层瘫掉 */
  teams: readonly SearchTeamSummary[] | null;
  query: string;
}

// ---------------------------------------------------------------------------
// 查询归一与匹配
// ---------------------------------------------------------------------------

/**
 * 查询归一：trim + `toLocaleLowerCase`。
 *
 * 纯空白查询归一成空串，与"没输入"同义——否则一串空格会把所有标题里带空格的
 * 对象都命中，那不是任何人的本意。
 */
export function normalizeQuery(raw: string): string {
  return raw.trim().toLocaleLowerCase();
}

/**
 * 归一后的查询在标题里的首次出现位置；未命中为 -1。空查询恒为 -1
 * （空查询不产生结果，由调用方渲染 `search.hint`）。
 */
export function matchIndex(label: string, normalized: string): number {
  if (normalized === '') return -1;
  return label.toLocaleLowerCase().indexOf(normalized);
}

// ---------------------------------------------------------------------------
// 排序
// ---------------------------------------------------------------------------

function ts(iso: string): number {
  const parsed = Date.parse(iso);
  return Number.isNaN(parsed) ? 0 : parsed;
}

interface Entry {
  result: SearchResult;
  /** 命中位置（越靠前越像"就是它"） */
  at: number;
  /** 最近活动毫秒（团队没有这个字段，恒 0） */
  activity: number;
}

/**
 * 组内排序（写死的三级判据）：
 * 1. **匹配位置升序**——标题以关键词开头的排前面，这是搜索框的直觉；
 * 2. 同位置按 **updatedAt 倒序**——与左树的"最近活动优先"同一条口径；
 * 3. 再同则按标题码点升序，只为让结果**稳定**（用 `<` 而不是 localeCompare：
 *    后者的中文次序随 ICU 数据变，测试会随环境飘）。
 */
function compareEntries(a: Entry, b: Entry): number {
  if (a.at !== b.at) return a.at - b.at;
  if (a.activity !== b.activity) return b.activity - a.activity;
  if (a.result.label !== b.result.label) return a.result.label < b.result.label ? -1 : 1;
  return a.result.key < b.result.key ? -1 : a.result.key > b.result.key ? 1 : 0;
}

function sortedResults(entries: Entry[]): SearchResult[] {
  return [...entries].sort(compareEntries).map((entry) => entry.result);
}

// ---------------------------------------------------------------------------
// 分组构建
// ---------------------------------------------------------------------------

/**
 * 查询 → 四组结果。**空组不进返回值**——原型的缺陷是空组标题会留在结果区，
 * 于是"没有任何任务命中"看起来像"任务这一组还在加载"。这里从数据面上根除：
 * 组不存在，标题自然不会被渲染。
 *
 * 团队为 `null`（未拉到/拉失败）时团队组不出现，其余三组照常——搜索不因为
 * 一个端点不通就整层不可用。
 */
export function buildSearchGroups(input: SearchInput): SearchGroup[] {
  const normalized = normalizeQuery(input.query);
  if (normalized === '') return [];

  const projects: Entry[] = [];
  for (const project of input.sources.projects) {
    const at = matchIndex(project.name, normalized);
    if (at < 0) continue;
    projects.push({
      at,
      activity: ts(project.updatedAt),
      result: {
        key: `project:${project.id}`,
        kind: 'project',
        label: project.name,
        kindLabelKey: SEARCH_GROUP_TITLE_KEYS.project,
        select: { kind: 'project', id: project.id },
      },
    });
  }

  const tasks: Entry[] = [];
  for (const task of input.sources.tasks) {
    const at = matchIndex(task.title, normalized);
    if (at < 0) continue;
    tasks.push({
      at,
      activity: ts(task.updatedAt),
      result: {
        key: `task:${task.id}`,
        kind: 'task',
        label: task.title,
        kindLabelKey: SEARCH_GROUP_TITLE_KEYS.task,
        select: { kind: 'task', id: task.id },
      },
    });
  }

  const conversations: Entry[] = [];
  for (const conversation of input.sources.conversations) {
    const at = matchIndex(conversation.title, normalized);
    if (at < 0) continue;
    conversations.push({
      at,
      activity: ts(conversation.updatedAt),
      result: {
        key: `conversation:${conversation.id}`,
        kind: 'conversation',
        label: conversation.title,
        kindLabelKey: SEARCH_GROUP_TITLE_KEYS.conversation,
        select: { kind: 'conversation', id: conversation.id },
      },
    });
  }

  const teams: Entry[] = [];
  for (const team of input.teams ?? []) {
    const at = matchIndex(team.name, normalized);
    if (at < 0) continue;
    teams.push({
      at,
      activity: 0,
      result: {
        key: `team:${team.name}`,
        kind: 'team',
        label: team.name,
        kindLabelKey: SEARCH_GROUP_TITLE_KEYS.team,
        // 进**详情页**不进频道：清单点进来看的是"这个团队是什么"（3B 的两级页）
        select: { kind: 'team-detail', name: team.name },
      },
    });
  }

  const byKind: Record<SearchKind, Entry[]> = {
    project: projects,
    task: tasks,
    conversation: conversations,
    team: teams,
  };

  const groups: SearchGroup[] = [];
  for (const kind of SEARCH_KIND_ORDER) {
    const entries = byKind[kind];
    if (entries.length === 0) continue; // 空组不产出 → 空组标题不可能被渲染
    groups.push({
      kind,
      titleKey: SEARCH_GROUP_TITLE_KEYS[kind],
      results: sortedResults(entries),
    });
  }
  return groups;
}

/**
 * `GET /api/teams` 响应 → 可搜索的团队名。
 *
 * **`broken` 也收**：读不出 team.yaml 的团队目录还在，名字仍是它——而那正是
 * 用户最需要被带过去的一个（详情页会如实报错）。把它从搜索里抹掉，症状就是
 * "我明明建了这个团队，搜不到"，与 3B 清单页坚持并列展示 broken 是同一条理由。
 * 重名去重（同名不可能同时在两边，但防御一次不亏），顺序按名字升序稳定化。
 */
export function teamNamesFrom(response: SearchTeamListResponse): SearchTeamSummary[] {
  const seen = new Set<string>();
  const names: string[] = [];
  for (const item of [...response.teams, ...response.broken]) {
    if (seen.has(item.name)) continue;
    seen.add(item.name);
    names.push(item.name);
  }
  names.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  return names.map((name) => ({ name }));
}

// ---------------------------------------------------------------------------
// 键盘导航（组件只持有一个下标，怎么动在这里）
// ---------------------------------------------------------------------------

/** 分组展平成一条线性结果流（上下键与回车按它走）。 */
export function flattenResults(groups: readonly SearchGroup[]): SearchResult[] {
  const flat: SearchResult[] = [];
  for (const group of groups) flat.push(...group.results);
  return flat;
}

export function countResults(groups: readonly SearchGroup[]): number {
  let total = 0;
  for (const group of groups) total += group.results.length;
  return total;
}

/**
 * 上下键移动高亮下标：**环绕**（末尾再按下回到第一条），空结果恒 0。
 * 越界输入（结果变少了但下标还停在旧位置）一律归一到合法区间。
 */
export function moveActive(current: number, delta: number, total: number): number {
  if (total <= 0) return 0;
  const base = ((current % total) + total) % total;
  return ((base + delta) % total + total) % total;
}
