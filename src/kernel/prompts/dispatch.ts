import { taskDirLayout } from '../tasks/directory.js';
import type { ConversationRecord } from '../conversations/store.js';
import type { EscalateReason, RequestType, TaskRecord } from '../tasks/types.js';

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
    `编码现场清单（只读，内核维护）：${layout.worktree}`,
  ];
}

/** 派单消息里一行编码现场（07 号票）。值全部来自 task_worktrees 台账/创建结果。 */
export interface DispatchWorktreeInfo {
  repoName: string;
  repoPath: string;
  /** worktree 工作副本的绝对路径——Worker 的代码改动发生在这里 */
  worktreePath: string;
  branch: string;
  /** 实际用的 base（显式值 / 'origin/xxx' / 'HEAD'），不许静默（裁决点 7） */
  base: string;
  baseCommit: string;
}

/**
 * 派单消息的编码现场段（设计 §六/§十五 C1 仓库层）。
 *
 * CLAUDE.md / AGENTS.md 那句是**约定不是执法**：三家 CLI 的 --add-dir 都只放开
 * 文件访问、不触发项目指令文件采集（§十五实测），所以仓库自带的规矩只能点名
 * 让模型自己去读。真正需要执法的纪律留在平台协议层。
 */
function worktreeBriefing(worktrees: readonly DispatchWorktreeInfo[]): string[] {
  return [
    '',
    '编码现场（worktree，本任务的目标仓库各一份）：',
    ...worktrees.map(
      (wt) =>
        `- 仓库 ${wt.repoName}（${wt.repoPath}）：在 ${wt.worktreePath} 里干活，` +
        `改动提交到分支 ${wt.branch}（base ${wt.base} @ ${wt.baseCommit}）。`,
    ),
    '你的 cwd 不是这些仓库——用上面的绝对路径。能被 git 追踪的改动一律提交到任务分支；',
    '提交前若仓库根目录有 CLAUDE.md / AGENTS.md，先读它。',
    'result.md 里必须填「代码落点」段：每个仓库一行（仓库名、分支、base commit、head commit），',
    '内核会拿它对照 worktree 台账校验。',
  ];
}

