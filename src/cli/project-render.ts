import { formatFields, displayWidth, type Field } from './format.js';
import { taskStatusLabel, type TaskView } from './task-render.js';
import type { KernelEvent } from '../kernel/events/types.js';

/**
 * 项目的人类可读渲染（SPEC §13）。
 *
 * 与 task-render.ts 同款理由：`coagent project show` 与将来的
 * `coagent watch project:<id>` 看的是同一批事件，渲染必须共用一套，
 * 否则同一条事件在两个命令下长得不一样，用户会以为是两回事。
 */

export interface ProjectView {
  id: string;
  name: string;
  goal: string | null;
  status: string;
  createdBy: string;
  leaderAgentId: string | null;
  strict: boolean;
  planPath: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface ProjectDetailView extends ProjectView {
  tasks: TaskView[];
  taskCountByStatus: Record<string, number>;
  conversationIds: string[];
  activity: KernelEvent[];
}

const PROJECT_STATUS_LABEL: Record<string, string> = {
  draft: '草稿',
  active: '进行中',
  paused: '已暂停',
  completed: '已完成',
  archived: '已归档',
};

export const projectStatusLabel = (status: string): string =>
  `${PROJECT_STATUS_LABEL[status] ?? status}（${status}）`;

/** 当前状态下，人接下来最可能想敲的那条命令。 */
export function projectNextStep(project: ProjectView): string {
  switch (project.status) {
    case 'draft':
      return `启动它：coagent project resume ${project.id}`;
    case 'active':
      return (
        `派活进来：coagent do "…" --project ${project.id}\n` +
        `暂停：coagent project pause ${project.id}`
      );
    case 'paused':
      return `恢复：coagent project resume ${project.id}`;
    case 'completed':
      return `归档收纳：coagent project archive ${project.id}`;
    default:
      return '项目已归档（终态）。它的任务、事件与关联会话都还在，随时可查。';
  }
}

export function renderProjectTable(projects: ProjectView[]): string {
  if (projects.length === 0) {
    return '还没有任何项目。建一个：coagent project create <名称>';
  }
  const headers = ['项目 id', '名称', '状态', 'Leader'];
  const rows = projects.map((p) => [
    p.id,
    p.name,
    projectStatusLabel(p.status),
    p.leaderAgentId ?? '（无）',
  ]);
  const widths = headers.map((header, index) =>
    Math.max(displayWidth(header), ...rows.map((row) => displayWidth(row[index]!))),
  );
  const line = (cells: string[]): string =>
    cells
      .map((cell, index) => cell + ' '.repeat(widths[index]! - displayWidth(cell)))
      .join('  ')
      .trimEnd();
  return [
    line(headers),
    ...rows.map(line),
    '',
    '看详情：coagent project show <项目 id 或名称>',
  ].join('\n');
}

/**
 * 项目详情。
 *
 * `renderActivityLine` 由调用方注入（就是 agent-render 的 `renderEventLine`）。
 * 做成参数而不是直接 import，是因为项目活动流里混着三个域的事件，而那个总渲染器
 * 本身要认识项目域的事件（{@link renderProjectEventLine}）——直接 import 会让
 * 两个渲染模块互相依赖。注入之后依赖是单向的：命令层 → 总渲染器 → 各域渲染器。
 */
export function renderProjectDetail(
  project: ProjectDetailView,
  renderActivityLine: (event: KernelEvent) => string,
): string {
  const fields: Field[] = [
    ['id', project.id],
    ['名称', project.name],
    ['状态', projectStatusLabel(project.status)],
  ];
  if (project.goal) fields.push(['目标', project.goal]);
  fields.push(['Leader', project.leaderAgentId ?? '（无，合法：项目与 Leader 解耦）']);
  fields.push([
    '计划文档',
    project.planPath ?? '（无 DAG，合法）',
  ]);
  // strict 现在还没有执法者，说清楚它此刻只是个标记，免得人以为拦截已经生效
  if (project.strict) fields.push(['strict', '已标记（派单拦截由后续版本实现）']);
  fields.push(['创建者', project.createdBy]);
  fields.push(['创建于', project.createdAt]);

  const parts = [formatFields(fields)];

  const taskCount = project.tasks.length;
  if (taskCount === 0) {
    parts.push('', '任务：暂无');
  } else {
    const byStatus = Object.entries(project.taskCountByStatus)
      .map(([status, count]) => `${taskStatusLabel(status)} ${count}`)
      .join('、');
    parts.push('', `任务：${taskCount} 个（${byStatus}）`);
    for (const task of project.tasks.slice(0, 10)) {
      parts.push(`  ${task.id}  [${task.status}]  ${task.title}`);
    }
    if (taskCount > 10) parts.push(`  …还有 ${taskCount - 10} 个，用 coagent task list 查看`);
  }

  if (project.conversationIds.length > 0) {
    parts.push('', `关联会话：${project.conversationIds.join('、')}`);
  }

  if (project.activity.length > 0) {
    // 活动流是"事件按 project_id 的投影"（SPEC §7）：这里从旧到新读，与 daemon logs 一致
    parts.push('', '最近活动：');
    for (const event of [...project.activity].reverse()) {
      parts.push(`  ${renderActivityLine(event)}`);
    }
  }

  parts.push('', projectNextStep(project));
  return parts.join('\n');
}

const str = (value: unknown): string => (value === undefined || value === null ? '' : String(value));

/**
 * 项目域的一条事件渲染成一行。
 *
 * 返回 null 表示"本渲染器不认识这个类型"，由调用方回落到任务域 / Agent 域的渲染——
 * 项目活动流里混着三个域的事件（它们带同一个 project_id），几套渲染要能接力。
 */
export function renderProjectEventLine(event: KernelEvent): string | null {
  const time = event.ts.slice(11, 19);
  const head = `[${time}]`;
  const payload = event.payload;

  switch (event.type) {
    case 'project.lifecycle.created':
      return `${head} 项目已创建：${str(payload.name)}`;
    case 'project.lifecycle.promoted':
      return `${head} 由${payload.fromType === 'task' ? '任务' : '会话'} ${str(payload.fromId)} 升格而来`;
    case 'project.status.changed':
      return (
        `${head} 状态 ${projectStatusLabel(str(payload.from))} → ${projectStatusLabel(str(payload.to))}` +
        `（${str(payload.label)}）${payload.note ? `：${str(payload.note)}` : ''}`
      );
    case 'project.lifecycle.leader_changed':
      return `${head} Leader ${str(payload.from) || '（无）'} → ${str(payload.to) || '（无）'}`;
    case 'project.lifecycle.updated':
      return `${head} 属性已更新：${Array.isArray(payload.changed) ? payload.changed.join('、') : ''}`;
    case 'project.lifecycle.task_attached':
      return `${head} 任务 ${str(payload.taskId)}（${str(payload.title)}）已挂进本项目`;
    default:
      return null;
  }
}
