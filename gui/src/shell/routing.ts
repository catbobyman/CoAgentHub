/**
 * 对象路由（SPEC §12.2：视图形态由选中对象自动决定，无模式切换）。
 *
 * selectedObject 是唯一路由状态；hash 只是它的可选持久化投影（刷新/分享可回位），
 * 不引 React Router——一个可编解码的判别联合就够了。
 *
 * 纯模块：无 DOM、无 React，与 tree.ts 同层，可进 node:test。
 */

export const LIBRARY_SECTIONS = ['skills', 'mcp', 'agents', 'teams', 'repos', 'spaces'] as const;
export type LibrarySection = (typeof LIBRARY_SECTIONS)[number];

export type SelectedObject =
  /** Workspace 根节点选中态 = 工作台入口（裁决：不设显式「工作台」导航项） */
  | { kind: 'workspace' }
  | { kind: 'inbox' }
  /**
   * 新建工作页（28 号票）。唯一的"动作"伪对象：它不是领域对象，但原型与
   * 28 号票裁决 1 都把它定为整页路由——弹窗装不下双模式+选人+review 档。
   */
  | { kind: 'new-work' }
  | { kind: 'project'; id: string }
  | { kind: 'task'; id: string }
  /**
   * 任务房间的 diff 子模式（28 号票三档 3A）：查看某执行现场的代码变更。
   * file 缺省时视图落到第一个变更文件（原型 DiffPreview 的回落规则）。
   */
  | { kind: 'task-diff'; id: string; repo: string; file?: string }
  /** 任务目录文件预览（3A）：path 是任务目录内的相对路径（如 plan.md、progress/01.md） */
  | { kind: 'task-file'; id: string; path: string }
  | { kind: 'conversation'; id: string }
  /** 团队频道时间流（人声三档投递在这里；26 号票） */
  | { kind: 'team'; name: string }
  /**
   * 团队资源详情页（28 号票三档 3B）：编制、实例、管辖仓库与团队管理三件事。
   * 与 `team`（频道时间流）分开寻址——清单点进来看的是"这个团队是什么"，
   * 频道看的是"这个团队在说什么"，两件事不该共用一个地址。
   */
  | { kind: 'team-detail'; name: string }
  /** Agent 资源详情页（17 号票；入口在资源库 Agents 清单） */
  | { kind: 'agent'; id: string }
  /** Repository 资源详情页（17 号票；入口在资源库 Repos 清单） */
  | { kind: 'repo'; name: string }
  /** 协作空间资源详情页（27 号票；入口在资源库 Spaces 清单。SPEC §12.2 独立一行） */
  | { kind: 'space'; id: string }
  | { kind: 'library'; section: LibrarySection }
  | { kind: 'settings' };

/** 编成 '#/task/tsk_x' 形态的 hash（含前导 #）。 */
export function encodeHash(selected: SelectedObject): string {
  switch (selected.kind) {
    case 'workspace':
      return '#/';
    case 'inbox':
      return '#/inbox';
    case 'new-work':
      return '#/new-work';
    case 'project':
      return `#/project/${encodeURIComponent(selected.id)}`;
    case 'task':
      return `#/task/${encodeURIComponent(selected.id)}`;
    case 'task-diff':
      // file 含路径分隔符，encodeURIComponent 会把 / 编成 %2F，保持单段
      return selected.file !== undefined
        ? `#/task-diff/${encodeURIComponent(selected.id)}/${encodeURIComponent(selected.repo)}/${encodeURIComponent(selected.file)}`
        : `#/task-diff/${encodeURIComponent(selected.id)}/${encodeURIComponent(selected.repo)}`;
    case 'task-file':
      return `#/task-file/${encodeURIComponent(selected.id)}/${encodeURIComponent(selected.path)}`;
    case 'conversation':
      return `#/conversation/${encodeURIComponent(selected.id)}`;
    case 'team':
      return `#/team/${encodeURIComponent(selected.name)}`;
    case 'team-detail':
      return `#/team-detail/${encodeURIComponent(selected.name)}`;
    case 'agent':
      return `#/agent/${encodeURIComponent(selected.id)}`;
    case 'repo':
      return `#/repo/${encodeURIComponent(selected.name)}`;
    case 'space':
      return `#/space/${encodeURIComponent(selected.id)}`;
    case 'library':
      return `#/library/${selected.section}`;
    case 'settings':
      return '#/settings';
  }
}

/** hash → 选中对象；认不出（含空串）返回 null，调用方落默认（workspace）。 */
export function decodeHash(hash: string): SelectedObject | null {
  const path = hash.replace(/^#\/?/, '');
  if (path === '') return { kind: 'workspace' };
  const segments = path.split('/');
  const head = segments[0];
  const rest = segments[1] !== undefined ? decodeURIComponent(segments[1]) : undefined;
  switch (head) {
    case 'inbox':
      return { kind: 'inbox' };
    case 'new-work':
      return { kind: 'new-work' };
    case 'settings':
      return { kind: 'settings' };
    case 'project':
      return rest !== undefined && rest !== '' ? { kind: 'project', id: rest } : null;
    case 'task':
      return rest !== undefined && rest !== '' ? { kind: 'task', id: rest } : null;
    case 'task-diff': {
      if (rest === undefined || rest === '') return null;
      const repo = segments[2] !== undefined ? decodeURIComponent(segments[2]) : '';
      if (repo === '') return null;
      const file = segments[3] !== undefined ? decodeURIComponent(segments[3]) : '';
      return file !== ''
        ? { kind: 'task-diff', id: rest, repo, file }
        : { kind: 'task-diff', id: rest, repo };
    }
    case 'task-file': {
      if (rest === undefined || rest === '') return null;
      const filePath = segments[2] !== undefined ? decodeURIComponent(segments[2]) : '';
      return filePath !== '' ? { kind: 'task-file', id: rest, path: filePath } : null;
    }
    case 'conversation':
      return rest !== undefined && rest !== '' ? { kind: 'conversation', id: rest } : null;
    case 'team':
      return rest !== undefined && rest !== '' ? { kind: 'team', name: rest } : null;
    case 'team-detail':
      return rest !== undefined && rest !== '' ? { kind: 'team-detail', name: rest } : null;
    case 'agent':
      return rest !== undefined && rest !== '' ? { kind: 'agent', id: rest } : null;
    case 'repo':
      return rest !== undefined && rest !== '' ? { kind: 'repo', name: rest } : null;
    case 'space':
      return rest !== undefined && rest !== '' ? { kind: 'space', id: rest } : null;
    case 'library':
      return (LIBRARY_SECTIONS as readonly string[]).includes(rest ?? '')
        ? { kind: 'library', section: rest as LibrarySection }
        : null;
    default:
      return null;
  }
}

/** 两个选中对象是否指同一处（hash 回写去抖用）。 */
export function sameSelection(a: SelectedObject, b: SelectedObject): boolean {
  return encodeHash(a) === encodeHash(b);
}