export function renderDispatchMessage(
  task: TaskRecord,
  options: { note?: string | null; worktrees?: readonly DispatchWorktreeInfo[] } = {},
): string {
  return [
    `【派单】${task.title}`,
    '',
    ...taskBriefing(task),
    ...(options.worktrees && options.worktrees.length > 0 ? worktreeBriefing(options.worktrees) : []),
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

/** 开场消息里"可派的人"名单上的一个人。 */
export interface ClarifyCandidate {
  name: string;
  state?: string | undefined;
  /** 团队归属；null = 独立 Worker，由 Manager 直接派 */
  teamId?: string | null | undefined;
}

const candidateLabel = (who: ClarifyCandidate): string =>
  `${who.name}${who.teamId ? `（团队 ${who.teamId}）` : ''}` +
  `${who.state && who.state !== 'active' ? `[${who.state}]` : ''}`;

/**
 * 可派的人。**Leader 必须单独列出来，这不是排版问题**（06 号票）：
 *
 * 早先这里只列 `role: worker` 的 Agent，于是一个三层 Workspace 里，Manager 收到的
 * 是"当前可派的 Worker：core-dev1、core-dev2"，而队里那个 Leader 它压根不知道存在。
 * 提示词里写着"不越级、有 Leader 的团队把活派给 Leader"，眼前的名单却只有 Worker。
 *
 * **推导**（不是实测）：名单与规矩打架时，模型多半跟眼前这份具体的名单，而不是
 * 上文那条抽象的规矩。本分支没有接真实模型验证过这一点——三层演示跑的是假 CLI。
 * 但即使这条推导错了，"名单里根本没有 Leader"也已经让它无从遵守规矩：
 * 它不知道那个 Leader 存在，也就谈不上派给它。所以这个修法不依赖那条推导成立。
 */
function candidateBlock(leaders: ClarifyCandidate[], workers: ClarifyCandidate[]): string[] {
  if (leaders.length === 0 && workers.length === 0) {
    // 没人可派时不要让它去调 request_human 之外的东西试错；那一档由 Manager
    // 自己的协议层教（它有 request_human），这里只把事实说清楚。
    return ['当前 Workspace 还没有可用的执行者，派不出去。用 send_message 把这件事告诉人，让他先建人。'];
  }
  const teamsWithLeader = new Set(
    leaders.map((leader) => leader.teamId).filter((id): id is string => Boolean(id)),
  );
  const teamWorkers = workers.filter(
    (worker): worker is ClarifyCandidate & { teamId: string } => Boolean(worker.teamId),
  );
  const managed = teamWorkers.filter((worker) => teamsWithLeader.has(worker.teamId));
  const missingLeader = teamWorkers.filter((worker) => !teamsWithLeader.has(worker.teamId));
  const direct = workers.filter((worker) => !worker.teamId);
  return [
    ...(leaders.length > 0
      ? [
          `当前可派的 Team Leader：${leaders.map(candidateLabel).join('、')}`,
          '**有 Leader 的团队，整块活派给 Leader**——由它在团队内部拆解、派 Worker、逐个验收，' +
            '再把团队总产出交回给你验收。你不要直接指挥它队里的 Worker。',
        ]
      : []),
    ...(direct.length > 0
      ? [`当前可直接派的 Worker：${direct.map(candidateLabel).join('、')}`]
      : []),
    ...(managed.length > 0
      ? [
          `以下 Worker 归有 Leader 的团队管，**请经它们的 Leader**，不要直接派：` +
            `${managed.map(candidateLabel).join('、')}`,
        ]
      : []),
    ...(missingLeader.length > 0
      ? [
          `以下 Team Worker 所在团队当前没有可用 Leader，**不能由 Manager 直接派**：` +
            `${missingLeader.map(candidateLabel).join('、')}。` +
            '先用 list_agents 查找并 wake_agent 恢复现有 Leader，或用 spawn_worker 从团队模板实例化 Leader；' +
            '模板没有 Leader 时，用 request_human 请人创建或指定。',
        ]
      : []),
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
  options: {
    workers?: ClarifyCandidate[];
    /** 可派的 Team Leader（06 号票）。空数组 = 这个 Workspace 还没有三层结构 */
    leaders?: ClarifyCandidate[];
    hint?: string | null;
  } = {},
): string {
  const workers = options.workers ?? [];
  const leaders = options.leaders ?? [];
  return [
    `【人机频道】${conversation.title}`,
    '',
    ...conversationBriefing(conversation),
    '',
    '人刚才说：',
    '',
    request.trim(),
    '',
    ...candidateBlock(leaders, workers),
    ...(options.hint ? ['', options.hint] : []),
    '',
    '接下来按平台协议做一件事，二选一：',
    '1. 需求还不够清楚 → 调 send_message（带 conversationId）把问题问回人机频道，然后停下等回答。',
    '   **不要自己替人拍板需求。**',
    // **不要在这里写"派给 Worker"**：它紧跟在上面那张名单后面，而名单可能刚说完
    // "有 Leader 的团队整块活派给 Leader"。两句话打架时模型跟的是最后这一句——
    // 那正是本票要根除的形态（06 号票，见 candidateBlock 的说明）。
    `2. 需求已经清楚、可以开工 → 调 delegate_task（带 conversationId: ${conversation.id}）物化任务，` +
      '派给上面标明可派的执行者；团队没有可用 Leader 时先恢复或实例化 Leader，不能直派 Team Worker。',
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

/** 普通暂停通知：状态立即生效，但不把 Agent 级进程当成任务级开关硬杀。 */
export function renderPauseMessage(task: TaskRecord, note: string | null): string {
  return [
    `【任务暂停】${task.title}`,
    '',
    `任务 id：${task.id}`,
    '这个任务已被人暂停。当前回合结束后停手，不要继续修改任务目录，也不要再调它的工具。',
    ...(note ? ['', '暂停说明：', '', note] : []),
    '',
    '保留现场，等待恢复通知；如果必须立即中断当前回合，人会另用 emergency-stop。',
  ].join('\n');
}

/** paused → assigned：恢复后重新 ack，避免把半个旧回合冒充成仍在执行。 */
export function renderResumeMessage(task: TaskRecord, note: string | null): string {
  return [
    `【任务恢复，重新待接单】${task.title}`,
    '',
    ...(note ? ['恢复说明：', '', note, ''] : []),
    renderTaskBriefing(task),
    '',
    '请重新开工：',
    `1. 调 ack_task（taskId: ${task.id}）重新接单；`,
    '2. 先检查任务目录里的既有现场，再继续执行；',
    `3. 完成后更新 result.md 并调 submit_task（taskId: ${task.id}）。`,
  ].join('\n');
}

/** 改派成功后排队告诉旧 Worker：权限已经转走，不能再提交这个任务。 */
export function renderReassignedAwayMessage(
  task: TaskRecord,
  nextAssigneeName: string,
  note: string | null,
): string {
  return [
    `【任务已改派】${task.title}`,
    '',
    `任务 id：${task.id}`,
    `执行者已改为 ${nextAssigneeName}。请停下这项工作，不要再修改任务目录或调用它的工具。`,
    ...(note ? ['', '改派说明：', '', note] : []),
    '',
    '已有现场会原样留给新执行者接手，不需要清理。',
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

// ---------------------------------------------------------------------------
// Agent 间消息投递（21 号票：kind = request / escalate 的投递正文）
// ---------------------------------------------------------------------------

const REQUEST_TYPE_LABEL: Record<RequestType, string> = {
  question: '提问',
  decision: '请你做一个决定',
  approval: '请你为一件事拍板',
  action: '请你去做一件事',
};

const ESCALATE_REASON_LABEL: Record<EscalateReason, string> = {
  blocked: '卡住了，需要你帮忙解决',
  risk: '发现一个风险，需要你知道',
  conflict: '遇到了冲突，需要你裁决',
  timeout: '等待超时，需要你介入',
  loop: '和对方陷入了打转，需要你介入',
};

/**
 * `kind: request` 投给收件人的正文。
 *
 * **收件人不一定是这条任务的参与者**——可达性判定的是"共处协作空间"，不是
 * "同一条任务线程"（推演 §4.5 二次转向）。所以这里明确说这是**对方**在处理的任务，
 * 不是暗示收件人自己有这个任务；收件人要回话，一律显式带上这个 taskId。
 */
/**
 * 人往任务线程插的一句话（15 号票；SPEC §7 人类介入原语）。
 *
 * ## 为什么不复用 renderRequestMessage
 *
 * 那条是 Agent 之间的 request，措辞里有"对方在等你回应""不一定是你的任务"这类
 * 只在 Agent 间成立的话。人插话的语义完全不同，有三点必须说清楚，而且**必须
 * 在消息正文里说**——模型看不到我们的事件日志：
 *
 *   1. **说话的是人**，不是另一个 Agent。人是最高协调者（SPEC §5），他的话
 *      优先于派单方此前的指示；把它渲染成一条普通 request，模型会按"同级协作者
 *      的一个建议"来权衡，而那不是它应有的权重。
 *   2. **打断与排队要如实告知**。被打断的那一回合是**半途停下**的，模型必须知道
 *      自己刚才那步没做完——不说的话它会以为自己已经做完了，而 progress/ 里
 *      什么都没有。这一条是打断语义能不能用的关键：一个不知道自己被打断过的
 *      Agent，恢复出来的上下文是错的。
 *   3. **不要停下等回复**。人插话通常是纠偏而不是提问；渲染成 request 会让
 *      Worker 停在那里等一个永远不来的答复（人没打算再说什么）。
 */
export function renderHumanTaskMessage(
  task: TaskRecord,
  text: string,
  options: { interrupt: boolean },
): string {
  return [
    options.interrupt ? '【人插话·已打断你当前的回合】' : '【人插话】',
    '',
    `任务 id：${task.id}（${task.title}）`,
    '',
    '人说：',
    '',
    text.trim(),
    '',
    ...(options.interrupt
      ? [
          '**你刚才那一步是被中途打断的，没有做完。** 先按上面这句话重新判断该干什么，',
          '再决定要不要把被打断的那步重做一遍；把这次打断与你的判断写进 progress/。',
          '',
        ]
      : []),
    '说话的是**人**（平台的最高协调者），不是另一个 Agent——他的指示优先于此前派单方的说法。',
    '如果这句话与 spec.md 冲突，以人这句话为准，并用 send_message 把冲突点说出来。',
    '不需要为此停下等回复：照着做，有进展再播报。',
  ].join('\n');
}

export function renderRequestMessage(
  task: TaskRecord,
  input: { fromAgentName: string; requestType: RequestType; text: string },
): string {
  return [
    `【request：${REQUEST_TYPE_LABEL[input.requestType]}】来自 ${input.fromAgentName}`,
    '',
    `任务 id：${task.id}（${task.title}）—— ${input.fromAgentName} 正在处理它，不一定是你的任务。`,
    '',
    input.text,
    '',
    `这是一条 request，对方在等你的回应。回话用 send_message（taskId: ${task.id}），` +
      '这样它才能顺着同一条线程看到你的回答。',
    ...(input.requestType === 'approval'
      ? [
          '',
          '**这条 request 是请你为一个决定拍板，不是请你验收任务成果**——' +
            '成果验收永远走 accept_result / request_revision，与这条 request 无关。',
        ]
      : []),
  ].join('\n');
}

/**
 * `kind: escalate` 投给收件人（内核沿派单边解析出的那一位）的正文。
 *
 * 与 request 的关键差别：收件人是内核解析出来的，它自己此刻并不知道为什么
 * 突然收到这条消息，所以要比 request 更明确地交代"你为什么是收件人"。
 */
export function renderEscalateMessage(
  task: TaskRecord,
  input: { fromAgentName: string; reason: EscalateReason; text: string },
): string {
  return [
    `【escalate：${ESCALATE_REASON_LABEL[input.reason]}】来自 ${input.fromAgentName}`,
    '',
    `你收到这条消息是因为你是任务 ${task.id}（${task.title}）的派单方——` +
      `${input.fromAgentName} 沿派单边把这件事升级给了你。`,
    '',
    input.text,
    '',
    `回话用 send_message（taskId: ${task.id}）。这不是验收请求，不需要调 accept_result。`,
  ].join('\n');
}

/**
 * 一条 request/escalate 撞上防循环熔断或 escalate 解析不到人时，写进人收件箱的提示。
 *
 * 与 renderRequestMessage/renderEscalateMessage 分开：那两条是投给**另一个 Agent**的
 * 正文，这条是投给**人**的收件箱待办——受众、语气、下一步动作完全不同。
 */
export function renderMessageEscalationHint(input: {
  fromAgentName: string;
  toDescription: string;
  reasonLabel: string;
  taskId: string;
  chainDepth?: number;
  noProgressCount?: number;
}): string {
  const counters =
    input.chainDepth !== undefined && input.noProgressCount !== undefined
      ? `（此刻链深 ${input.chainDepth}，无进展计数 ${input.noProgressCount}）`
      : '';
  return (
    `${input.fromAgentName} 想对 ${input.toDescription} 说的一条消息${input.reasonLabel}${counters}，` +
    `已转给你处理，不再投给原定收件人。` +
    `完整对话见 coagent watch task:${input.taskId}。`
  );
}

/**
 * 内核催办（SPEC §7：任务超时由内核定时器发现，**构造带上下文的事件**定向唤醒相关 Agent）。
 *
 * ## 为什么催办消息必须自带全部现场
 *
 * 因为它极可能是把一个**休眠**的 Agent 唤醒的那条消息——resume 之后模型的上下文
 * 是从会话存档里恢复的，而存档里可能压根没有这个任务（它在上一次崩溃前就丢了消息）。
 * 只发一句"你那个任务怎么样了"会得到一句"哪个任务？"，白烧一轮额度。
 *
 * ## 语气刻意是"确认"而不是"责备"
 *
 * 卡住的原因常常不是 Agent 偷懒，而是它压根没收到派单（一次性形态回合中途崩了）、
 * 或者它以为自己已经提交了。所以这条消息先把**平台看到的事实**摆出来，
 * 再给出两条明确的出路（继续干 / 说清卡在哪），而不是催它快点。
 */
export function renderNudgeMessage(
  task: TaskRecord,
  options: { kind: 'ack_timeout' | 'stalled'; idleMs: number; attempt: number; maxAttempts: number },
): string {
  const minutes = Math.max(1, Math.round(options.idleMs / 60_000));
  const observed =
    options.kind === 'ack_timeout'
      ? `平台在 ${minutes} 分钟前把这个任务派给了你，但一直没有收到你的 ack_task。`
      : `这个任务已经接单，但整条任务线程 ${minutes} 分钟没有任何动静了。`;

  return [
    `【内核催办】${task.title}`,
    '',
    '这条消息是平台的定时监控发出的，不是人在催你。',
    observed,
    `（第 ${options.attempt} 次催办，最多 ${options.maxAttempts} 次；再没有动静就会转给人处理。）`,
    '',
    renderTaskBriefing(task),
    '',
    '请二选一：',
    options.kind === 'ack_timeout'
      ? `1. 还打算做 → 调 ack_task（taskId: ${task.id}）接单，然后按需求开工；`
      : `1. 还在做 → 用 send_message（taskId: ${task.id}）说一句现在到哪一步了，平台就不再催；`,
    `2. 做不了 / 缺东西 → 把结果写成 BLOCKED 写进 result.md 再调 submit_task（taskId: ${task.id}），说清楚缺什么。`,
    '',
    '**不要重新从头做一遍。** 先看看任务目录里的 plan.md 与 progress/：如果那是你写的，接着往下干即可。',
  ].join('\n');
}

/**
 * 内核催验收：待验收的任务放太久没人动（SPEC §7 的第三档超时）。
 *
 * 与 {@link renderNudgeMessage} 分开写而不是加一个分支，是因为收件人不同：
 * 那条是给执行者的（"你的活怎么样了"），这条是给**派单方**的（"你派的活交了，
 * 等你验收"）。混成一条的话，派单方会收到一句让它去 ack_task 的话，
 * 而它压根没有那个工具。
 */
export function renderReviewNudgeMessage(
  task: TaskRecord,
  options: { idleMs: number; attempt: number; maxAttempts: number },
): string {
  const layout = taskDirLayout(task.dir);
  const minutes = Math.max(1, Math.round(options.idleMs / 60_000));
  return [
    `【内核催验收】${task.title}`,
    '',
    '这条消息是平台的定时监控发出的，不是人在催你。',
    `这个任务已经提交了 ${minutes} 分钟，还没有验收结论。`,
    `（第 ${options.attempt} 次，最多 ${options.maxAttempts} 次；再没有动静就会转给人处理。）`,
    '',
    `任务 id：${task.id}`,
    `需求（验收的唯一依据）：${layout.spec}`,
    `执行者的结果：${layout.result}`,
    `交付物：${layout.deliverables}`,
    task.resultStatus ? `它自报的结果状态：${task.resultStatus}` : '',
    '',
    '请对照 spec.md 逐条核对，然后二选一：',
    `1. 达标 → accept_result（taskId: ${task.id}）；`,
    `2. 没达标 → request_revision（taskId: ${task.id}），reason 里写清差在哪、期望什么。`,
    '',
    '**只读摘要就 accept 等于没有验收。** 该看的文件要真的打开看。',
  ]
    .filter((line) => line !== '')
    .join('\n');
}
