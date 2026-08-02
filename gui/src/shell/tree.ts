/**
 * 左树构建（SPEC §12.1）：REST fixture → 树节点的**纯函数**。
 *
 * 写成纯函数正是为了 node:test 直测（test/unit/gui-shell-tree.test.ts）：
 * 排序、节点不重复、独立工作的归属判定、已归档分区，全部在 DOM 无关层穷举。
 * Sidebar 组件只负责把这里的产物画出来。
 *
 * 结构（树深≤3：分区 → 项目 → 任务）：
 * - 工作：收件箱（badge 用 /api/inbox 响应的 count 字段——它是投影总数，不许自己数 items）
 * - 项目：非 archived 项目按最近活动排序；子节点 = 该项目的未了结任务
 * - 独立工作：无 projectId 的未了结任务 + open 会话，按最近活动排序
 * - 已归档：status=archived 的项目（叶子）
 *
 * 归属判定的一条防丢规则：任务的 projectId 指向**树上不存在的项目**
 * （项目已归档/已删除但任务还活着）时归入独立工作——一个活任务不该因为
 * 项目下架而从导航里消失（消失 = 静默，比放错分区贵得多）。
 * 节点不重复由分区互斥保证：每个任务恰好落一处（命中项目 xor 独立工作）。
 */
import { isTaskSettled } from '../../../src/kernel/tasks/state-machine.js';
import type { MessageKey } from '../i18n/index.js';
import type { SelectedObject } from './routing.js';

// ---------------------------------------------------------------------------
// 输入：REST 列表响应的最小结构投影（多余字段不关心，strictObject 是服务端的事）
// ---------------------------------------------------------------------------

export interface ProjectSummary {
  id: string;
  name: string;
  status: string;
  updatedAt: string;
}

export interface TaskSummary {
  id: string;
  title: string;
  status: string;
  projectId: string | null;
  updatedAt: string;
}

export interface ConversationSummary {
  id: string;
  title: string;
  status: string;
  updatedAt: string;
}

export interface TreeSources {
  projects: readonly ProjectSummary[];
  tasks: readonly TaskSummary[];
  conversations: readonly ConversationSummary[];
  /** /api/inbox 响应的 count 字段（投影总数） */
  inboxCount: number;
}

// ---------------------------------------------------------------------------
// 输出
// ---------------------------------------------------------------------------

export interface TreeNode {
  /** 全树唯一键（'task:tsk_x' 形态），"节点不重复"以它断言 */
  key: string;
  /** 对象显示名（内核产生的文本按原样展示，不进 i18n 目录） */
  label: string;
  /** 点击即选中的路由对象 */
  select: SelectedObject;
  /** 状态原文（组件据此挑状态点样式；语义映射在组件层） */
  status?: string;
  /** 收件箱未处理计数 */
  badge?: number;
  children?: TreeNode[];
}

export interface TreeSection {
  id: 'work' | 'projects' | 'standalone' | 'archived';
  labelKey: MessageKey;
  nodes: TreeNode[];
}

// ---------------------------------------------------------------------------
// 构建
// ---------------------------------------------------------------------------

function byRecentActivity<T>(items: readonly T[], activityOf: (item: T) => number): T[] {
  return [...items].sort((a, b) => activityOf(b) - activityOf(a));
}

function ts(iso: string): number {
  const parsed = Date.parse(iso);
  return Number.isNaN(parsed) ? 0 : parsed;
}

export function buildTree(sources: TreeSources): TreeSection[] {
  const liveProjects = sources.projects.filter((p) => p.status !== 'archived');
  const archivedProjects = sources.projects.filter((p) => p.status === 'archived');
  const liveProjectIds = new Set(liveProjects.map((p) => p.id));

  // 只放活跃工作：了结（completed/cancelled）的任务不进树。
  // 判据复用内核 state-machine 的 isTaskSettled（唯一真相），不在 GUI 抄状态集合。
  const activeTasks = sources.tasks.filter((task) => !isTaskSettled(task.status));

  const tasksByProject = new Map<string, TaskSummary[]>();
  const standaloneTasks: TaskSummary[] = [];
  for (const task of activeTasks) {
    if (task.projectId !== null && liveProjectIds.has(task.projectId)) {
      const bucket = tasksByProject.get(task.projectId);
      if (bucket === undefined) tasksByProject.set(task.projectId, [task]);
      else bucket.push(task);
    } else {
      // projectId 为 null，或指向不在树上的项目（已归档/已删）→ 独立工作，防丢
      standaloneTasks.push(task);
    }
  }

  const taskNode = (task: TaskSummary): TreeNode => ({
    key: `task:${task.id}`,
    label: task.title,
    select: { kind: 'task', id: task.id },
    status: task.status,
  });

  // 项目的"最近活动" = 项目自身 updatedAt 与其活任务 updatedAt 的最大值
  const projectActivity = (project: ProjectSummary): number => {
    let latest = ts(project.updatedAt);
    for (const task of tasksByProject.get(project.id) ?? []) {
      latest = Math.max(latest, ts(task.updatedAt));
    }
    return latest;
  };

  const projectNodes = byRecentActivity(liveProjects, projectActivity).map(
    (project): TreeNode => ({
      key: `project:${project.id}`,
      label: project.name,
      select: { kind: 'project', id: project.id },
      status: project.status,
      children: byRecentActivity(tasksByProject.get(project.id) ?? [], (task) =>
        ts(task.updatedAt),
      ).map(taskNode),
    }),
  );

  const openConversations = sources.conversations.filter((c) => c.status === 'open');
  const standaloneNodes = byRecentActivity(
    [
      ...standaloneTasks.map((task) => ({ node: taskNode(task), at: ts(task.updatedAt) })),
      ...openConversations.map((c) => ({
        node: {
          key: `conversation:${c.id}`,
          label: c.title,
          select: { kind: 'conversation', id: c.id } satisfies SelectedObject,
          status: c.status,
        } as TreeNode,
        at: ts(c.updatedAt),
      })),
    ],
    (entry) => entry.at,
  ).map((entry) => entry.node);

  const archivedNodes = byRecentActivity(archivedProjects, (p) => ts(p.updatedAt)).map(
    (project): TreeNode => ({
      key: `project:${project.id}`,
      label: project.name,
      select: { kind: 'project', id: project.id },
      status: project.status,
    }),
  );

  return [
    {
      id: 'work',
      labelKey: 'shell.tree.section.work',
      nodes: [
        {
          key: 'inbox',
          label: '', // 组件用 t('shell.tree.inbox') 渲染；label 留空避免目录外中文
          select: { kind: 'inbox' },
          badge: sources.inboxCount,
        },
      ],
    },
    { id: 'projects', labelKey: 'shell.tree.section.projects', nodes: projectNodes },
    { id: 'standalone', labelKey: 'shell.tree.section.standalone', nodes: standaloneNodes },
    { id: 'archived', labelKey: 'shell.tree.section.archived', nodes: archivedNodes },
  ];
}

/** 全树节点键展平（测试断言"节点不重复出现"用）。 */
export function collectKeys(sections: readonly TreeSection[]): string[] {
  const keys: string[] = [];
  const walk = (nodes: readonly TreeNode[]): void => {
    for (const node of nodes) {
      keys.push(node.key);
      if (node.children !== undefined) walk(node.children);
    }
  };
  for (const section of sections) walk(section.nodes);
  return keys;
}
