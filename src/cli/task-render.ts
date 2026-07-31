import { formatFields, displayWidth, type Field } from './format.js';
import type { KernelEvent } from '../kernel/events/types.js';
import {
  CONVERSATION_EVENT_TYPES,
  NOTIFICATION_TASK_EVENT_TYPES,
  TASK_EVENT_TYPES,
} from '../kernel/tasks/events.js';
import { INBOX_RESOLVED_EVENT_TYPE } from '../kernel/inbox/projection.js';
import { APPROVAL_EVENT_TYPES } from '../kernel/approvals/service.js';
import { agentIdOfActor } from '../kernel/events/types.js';

/**
 * 任务 / 收件箱的人类可读渲染。
 *
 * 与 agent-render.ts 同款理由：`coagent watch task:<id>`（订实时）与
 * `coagent inbox show`（查详情）看的是同一批事件，渲染必须共用一套，
 * 否则同一条事件在两个命令下长得不一样，用户会以为是两回事。
 */

export interface TaskView {
  id: string;
  title: string;
  status: string;
  dir: string;
  delegatedBy: string;
  assigneeAgentId: string | null;
  requiresHumanAcceptance: boolean;
  resultStatus: string | null;
  resultSummary: string | null;
  revisionCount: number;
  lastNote: string | null;
  createdAt: string;
  updatedAt: string;
  spec?: string | null;
  result?: { status: string; summary: string } | null;
}

export interface InboxItemView {
  id: string;
  seq: number;
  ts: string;
  type: string;
  severity: string;
  title: string;
  detail: string;
  hint: string | null;
  taskId: string | null;
  conversationId: string | null;
  agentId: string | null;
  task?: TaskView | null;
  result?: { status: string; summary: string } | null;
}

const TASK_STATUS_LABEL: Record<string, string> = {
  unassigned: '待指派',
  assigned: '待接单',
  in_progress: '进行中',
  submitted: '待验收',
  completed: '已完成',
  revision: '待重派',
  blocked: '已阻塞',
  paused: '已暂停',
  cancelled: '已撤单',
};

export const taskStatusLabel = (status: string): string =>
  `${TASK_STATUS_LABEL[status] ?? status}（${status}）`;

/**
 * `--wait` 超时时说人话。
 *
 * 早先这里一律写"任务还在跑，继续旁听即可"，而实测最常见的超时形态恰恰**不是**
 * 还在跑：Worker 已经结束回合、只是没 ack / 没 submit（比如它读不到任务目录，
 * 于是回了一句"我被挡住了"就收工）。一句笃定的"还在跑"会把人引去干等，
 * 而真正该看的是那个 Agent 到底说了什么。
 *
 * 所以按状态分开措辞，并且**只陈述已知事实**：状态是什么、下一步该由谁动、
 * 去哪里看证据。平台没有回合级看门狗之前，这条消息就是人唯一的线索。
 */
export function taskWaitTimeoutMessage(task: TaskView): string {
  const watch = `\`coagent watch task:${task.id}\``;
  const logs =
    task.assigneeAgentId === null
      ? '`coagent agent logs <Worker 名>`'
      : `\`coagent agent logs ${task.assigneeAgentId}\``;
  const head = `等待任务 ${task.id} 超时（状态仍是 ${taskStatusLabel(task.status)}）。`;

  if (task.status === 'assigned') {
    return (
      `${head}Worker 一直没有调 ack_task 认领。` +
      `它可能仍在思考，也可能这一回合已经结束却没认领（读不到任务目录、工具被拒等）。` +
      `用 ${logs} 看它这一回合到底做了什么，再决定是重派还是修环境。`
    );
  }
  if (task.status === 'in_progress') {
    return `${head}Worker 已接单但还没提交结果。用 ${watch} 继续旁听，或用 ${logs} 看它卡在哪一步。`;
  }
  return `${head}用 ${watch} 继续旁听。`;
}

const RESULT_LABEL: Record<string, string> = {
  SUCCESS: '成功',
  SUCCESS_WITH_NOTES: '成功（有说明）',
  REVISION_NEEDED: '需返工',
  BLOCKED: '被阻塞',
  INTERRUPTED: '被打断',
};

export const resultStatusLabel = (status: string): string =>
  `${status}${RESULT_LABEL[status] ? `（${RESULT_LABEL[status]}）` : ''}`;

export function renderTaskDetail(task: TaskView): string {
  const fields: Field[] = [
    ['id', task.id],
    ['标题', task.title],
    ['状态', taskStatusLabel(task.status)],
    ['派单方', task.delegatedBy],
    ['执行者', task.assigneeAgentId ?? '（无）'],
    ['验收方式', task.requiresHumanAcceptance ? '需人工验收' : '自动验收'],
    ['任务目录', task.dir],
  ];
  if (task.resultStatus) fields.push(['结果状态', resultStatusLabel(task.resultStatus)]);
  if (task.resultSummary) fields.push(['结果摘要', task.resultSummary]);
  if (task.revisionCount > 0) fields.push(['返工次数', `${task.revisionCount} 次`]);
  if (task.lastNote) fields.push(['最近附注', task.lastNote]);
  fields.push(['创建于', task.createdAt]);
  return formatFields(fields);
}

