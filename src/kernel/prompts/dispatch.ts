import { taskDirLayout } from '../tasks/directory.js';
import type { ConversationRecord } from '../conversations/store.js';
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

// ---------------------------------------------------------------------------
// 人机频道与验收链（04 号票）
// ---------------------------------------------------------------------------

/**
 * 会话现场：id + 参与者。
 *
 * 与 {@link taskBriefing} 同款理由——Manager 认识这条线程的唯一入口就是这几行，
 * 会话 id 少了它就没法把话说回人机频道（`send_message` 需要它）。
 * 格式里的「会话 id：cnv_…」是**机器可解析的锚点**，测试的假 CLI 也靠它定位。
 */
function conversationBriefing(conversation: ConversationRecord): string[] {
  return [
    `会话 id：${conversation.id}`,
    `会话标题：${conversation.title}`,
    `参与者：${conversation.participants.join('、')}`,
  ];
}

/**
 * 人机频道的开场（SPEC §4、§14：先建 Conversation → 与 Manager 澄清 → 开始执行时才物化 Task）。
 *
 * **这条消息刻意不带任务 id，因为此刻还没有任务。** 这是 04 号票最核心的行为改变：
 * 人说一句话不再等于生成一个任务，Manager 得先弄清楚要做什么。
 */
export function renderClarifyMessage(
  conversation: ConversationRecord,
  request: string,
  options: { workers?: Array<{ name: string; state?: string | undefined }>; hint?: string | null } = {},
): string {
  const workers = options.workers ?? [];
  return [
    `【人机频道】${conversation.title}`,
    '',
    ...conversationBriefing(conversation),
    '',
    '人刚才说：',
    '',
    request.trim(),
    '',
    // 没有 Worker 时不要让它去调 request_human —— 那个工具还没实现（10 号票），
    // 指向一个不存在的工具会让它白烧一轮额度试错
    workers.length === 0
      ? '当前 Workspace 还没有可用的 Worker，派不出去。用 send_message 把这件事告诉人，让他先建 Worker。'
      : `当前可派的 Worker：${workers.map((w) => `${w.name}${w.state && w.state !== 'active' ? `（${w.state}）` : ''}`).join('、')}`,
    ...(options.hint ? ['', options.hint] : []),
    '',
    '接下来按平台协议做一件事，二选一：',
    '1. 需求还不够清楚 → 调 send_message（带 conversationId）把问题问回人机频道，然后停下等回答。',
    '   **不要自己替人拍板需求。**',
    `2. 需求已经清楚、可以开工 → 调 delegate_task（带 conversationId: ${conversation.id}）物化任务并派给 Worker。`,
    '   任务在这一刻才被创建；在此之前聊多少轮都不会产生任务。',
  ].join('\n');
}

/** 人在人机频道里的后续发言（澄清的回合二、插话）。 */
export function renderHumanReplyMessage(conversation: ConversationRecord, text: string): string {
  return [
    `【人机频道】${conversation.title}`,
    '',
    ...conversationBriefing(conversation),
    '',
    '人说：',
    '',
    text.trim(),
    '',
    '若需求已经清楚就调 delegate_task 开工；还不清楚就继续用 send_message 问。',
  ].join('\n');
}

/**
 * 验收请求（SPEC §5：Leader/Manager 对照 spec 验收 Worker 的产出）。
 *
 * 由内核在 Worker 提交后主动投给派单方——**不能等派单方自己想起来去轮询**：
 * 那既烧额度又不可靠，而且 SPEC §7 明确说"周期监控内核化，无 Agent Heartbeat"。
 */
export function renderReviewRequestMessage(
  task: TaskRecord,
  result: { status: string; summary: string },
  options: { requiresHumanAcceptance: boolean },
): string {
  const layout = taskDirLayout(task.dir);
  return [
    `【待你验收】${task.title}`,
    '',
    `任务 id：${task.id}`,
    `执行者：${task.assigneeAgentId ?? '（未知）'}`,
    `Worker 自报结果：${result.status}`,
    `摘要：${result.summary || '（空）'}`,
    '',
    `需求（你写的）：${layout.spec}`,
    `Worker 的结果：${layout.result}`,
    `Worker 的过程记录：${layout.progress}`,
    `交付物：${layout.deliverables}`,
    ...(task.revisionCount > 0 ? [`已返工次数：${task.revisionCount}`] : []),
    '',
    '请**对照 spec.md 逐条核对**再决定，不要只看摘要：',
    `- 达标 → 调 accept_result（taskId: ${task.id}）`,
    `- 没达标 → 调 request_revision（taskId: ${task.id}，reason 写清楚差在哪、期望什么），任务会自动回炉重派`,
    ...(options.requiresHumanAcceptance
      ? ['', '注意：本任务标了「需人工验收」。你通过之后它不会立即关单，还要人在收件箱里放行。']
      : []),
  ].join('\n');
}

/** 任务关单后，请派单方去人机频道汇报（SPEC §14：你在人机频道收到最终报告）。 */
export function renderReportToHumanMessage(
  task: TaskRecord,
  conversation: ConversationRecord,
  options: { result: { status: string; summary: string } | null },
): string {
  return [
    `【去汇报】${task.title} 已关单`,
    '',
    `任务 id：${task.id}`,
    `最终结果：${options.result?.status ?? task.resultStatus ?? '（未知）'}`,
    `摘要：${options.result?.summary ?? task.resultSummary ?? '（空）'}`,
    `交付物：${taskDirLayout(task.dir).deliverables}`,
    '',
    ...conversationBriefing(conversation),
    '',
    `请调 send_message（conversationId: ${conversation.id}）在人机频道给人一份最终报告：`,
    '做了什么、结果如何、产出在哪、有什么需要人知道的取舍或遗留问题。一段话说清，不要复述过程。',
  ].join('\n');
}

/** 撤单通知（SPEC §10 cancel_task）。 */
export function renderCancelMessage(task: TaskRecord, reason: string): string {
  return [
    `【撤单】${task.title}`,
    '',
    `任务 id：${task.id}`,
    '这个任务已被撤销，**立刻停手**，不要再改它的任何文件，也不要再调它的工具。',
    '',
    '撤单理由：',
    '',
    reason,
    '',
    '已经做出来的东西留在任务目录里，不必清理。',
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
