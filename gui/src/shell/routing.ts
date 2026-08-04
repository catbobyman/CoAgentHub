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
  | { kind: 'conversation'; id: string }
  | { kind: 'team'; name: string }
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
    case 'conversation':
      return `#/conversation/${encodeURIComponent(selected.id)}`;
    case 'team':
      return `#/team/${encodeURIComponent(selected.name)}`;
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
    case 'conversation':
      return rest !== undefined && rest !== '' ? { kind: 'conversation', id: rest } : null;
    case 'team':
      return rest !== undefined && rest !== '' ? { kind: 'team', name: rest } : null;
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