export function renderTaskTable(tasks: TaskView[], nextCursor: string | null): string {
  if (tasks.length === 0) return '没有匹配的任务。';

  const headers = ['任务 id', '状态', '执行者', '标题'];
  const rows = tasks.map((task) => [
    task.id,
    taskStatusLabel(task.status),
    task.assigneeAgentId ?? '（无）',
    task.title,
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
    ...(nextCursor === null
      ? []
      : [
          '',
          `下一页游标：task:${nextCursor}（沿用本次筛选并加 --after task:${nextCursor}）`,
        ]),
  ].join('\n');
}

export function renderInboxTable(items: InboxItemView[]): string {
  if (items.length === 0) {
    return '收件箱是空的。任务提交后需要你放行时会出现在这里。';
  }
  const headers = ['条目 id', '时间', '类型', '标题'];
  const rows = items.map((item) => [
    item.id,
    item.ts.slice(5, 19).replace('T', ' '),
    inboxTypeLabel(item.type),
    item.title,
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
    '放行：coagent inbox approve <条目 id 或 task:<任务 id>>',
    '打回：coagent inbox reject  <条目 id 或 task:<任务 id>> --reason "…"',
  ].join('\n');
}

const INBOX_TYPE_LABEL: Record<string, string> = {
  [NOTIFICATION_TASK_EVENT_TYPES.reviewRequired]: '待验收',
  [NOTIFICATION_TASK_EVENT_TYPES.blocked]: '任务阻塞',
  [NOTIFICATION_TASK_EVENT_TYPES.reviewUndeliverable]: '没人在验收',
  'notification.agent.failed': 'Agent 异常',
  'notification.agent.human_requested': 'Agent 问你',
  // 15 号票：这一条与别的待办有个硬差别——**有个操作正卡在那里等你**，
  // 而且会超时。标签要能一眼看出这一点，否则它混在"待验收"里排队等着，
  // 人不会知道自己每晚一分钟就多卡一分钟。
  [APPROVAL_EVENT_TYPES.requested]: '等你审批（操作挂起中）',
};

export const inboxTypeLabel = (type: string): string => INBOX_TYPE_LABEL[type] ?? type;

export function renderInboxDetail(item: InboxItemView): string {
  const fields: Field[] = [
    ['条目 id', item.id],
    ['类型', inboxTypeLabel(item.type)],
    ['时间', item.ts],
    ['标题', item.title],
  ];
  if (item.detail) fields.push(['详情', item.detail]);
  if (item.taskId) fields.push(['任务', item.taskId]);
  const parts = [formatFields(fields)];

  if (item.task) {
    parts.push('', '任务详情：', renderTaskDetail(item.task));
  }
  if (item.result) {
    parts.push(
      '',
      `Worker 提交的结果（${resultStatusLabel(item.result.status)}）：`,
      `  ${item.result.summary || '（无摘要）'}`,
    );
  }
  if (item.hint) parts.push('', item.hint);
  return parts.join('\n');
}

const clip = (text: string, limit = 400): string =>
  text.length <= limit ? text : `${text.slice(0, limit)}…`;

const str = (value: unknown): string => (value === undefined || value === null ? '' : String(value));

/**
 * 任务/会话域的一条事件渲染成一行。
 *
 * 返回 null 表示"本渲染器不认识这个类型"，由调用方回落到 Agent 域的渲染——
 * 任务线程里混着 Agent 的发言与工具调用（它们带同一个 task_id），两套渲染要能接力。
 */
export function renderTaskEventLine(event: KernelEvent): string | null {
  const time = event.ts.slice(11, 19);
  const head = `[${time}]`;
  const payload = event.payload;

  switch (event.type) {
    case TASK_EVENT_TYPES.created:
      return `${head} 任务已创建：${str(payload.title)}（目录 ${str(payload.dir)}）`;
    case TASK_EVENT_TYPES.delegated:
      return `${head} 已派单给 ${str(payload.assigneeName)}${payload.note ? `，附注：${str(payload.note)}` : ''}`;
    case TASK_EVENT_TYPES.delegateFailed:
      return `${head} 派单失败并已回滚：${str(payload.reason)}`;
    case TASK_EVENT_TYPES.statusChanged:
      return (
        `${head} 状态 ${taskStatusLabel(str(payload.from))} → ${taskStatusLabel(str(payload.to))}` +
        `（${str(payload.label)}）${payload.note ? `：${clip(str(payload.note), 200)}` : ''}`
      );
    case TASK_EVENT_TYPES.paused:
      return (
        `${head} 已暂停执行者 ${str(payload.assigneeAgentId) || '（未分配）'}` +
        `${payload.note ? `：${clip(str(payload.note), 200)}` : ''}` +
        (payload.notified === false ? '（执行者未收到通知）' : '')
      );
    case TASK_EVENT_TYPES.reassigned:
      return (
        `${head} 已改派 ${str(payload.previousAssigneeAgentId)} → ${str(payload.nextAssigneeAgentId)}` +
        `${payload.note ? `：${clip(str(payload.note), 200)}` : ''}` +
        (payload.previousAssigneeNotified === false ? '（旧执行者未收到通知）' : '')
      );
    case TASK_EVENT_TYPES.resultSubmitted:
      return (
        `${head} 已提交结果：${resultStatusLabel(str(payload.resultStatus))}` +
        `${payload.summary ? ` —— ${clip(str(payload.summary), 200)}` : ''}`
      );
    case TASK_EVENT_TYPES.message:
      // 人插话与 Agent 的进度播报必须一眼分辨（15 号票）：混成同一句"线程消息"的话，
      // 人回看时分不清哪句是自己说的，而"是不是人下过指令"恰恰是排查跑偏时的第一个问题。
      // 打断更要标出来——被打断的那一回合是半途停下的，读日志的人得知道那个断点在哪。
      return payload.kind === 'human'
        ? `${head} 你插话${payload.interrupt === true ? '（已打断当前回合）' : ''}：${clip(str(payload.text))}`
        : `${head} 线程消息：${clip(str(payload.text))}`;
    case TASK_EVENT_TYPES.reviewRequested:
      return payload.delivered === false
        ? `${head} 验收请求投递失败（${str(payload.reason)}）——当前没人在验收这个任务`
        : `${head} 验收请求已投给 ${str(payload.reviewerName) || str(payload.reviewerAgentId)}`;
    case TASK_EVENT_TYPES.reviewAccepted:
      return (
        `${head} 派单方验收通过${payload.note ? `：${clip(str(payload.note), 200)}` : ''}` +
        (payload.closed === false ? '（标了需人工验收，等你放行才关单）' : '')
      );
    case TASK_EVENT_TYPES.cancelled:
      return (
        `${head} 已撤单：${clip(str(payload.reason), 200)}` +
        (payload.notified === false ? '（执行者未收到通知）' : '')
      );
    case TASK_EVENT_TYPES.nudged:
      // 催没催到必须分开显示：投不出去（执行者已停用/异常）与"催了它不理"
      // 是两个完全不同的故障，人下一步该做的事也不同
      return payload.delivered === true
        ? `${head} 内核催办（第 ${str(payload.attempt)} 次，${str(payload.kind) === 'ack_timeout' ? '派出去没人接单' : '进行中但没动静'}），已唤醒执行者`
        : `${head} 内核催办投递失败：${clip(str(payload.reason), 200)}`;
    case NOTIFICATION_TASK_EVENT_TYPES.reviewRequired:
      return `${head} ⚠ 待你验收：${str(payload.title)}\n         ${str(payload.hint)}`;
    case NOTIFICATION_TASK_EVENT_TYPES.blocked:
      return `${head} ⚠ 任务被阻塞：${str(payload.detail)}\n         ${str(payload.hint)}`;
    case NOTIFICATION_TASK_EVENT_TYPES.reviewUndeliverable:
      return `${head} ⚠ 没人在验收：${str(payload.detail)}\n         ${str(payload.hint)}`;
    case INBOX_RESOLVED_EVENT_TYPE:
      return `${head} 收件箱条目已处理（${str(payload.action)}）${payload.note ? `：${clip(str(payload.note), 200)}` : ''}`;
    case CONVERSATION_EVENT_TYPES.created:
      return `${head} 会话已创建：${str(payload.title)}`;
    case CONVERSATION_EVENT_TYPES.message:
      // 人机频道是双向的：谁说的必须一眼看出来，否则读起来像自言自语
      return agentIdOfActor(event.actor) !== null
        ? `${head} Manager → ${clip(str(payload.text))}`
        : `${head} 你 → ${clip(str(payload.text))}`;
    case CONVERSATION_EVENT_TYPES.taskMaterialized:
      return `${head} 已物化为任务 ${str(payload.taskId)}`;
    case CONVERSATION_EVENT_TYPES.taskCompleted:
      return `${head} 任务 ${str(payload.taskId)} 已关单（${str(payload.resultStatus)}）：${clip(str(payload.summary), 200)}`;
    case CONVERSATION_EVENT_TYPES.dispatchFailed:
      return `${head} ⚠ 消息没能送达 Agent：${str(payload.reason)}`;
    default:
      return null;
  }
}
