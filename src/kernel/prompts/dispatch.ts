import { taskDirLayout } from '../tasks/directory.js';
import type { TaskRecord } from '../tasks/types.js';

/**
 * 派单与回炉消息（SPEC §9.2 的**动态层**：当前任务上下文，由内核在派单时注入）。
 *
 * 这条消息是 Worker 认识这个任务的**唯一入口**，所以它必须自带全部要素：
 * 任务 id（调工具要用）、需求在哪、产出往哪放、下一步该调哪个工具。
 * 少任何一样，Worker 就得靠猜或者反复问，而每一轮问答都在烧额度。
 */

/**
 * 任务现场的要素清单：id、目录布局、各文件归谁。
 *
 * 派单消息、回炉消息、解阻塞消息、以及 MCP 的 `get_task` 返回，说的都是这同一套东西。
 * 只写一份是有原因的：任务目录协议（SPEC §8.2）一旦改动（比如加一个条目），
 * 分散的几份里漏改一份，Worker 就会在某条路径上收到一份过期的现场描述。
 */
export function renderTaskBriefing(task: TaskRecord): string {
  return taskBriefing(task).join('\n');
}

function taskBriefing(task: TaskRecord): string[] {
  const layout = taskDirLayout(task.dir);
  return [
    `任务 id：${task.id}`,
    `标题：${task.title}`,
    `任务目录：${task.dir}`,
    `需求（只读）：${layout.spec}`,
    `你的计划：${layout.plan}`,
    `你的过程记录：${layout.progress}`,
    `你的结果：${layout.result}`,
    `交付物：${layout.deliverables}`,
    `工作区：${layout.workspace}`,
  ];
}

export function renderDispatchMessage(task: TaskRecord, options: { note?: string | null } = {}): string {
  return [
    `【派单】${task.title}`,
    '',
    ...taskBriefing(task),
    ...(task.requiresHumanAcceptance ? ['验收：本任务标了「需人工验收」，提交后由人放行。'] : []),
    ...(options.note ? ['', `派单方附注：${options.note}`] : []),
    '',
    '请按平台协议开工：',
    `1. 调 ack_task（taskId: ${task.id}）接单；`,
    '2. 读 spec.md，写 plan.md；',
    '3. 干活，过程记录写进 progress/，阶段性进展用 send_message 播报；',
    '4. 把结果写进 result.md（必须含结构化状态行），交付物放 deliverables/；',
    `5. 调 submit_task（taskId: ${task.id}）提交。`,
  ].join('\n');
}

/**
 * 回炉消息（SPEC §8.3：`revision --> assigned`）。
 *
 * 刻意保留"重新 ack"这一步：回炉后任务确实回到了 assigned，Worker 不重新接单的话
 * 状态机就卡在那儿，而 Worker 只有从这条消息里知道这件事。
 */
export function renderRevisionMessage(task: TaskRecord, reason: string): string {
  return [
    `【打回重做】${task.title}`,
    '',
    `这是第 ${task.revisionCount} 次返工。验收方的意见：`,
    '',
    reason,
    '',
    ...taskBriefing(task),
    '',
    '请按平台协议重新走一遍：',
    `1. 调 ack_task（taskId: ${task.id}）重新接单；`,
    '2. 按上面的意见修订，把改动记进 progress/；',
    '3. 更新 result.md；',
    `4. 调 submit_task（taskId: ${task.id}）再次提交。`,
  ].join('\n');
}

/**
 * 解除阻塞后重新派单（SPEC §8.3：`blocked --> assigned` 解除后重派）。
 *
 * 与回炉消息分开写而不是复用：两者对 Worker 的含义完全不同——回炉是"你做得不对"，
 * 解阻塞是"你缺的东西给你了"。混成一句话会让 Worker 去改本来没错的产出。
 */
export function renderUnblockMessage(task: TaskRecord, note: string): string {
  return [
    `【解除阻塞，重新派单】${task.title}`,
    '',
    '你之前报告这个任务被阻塞。阻塞方给的说明：',
    '',
    note,
    '',
    renderTaskBriefing(task),
    '',
    '请重新开工：',
    `1. 调 ack_task（taskId: ${task.id}）重新接单；`,
    '2. 按上面的说明继续；如果仍然干不下去，把缺什么写清楚再报 BLOCKED；',
    `3. 完成后更新 result.md 并调 submit_task（taskId: ${task.id}）。`,
  ].join('\n');
}
