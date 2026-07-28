import path from 'node:path';
import { CoagentError } from '../../shared/errors.js';
import { ID_PREFIX, newId } from '../../shared/ids.js';
import type { Queryable } from '../db/queryable.js';
import type { EventLog } from '../events/event-log.js';
import type { KernelEvent } from '../events/types.js';
import { ACTOR_HUMAN, ACTOR_KERNEL } from '../events/types.js';
import {
  ConversationStore,
  type ConversationLink,
  type ConversationRecord,
} from '../conversations/store.js';
import { InboxProjection, type InboxItem } from '../inbox/projection.js';
import {
  renderDispatchMessage,
  renderRevisionMessage,
  renderUnblockMessage,
} from '../prompts/dispatch.js';
import {
  createTaskDirectory,
  readResultDocument,
  readSpec,
  removeTaskDirectory,
  taskDirLayout,
} from './directory.js';
import {
  CONVERSATION_EVENT_TYPES,
  IDEMPOTENCY_EVENT_TYPE,
  NOTIFICATION_TASK_EVENT_TYPES,
  TASK_EVENT_TYPES,
} from './events.js';
import { isSuccessResultStatus, type ResultStatus } from './result-document.js';
import { assertTransition, transitionLabel, type TaskStatus, type TaskTrigger } from './state-machine.js';
import { TaskStore, type TransitionPatch } from './store.js';
import type { AgentDispatcher, ListTasksFilter, TaskAgentRef, TaskRecord } from './types.js';

/**
 * 任务领域服务（SPEC §8、§10、§14）。
 *
 * ## 它是任务状态的唯一迁移入口
 *
 * MCP 工具面、REST 路由、Inbox 的放行/打回，全部落在这几个方法上。
 * Agent 没有别的通道能改状态——它能碰的只有磁盘文件，而文件不参与状态判定
 * （唯一的例外是 result.md 的**内容**，但读它、判它、迁移状态的仍然是内核）。
 * 这条边界就是 SPEC §8.1 说的"根除 AgentTeams meta.json 漂移"。
 *
 * ## 为什么它同时管 Conversation
 *
 * SPEC §4 的物化链条是 `Conversation → Task（→ Project）`，且"开始执行时才物化 Task"。
 * 这个先后关系必须有唯一一处实现（{@link TaskService.startWork}），否则 CLI 的 `do`、
 * GUI 的"新建工作"、04 号票的 Manager 会各建各的，三条路径迟早分叉。
 *
 * ## 事件顺序
 *
 * 每个任务有一条串行链（{@link withTaskLock}）。02 号票在 Agent 侧踩过的坑同理：
 * 事件后处理若不串行化，事件日志的 seq 顺序就会与真实发生顺序不一致，
 * 而 seq 是 GUI 时间流与断线补收的排序依据，一乱就没法信了。
 */

export interface TaskServiceOptions {
  db: Queryable;
  eventLog: EventLog;
  /** 任务目录根（SPEC §8.2），通常是 ~/.coagenthub/tasks */
  tasksRoot: string;
  agents: AgentDispatcher;
  onLog?: (message: string) => void;
  onError?: (error: unknown) => void;
}

export interface DelegateTaskInput {
  title: string;
  /** 需求正文，原样落进 spec.md */
  spec: string;
  /** Worker 的 id 或名称 */
  assignee: string;
  /** 派单方：human / agent:<id> */
  delegatedBy: string;
  conversationId?: string | null;
  teamId?: string | null;
  projectId?: string | null;
  /** 默认 true（SPEC §5：无 Manager 期间任务默认需人工验收） */
  requiresHumanAcceptance?: boolean;
  /** 派单附注，进派单消息 */
  note?: string | null;
}

export interface SubmitTaskResult {
  task: TaskRecord;
  resultStatus: ResultStatus;
  summary: string;
  /** SPEC §8.3：仅 SUCCESS / SUCCESS_WITH_NOTES 算成功 */
  success: boolean;
  /** 提交后是否在等人放行 */
  awaitingHumanAcceptance: boolean;
}

export interface WorkerRouting {
  agentId: string;
  agentName: string;
  /** **必须展示给用户**（SPEC §13：显示路由到哪与原因，不静默猜测） */
  reason: string;
}

export interface StartWorkResult {
  conversation: ConversationRecord;
  task: TaskRecord;
  routing: WorkerRouting;
}

/** 任务状态迁移的公共入参。 */
interface TransitionRequest {
  taskId: string;
  actor: string;
  /** 调用方 Agent；给了就校验它确实是这个任务的执行者 */
  agentId?: string | null;
  note?: string | null;
  idempotencyKey?: string | null;
}

const clip = (text: string, limit: number): string =>
  text.length <= limit ? text : `${text.slice(0, limit)}…`;

export class TaskService {
  private readonly tasks: TaskStore;
  private readonly conversations: ConversationStore;
  private readonly inbox: InboxProjection;
  /** per-任务的串行链，保证同一任务上的迁移与事件严格有序。 */
  private readonly chains = new Map<string, Promise<unknown>>();

  constructor(private readonly options: TaskServiceOptions) {
    this.tasks = new TaskStore(options.db);
    this.conversations = new ConversationStore(options.db);
    this.inbox = new InboxProjection(options.eventLog);
  }

  private withTaskLock<T>(taskId: string, fn: () => Promise<T>): Promise<T> {
    const previous = this.chains.get(taskId) ?? Promise.resolve();
    const next = previous.then(fn, fn);
    this.chains.set(
      taskId,
      next.catch(() => undefined),
    );
    return next;
  }

  /**
   * 客户端幂等（SPEC §10：全员幂等）。
   *
   * 做法：把上一次的返回值存进一条带幂等键的事件，重复调用直接回放它，
   * **副作用一次都不会重做**。刻意不建幂等表——事件表已有 idempotency_key
   * 唯一索引，再建一张表就是同一件事的第二份真相。
   */
  private async idempotent<T>(
    scope: string,
    request: TransitionRequest,
    run: () => Promise<T>,
  ): Promise<T> {
    const key = request.idempotencyKey;
    const context = { taskId: request.taskId, callerId: request.agentId ?? request.actor };
    if (!key) return run();
    // 键必须带上**调用方与任务**两个维度。只用 `工具名:客户端键` 的话，
    // 一个 Worker 在下一个任务里复用同一个键（模型极爱用 "1" / "retry"）就会
    // 拿回上一个任务的结果，而新任务静默停在原状态——这是最难查的一类失败：
    // 工具报成功、日志里没有错误、只有状态没动。
    const fullKey = `${scope}:${context.callerId}:${context.taskId ?? '-'}:${key}`;
    const prior = await this.options.eventLog.findByIdempotencyKey(fullKey);
    if (prior !== null) return prior.payload.result as T;

    const result = await run();
    const { event, created } = await this.options.eventLog.appendDetailed({
      type: IDEMPOTENCY_EVENT_TYPE,
      actor: ACTOR_KERNEL,
      idempotencyKey: fullKey,
      payload: { scope, taskId: context.taskId, callerId: context.callerId, result: result as unknown },
    });
    // 竞态：另一个并发调用抢先记下了结果，以它为准，保证两边返回同一份
    return created ? result : (event.payload.result as T);
  }

  // -------------------------------------------------------------------------
  // 查询
  // -------------------------------------------------------------------------

  get(taskId: string): Promise<TaskRecord> {
    return this.tasks.require(taskId);
  }

  list(filter: ListTasksFilter = {}): Promise<TaskRecord[]> {
    return this.tasks.list(filter);
  }

  readSpec(task: TaskRecord): string {
    return readSpec(task.dir);
  }

  createConversation(input: { title: string; createdBy?: string }): Promise<ConversationRecord> {
    return this.doCreateConversation(input);
  }

  getConversation(id: string): Promise<ConversationRecord> {
    return this.conversations.require(id);
  }

  listConversations(limit?: number): Promise<ConversationRecord[]> {
    return this.conversations.list(limit);
  }

  listConversationLinks(conversationId: string): Promise<ConversationLink[]> {
    return this.conversations.links(conversationId);
  }

  inboxProjection(): InboxProjection {
    return this.inbox;
  }

  private async doCreateConversation(input: {
    title: string;
    createdBy?: string;
  }): Promise<ConversationRecord> {
    const conversation = await this.conversations.create({
      id: newId('conversation'),
      title: input.title,
      createdBy: input.createdBy ?? ACTOR_HUMAN,
    });
    await this.options.eventLog.append({
      type: CONVERSATION_EVENT_TYPES.created,
      actor: conversation.createdBy,
      conversationId: conversation.id,
      payload: { title: conversation.title },
    });
    return conversation;
  }

  /**
   * 往会话线程发一条消息（`coagent do` 的原始诉求就走这里落库）。
   *
   * 目前只有 {@link TaskService.startWork} 调它，所以保持私有——04 号票接
   * Manager 澄清（人与 Manager 来回说话）时再放开，那时才有真实的第二个调用方。
   */
  private async postConversationMessage(input: {
    conversationId: string;
    text: string;
    actor?: string;
  }): Promise<KernelEvent> {
    await this.conversations.require(input.conversationId);
    return this.options.eventLog.append({
      type: CONVERSATION_EVENT_TYPES.message,
      actor: input.actor ?? ACTOR_HUMAN,
      conversationId: input.conversationId,
      payload: { text: input.text },
    });
  }

  /** 往任务线程发一条消息（Worker 的进度播报、人的插话）。 */
  async postTaskMessage(input: {
    taskId: string;
    text: string;
    actor?: string;
    agentId?: string | null;
    idempotencyKey?: string | null;
  }): Promise<KernelEvent> {
    const task = await this.tasks.require(input.taskId);
    return this.options.eventLog.append({
      type: TASK_EVENT_TYPES.message,
      actor: input.actor ?? ACTOR_HUMAN,
      taskId: task.id,
      teamId: task.teamId,
      projectId: task.projectId,
      ...(input.agentId ? { agentId: input.agentId } : {}),
      ...(input.idempotencyKey ? { idempotencyKey: `task-message:${input.idempotencyKey}` } : {}),
      payload: { text: input.text },
    });
  }

  // -------------------------------------------------------------------------
  // 派单路由
  // -------------------------------------------------------------------------

  /**
   * 决定这活派给谁，并给出**理由**。
   *
   * SPEC §13 的硬要求：必须显示路由到哪与原因，不静默猜测。所以这个函数返回
   * 的是 `{ agent, reason }` 而不是光一个 id——理由是要打给用户看的，
   * 不是可有可无的调试信息。
   *
   * 07 号票会在这里加"仓库注册表匹配"这一档（在 repo 目录下 `coagent do`
   * 自动路由到管辖团队）；04 号票会加"Manager 选团队"。两者都只是多一档，
   * 返回形状不变。
   */
  async routeWorker(explicit?: string | null): Promise<{ agent: TaskAgentRef; reason: string }> {
    if (explicit) {
      const agent = await this.options.agents.get(explicit);
      return { agent, reason: `你用 --agent 显式指定了 ${agent.name}` };
    }

    const workers = await this.options.agents.list({ role: 'worker' });
    const usable = workers.filter((a) => a.state !== 'disabled' && a.state !== 'error');

    if (usable.length === 0) {
      throw new CoagentError(
        'precondition_failed',
        workers.length === 0
          ? '当前没有任何 Worker Agent。先建一个：`coagent agent create <名称> --cwd <目录>`。'
          : '现有的 Worker Agent 都处于停用或异常态，无法派单。用 `coagent agent list` 查看，再 `coagent agent wake <名称>` 恢复。',
        { details: { workerCount: workers.length } },
      );
    }
    if (usable.length > 1) {
      throw new CoagentError(
        'invalid_request',
        `有 ${usable.length} 个可用的 Worker（${usable.map((a) => a.name).join('、')}），` +
          '内核不替你猜派给谁。请用 `--agent <名称>` 指定。' +
          '（自动选人是 Manager 的职责，由后续版本提供。）',
        { details: { candidates: usable.map((a) => ({ id: a.id, name: a.name })) } },
      );
    }

    const only = usable[0]!;
    return { agent: only, reason: `当前只有 ${only.name} 一个可用 Worker，自动路由给它` };
  }

  // -------------------------------------------------------------------------
  // delegate：原子化四步（SPEC §10）
  // -------------------------------------------------------------------------

  /**
   * 派单。**四步要么全成、要么全不成**（SPEC §10）：
   *
   *   1. DB 建 task 记录
   *   2. 建任务目录骨架（SPEC §8.2）
   *   3. 开任务线程并发派单消息
   *   4. 投递/唤醒 Worker
   *
   * 根除的是 AgentTeams 的"创建≠通知"两步悬死坑：任务记录建好了、目录也有了，
   * 但没人告诉 Worker，于是它安静地躺在库里直到有人去看板上发现它。
   *
   * ## 回滚是补偿式的，不是数据库事务
   *
   * 因为这四步里只有第 1 步在数据库里——目录在文件系统、投递会去拉子进程，
   * 两者都不受事务保护。所以这里维护一个逆序补偿栈：任一步抛错就把已做的撤掉。
   * 事件是追加型的、撤不掉，因此改为追加一条 {@link TASK_EVENT_TYPES.delegateFailed}
   * 说明发生过什么——回滚之后 DB 与目录都空了，不留这条就什么线索都没有。
   *
   * 遗留风险：内核在补偿跑完之前被强杀，会留下孤儿记录/目录。这类"崩在半路"
   * 只能靠启动对账兜底（SPEC §6），那是 10 号票的事。
   */
  async delegate(input: DelegateTaskInput): Promise<TaskRecord> {
    // 前置校验放在建任何东西之前：派单目标不存在是最常见的失败，
    // 让它在"什么都还没建"的时候失败，回滚就完全不必发生。
    const assignee = await this.options.agents.get(input.assignee);
    if (input.conversationId) await this.conversations.require(input.conversationId);

    const taskId = newId('task');
    const dir = path.join(this.options.tasksRoot, taskId);
    const undo: Array<() => Promise<void>> = [];
    let task: TaskRecord | null = null;

    try {
      // 1) DB 记录
      task = await this.tasks.create({
        id: taskId,
        title: input.title,
        dir,
        delegatedBy: input.delegatedBy,
        assigneeAgentId: assignee.id,
        teamId: input.teamId ?? assignee.teamId ?? null,
        projectId: input.projectId ?? assignee.projectId ?? null,
        requiresHumanAcceptance: input.requiresHumanAcceptance ?? true,
      });
      undo.push(() => this.tasks.hardDeleteForRollback(taskId));

      if (input.conversationId) {
        const conversationId = input.conversationId;
        await this.conversations.link(conversationId, 'task', taskId);
        undo.push(() => this.conversations.unlink(conversationId, 'task', taskId));
      }

      // 2) 任务目录骨架
      createTaskDirectory(dir, {
        taskId,
        title: input.title,
        spec: input.spec,
        delegatedBy: input.delegatedBy,
      });
      undo.push(async () => removeTaskDirectory(dir));

      // 3) 开任务线程并发派单消息
      const dispatchText = renderDispatchMessage(task, { note: input.note ?? null });
      await this.options.eventLog.append({
        type: TASK_EVENT_TYPES.created,
        actor: input.delegatedBy,
        taskId,
        teamId: task.teamId,
        projectId: task.projectId,
        ...(input.conversationId ? { conversationId: input.conversationId } : {}),
        payload: {
          title: task.title,
          dir: task.dir,
          requiresHumanAcceptance: task.requiresHumanAcceptance,
          specPreview: clip(input.spec.trim(), 500),
        },
      });
      await this.options.eventLog.append({
        type: TASK_EVENT_TYPES.delegated,
        actor: input.delegatedBy,
        taskId,
        agentId: assignee.id,
        teamId: task.teamId,
        projectId: task.projectId,
        ...(input.conversationId ? { conversationId: input.conversationId } : {}),
        payload: {
          assigneeAgentId: assignee.id,
          assigneeName: assignee.name,
          dir: task.dir,
          note: input.note ?? null,
          message: dispatchText,
        },
      });

      // 4) 投递/唤醒 Worker —— 这一步才是"通知"，前三步只是"创建"
      await this.options.agents.send(assignee.id, {
        text: dispatchText,
        actor: input.delegatedBy,
        taskId,
        conversationId: input.conversationId ?? null,
      });

      this.options.onLog?.(`任务 ${taskId} 已派给 ${assignee.name}`);
      return task;
    } catch (error) {
      for (const step of undo.reverse()) {
        await step().catch((cleanupError) => this.options.onError?.(cleanupError));
      }
      await this.options.eventLog
        .append({
          type: TASK_EVENT_TYPES.delegateFailed,
          actor: input.delegatedBy,
          agentId: assignee.id,
          payload: {
            taskId,
            title: input.title,
            assigneeAgentId: assignee.id,
            assigneeName: assignee.name,
            reason: error instanceof Error ? error.message : String(error),
            rolledBack: true,
          },
        })
        .catch((logError) => this.options.onError?.(logError));
      throw error;
    }
  }

  /**
   * `coagent do` 的内核入口：先建 Conversation，再物化 Task（SPEC §4、§13、§14）。
   *
   * 04 号票会把「Manager 澄清」插在建 Conversation 与物化 Task 之间——
   * 那时这个方法会多一个"等澄清完成"的分支，但**入口仍然只有这一个**，
   * GUI 的"新建工作"与 CLI 的 `do` 不会各自维护一套。
   */
  async startWork(input: {
    request: string;
    title?: string | null;
    assignee?: string | null;
    teamId?: string | null;
    projectId?: string | null;
    requiresHumanAcceptance?: boolean;
    actor?: string;
  }): Promise<StartWorkResult> {
    const actor = input.actor ?? ACTOR_HUMAN;
    // 路由先行：派不出去就别建会话，免得每次手滑都留一条空对话
    const routed = await this.routeWorker(input.assignee ?? null);

    const title = (input.title?.trim() || deriveTitle(input.request)).slice(0, 200);
    const conversation = await this.doCreateConversation({ title, createdBy: actor });
    await this.postConversationMessage({
      conversationId: conversation.id,
      text: input.request,
      actor,
    });

    const task = await this.delegate({
      title,
      spec: input.request,
      assignee: routed.agent.id,
      delegatedBy: actor,
      conversationId: conversation.id,
      teamId: input.teamId ?? null,
      projectId: input.projectId ?? null,
      ...(input.requiresHumanAcceptance !== undefined
        ? { requiresHumanAcceptance: input.requiresHumanAcceptance }
        : {}),
    });

    await this.options.eventLog.append({
      type: CONVERSATION_EVENT_TYPES.taskMaterialized,
      actor,
      conversationId: conversation.id,
      taskId: task.id,
      payload: { taskId: task.id, title: task.title },
    });

    return {
      conversation,
      task,
      routing: { agentId: routed.agent.id, agentName: routed.agent.name, reason: routed.reason },
    };
  }

  // -------------------------------------------------------------------------
  // 状态迁移
  // -------------------------------------------------------------------------

  /**
   * 迁移的唯一实现。所有对外方法最终都落在这里。
   *
   * 顺序是：状态机判定 → 条件更新 → 记事件。条件更新返回 0 行意味着
   * "读到判定之间状态被别人改了"，报 conflict 而不是把它当成迁移成功。
   */
  private async applyTransition(
    task: TaskRecord,
    trigger: TaskTrigger,
    options: { actor: string; note?: string | null; patch?: TransitionPatch; agentId?: string | null },
  ): Promise<TaskRecord> {
    const to: TaskStatus = assertTransition(task.status, trigger);
    const updated = await this.tasks.transition(task.id, task.status, to, {
      ...(options.patch ?? {}),
      note: options.note ?? null,
    });
    if (updated === null) {
      const fresh = await this.tasks.require(task.id);
      throw new CoagentError(
        'conflict',
        `任务 ${task.id} 的状态刚刚被改成了 ${fresh.status}，本次 ${trigger} 已放弃。请重新读取任务再试。`,
        { details: { taskId: task.id, expected: task.status, actual: fresh.status, trigger } },
      );
    }

    await this.options.eventLog.append({
      type: TASK_EVENT_TYPES.statusChanged,
      actor: options.actor,
      taskId: task.id,
      teamId: updated.teamId,
      projectId: updated.projectId,
      ...(options.agentId ? { agentId: options.agentId } : {}),
      payload: {
        from: task.status,
        to,
        trigger,
        label: transitionLabel(trigger),
        note: options.note ?? null,
      },
    });
    return updated;
  }

  /**
   * 校验调用方确实是这个任务的执行者。
   *
   * 不是防恶意——单机单用户没有敌人——而是防**串台**：几个 Worker 并行干活时，
   * 一个 Agent 拿着别人的任务 id 调 submit_task 会让两个任务的状态互相污染，
   * 而症状（"我的任务莫名其妙变成已提交"）极难排查。
   */
  private assertAssignee(task: TaskRecord, agentId: string | null | undefined, action: string): void {
    if (!agentId) return;
    if (task.assigneeAgentId === agentId) return;
    throw new CoagentError(
      'conflict',
      `任务 ${task.id} 的执行者不是你，不能${action}。它派给了 ${task.assigneeAgentId ?? '（无）'}。`,
      { details: { taskId: task.id, assigneeAgentId: task.assigneeAgentId, callerAgentId: agentId } },
    );
  }

  /** Worker 接单（SPEC §8.3：assigned → in_progress）。 */
  ack(request: TransitionRequest): Promise<TaskRecord> {
    return this.withTaskLock(request.taskId, () =>
      this.idempotent('ack_task', request, async () => {
        const task = await this.tasks.require(request.taskId);
        this.assertAssignee(task, request.agentId, '接单');
        return this.applyTransition(task, 'ack_task', {
          actor: request.actor,
          note: request.note ?? null,
          agentId: request.agentId ?? null,
        });
      }),
    );
  }

  /**
   * Worker 提交结果（SPEC §8.3、§10）。
   *
   * 校验顺序刻意是"先状态机、后 result.md"：没 ack 就提交是流程错，
   * 该收到的是"你还没接单"，而不是"你的 result.md 格式不对"——后者会把
   * Worker 引到完全错误的方向上去改文件。
   */
  submit(request: TransitionRequest): Promise<SubmitTaskResult> {
    return this.withTaskLock(request.taskId, () =>
      this.idempotent('submit_task', request, async () => {
        const task = await this.tasks.require(request.taskId);
        this.assertAssignee(task, request.agentId, '提交结果');
        assertTransition(task.status, 'submit_task');

        // 内核读文件、内核判成败（SPEC §8.1：状态入库、内容落盘）
        const parsed = readResultDocument(task.dir);

        let updated = await this.applyTransition(task, 'submit_task', {
          actor: request.actor,
          note: request.note ?? null,
          agentId: request.agentId ?? null,
          patch: { resultStatus: parsed.status, resultSummary: parsed.summary },
        });

        await this.options.eventLog.append({
          type: TASK_EVENT_TYPES.resultSubmitted,
          actor: request.actor,
          taskId: task.id,
          teamId: updated.teamId,
          projectId: updated.projectId,
          ...(request.agentId ? { agentId: request.agentId } : {}),
          payload: {
            resultStatus: parsed.status,
            summary: parsed.summary,
            success: isSuccessResultStatus(parsed.status),
            resultPath: taskDirLayout(task.dir).result,
          },
        });

        // SPEC §8.3 的 submitted --> blocked：结果自报 BLOCKED 就直接转阻塞，
        // 别让一个明确干不下去的任务停在"等验收"里假装还有戏
        if (parsed.status === 'BLOCKED') {
          updated = await this.applyTransition(updated, 'report_blocked', {
            actor: ACTOR_KERNEL,
            note: parsed.summary,
            agentId: request.agentId ?? null,
          });
          await this.notify(updated, NOTIFICATION_TASK_EVENT_TYPES.blocked, {
            severity: 'warn',
            title: `任务被阻塞：${updated.title}`,
            detail: parsed.summary,
            hint:
              `看清楚缺什么：coagent inbox show task:${updated.id}；` +
              `补齐后解除阻塞并重派：coagent inbox reject task:${updated.id} --reason "…"`,
          });
          return {
            task: updated,
            resultStatus: parsed.status,
            summary: parsed.summary,
            success: false,
            awaitingHumanAcceptance: false,
          };
        }

        const awaiting = updated.requiresHumanAcceptance;
        if (awaiting) {
          await this.notify(updated, NOTIFICATION_TASK_EVENT_TYPES.reviewRequired, {
            severity: 'info',
            title: `待验收：${updated.title}`,
            detail: parsed.summary,
            hint: `放行：coagent inbox approve ${updated.id}；打回：coagent inbox reject ${updated.id} --reason "…"`,
          });
        }

        return {
          task: updated,
          resultStatus: parsed.status,
          summary: parsed.summary,
          success: isSuccessResultStatus(parsed.status),
          awaitingHumanAcceptance: awaiting,
        };
      }),
    );
  }

  /**
   * 验收通过（SPEC §8.3：submitted → completed）。
   *
   * `force` 是给人留的门（SPEC §5：人是最高协调者）。默认不放行非成功结果——
   * "仅前两者算成功"若不在这里执法，就只是一句写在文档里的话。
   */
  accept(request: TransitionRequest & { force?: boolean }): Promise<TaskRecord> {
    return this.withTaskLock(request.taskId, () =>
      this.idempotent('accept_result', request, async () => {
        const task = await this.tasks.require(request.taskId);
        assertTransition(task.status, 'accept_result');

        if (
          request.force !== true &&
          (task.resultStatus === null || !isSuccessResultStatus(task.resultStatus))
        ) {
          throw new CoagentError(
            'conflict',
            `任务结果是 ${task.resultStatus ?? '（未知）'}，不算成功（仅 SUCCESS / SUCCESS_WITH_NOTES 算），` +
              '不能直接验收通过。要打回重做请用 reject；确实要放行请显式加 --force。',
            { details: { taskId: task.id, resultStatus: task.resultStatus } },
          );
        }

        const updated = await this.applyTransition(task, 'accept_result', {
          actor: request.actor,
          note: request.note ?? null,
        });
        await this.resolveTaskNotifications(updated, 'approved', request.actor, request.note ?? null);
        return updated;
      }),
    );
  }

  /**
   * 打回重做并**立即回炉**（SPEC §8.3：submitted → revision → assigned）。
   *
   * 两步一气呵成是有意的：停在 revision 的任务没有任何人会去推它——
   * 派单方已经表达完意见了，Worker 又没收到通知。那正是 AgentTeams
   * "创建≠通知"坑的另一副面孔，只不过发生在返工路径上。
   */
  requestRevision(
    request: TransitionRequest & { reason: string },
  ): Promise<TaskRecord> {
    return this.withTaskLock(request.taskId, () =>
      this.idempotent('request_revision', request, async () => {
        const task = await this.tasks.require(request.taskId);
        const marked = await this.applyTransition(task, 'request_revision', {
          actor: request.actor,
          note: request.reason,
          patch: { bumpRevision: true },
        });
        await this.resolveTaskNotifications(marked, 'rejected', request.actor, request.reason);
        return this.redispatch(marked, {
          actor: request.actor,
          text: renderRevisionMessage(marked, request.reason),
          note: request.reason,
        });
      }),
    );
  }

  /**
   * 解除阻塞并重新派单（SPEC §8.3：`blocked --> assigned` 解除后重派）。
   *
   * 没有这条路径的话 blocked 就是个死路：任务迁不出去、它挂着的收件箱条目
   * 永远 resolve 不掉（违 SPEC §4「处理后条目 resolved」），而通知里那句
   * "解除阻塞后重新派单"会指向一个不存在的操作。
   */
  unblock(request: TransitionRequest & { note: string }): Promise<TaskRecord> {
    return this.withTaskLock(request.taskId, () =>
      this.idempotent('unblock', request, async () => {
        const task = await this.tasks.require(request.taskId);
        if (task.status !== 'blocked') {
          throw new CoagentError(
            'invalid_transition',
            `任务 ${task.id} 当前状态是 ${task.status}，不是阻塞态，无需解除。`,
            { details: { taskId: task.id, from: task.status, trigger: 'redispatch' } },
          );
        }
        await this.resolveTaskNotifications(task, 'unblocked', request.actor, request.note);
        return this.redispatch(task, {
          actor: request.actor,
          text: renderUnblockMessage(task, request.note),
          note: request.note,
        });
      }),
    );
  }

  /**
   * 重新派单（revision / blocked → assigned）并通知 Worker。
   *
   * 与 delegate 同样的原子性要求：迁移成功但通知失败会留下一个"看着在等人接单、
   * 实际没人知道"的任务。这里的补偿是把状态迁回去。
   */
  private async redispatch(
    task: TaskRecord,
    options: { actor: string; text: string; note?: string | null },
  ): Promise<TaskRecord> {
    const assigned = await this.applyTransition(task, 'redispatch', {
      actor: options.actor,
      note: options.note ?? null,
    });
    if (assigned.assigneeAgentId === null) {
      throw new CoagentError('precondition_failed', `任务 ${task.id} 没有执行者，无法重新派单`, {
        details: { taskId: task.id },
      });
    }
    try {
      await this.options.agents.send(assigned.assigneeAgentId, {
        text: options.text,
        actor: options.actor,
        taskId: assigned.id,
      });
    } catch (error) {
      // 通知失败就把状态迁回去，别留下"以为派出去了"的假象
      await this.tasks
        .transition(assigned.id, 'assigned', task.status, { note: '重新派单时投递失败，已回退' })
        .catch((rollbackError) => this.options.onError?.(rollbackError));
      throw error;
    }
    return assigned;
  }

  // -------------------------------------------------------------------------
  // Inbox 协作
  // -------------------------------------------------------------------------

  private async notify(
    task: TaskRecord,
    type: string,
    payload: { severity: string; title: string; detail: string; hint: string },
  ): Promise<void> {
    await this.options.eventLog.append({
      type,
      actor: ACTOR_KERNEL,
      taskId: task.id,
      teamId: task.teamId,
      projectId: task.projectId,
      ...(task.assigneeAgentId ? { agentId: task.assigneeAgentId } : {}),
      payload: {
        needsHuman: true,
        taskId: task.id,
        taskTitle: task.title,
        resultStatus: task.resultStatus,
        ...payload,
      },
    });
  }

  /** 任务被验收/打回之后，它挂着的待办就不该再留在收件箱里。 */
  private async resolveTaskNotifications(
    task: TaskRecord,
    action: string,
    actor: string,
    note: string | null,
  ): Promise<void> {
    const pending = await this.inbox.pendingForTask(task.id);
    for (const item of pending) {
      await this.inbox.resolve({ item, action, actor, note });
    }
  }

  /**
   * 解析收件箱目标。
   *
   * 既收条目 id（evt_…），也收 `task:<任务 id>` / 裸任务 id。
   *
   * **这段解析必须在内核，不能放 CLI**：用户手上最可能有的是刚 `coagent do`
   * 打出来的那个任务 id，而 GUI 的收件箱同样要支持"对这个任务放行"。
   * 放在 CLI 就意味着 GUI 得把同一段逻辑重写一遍（SPEC §13：CLI 与 GUI
   * 共享同一套 Kernel API）。
   */
  private async resolveInboxItem(ref: string): Promise<InboxItem> {
    const trimmed = ref.trim();
    const taskPrefix = `${ID_PREFIX.task}_`;
    const taskId = trimmed.startsWith('task:')
      ? trimmed.slice('task:'.length)
      : trimmed.startsWith(taskPrefix)
        ? trimmed
        : null;
    if (taskId === null) return this.inbox.get(trimmed);

    const pending = await this.inbox.pendingForTask(taskId);
    if (pending.length === 0) {
      // 先确认任务本身在不在：找不到任务与"任务在但没有待办"是两回事，
      // 混成一句话会让人以为自己把任务 id 抄错了。
      const task = await this.tasks.require(taskId);
      throw new CoagentError(
        'not_found',
        `任务 ${task.id} 当前没有待处理的收件箱条目（它现在是 ${task.status}）。` +
          '用 `coagent inbox list` 看看现在有什么。',
        { details: { taskId: task.id, status: task.status } },
      );
    }
    return pending[0]!;
  }

  /** 收件箱放行：submitted → completed。 */
  async approveInboxItem(input: {
    itemRef: string;
    actor?: string;
    note?: string | null;
    force?: boolean;
  }): Promise<{ item: InboxItem; task: TaskRecord }> {
    const item = await this.resolveInboxItem(input.itemRef);
    if (item.taskId === null) {
      throw new CoagentError('invalid_request', `收件箱条目 ${item.id} 不是任务验收条目，无法放行`, {
        details: { itemId: item.id, type: item.type },
      });
    }
    const task = await this.accept({
      taskId: item.taskId,
      actor: input.actor ?? ACTOR_HUMAN,
      note: input.note ?? null,
      ...(input.force !== undefined ? { force: input.force } : {}),
    });
    return { item, task };
  }

  /**
   * 收件箱打回。
   *
   * 两种形态：待验收的任务打回是"回炉重做"（submitted → revision → assigned），
   * 阻塞的任务打回是"解除阻塞重派"（blocked → assigned）。
   * 对人来说都是"带一句话把它推回去"，所以共用一个入口而不是逼人先分辨状态。
   */
  async rejectInboxItem(input: {
    itemRef: string;
    reason: string;
    actor?: string;
  }): Promise<{ item: InboxItem; task: TaskRecord }> {
    const item = await this.resolveInboxItem(input.itemRef);
    if (item.taskId === null) {
      throw new CoagentError('invalid_request', `收件箱条目 ${item.id} 不是任务条目，无法打回`, {
        details: { itemId: item.id, type: item.type },
      });
    }
    const actor = input.actor ?? ACTOR_HUMAN;
    const current = await this.tasks.require(item.taskId);
    const task =
      current.status === 'blocked'
        ? await this.unblock({ taskId: item.taskId, actor, note: input.reason })
        : await this.requestRevision({ taskId: item.taskId, actor, reason: input.reason });
    return { item, task };
  }

  /** 查看单个收件箱条目（同样接受 `task:<id>` 形态）。 */
  getInboxItem(ref: string): Promise<InboxItem> {
    return this.resolveInboxItem(ref);
  }

  /**
   * 任务与收件箱摘要，供 `coagent status` 的工作台视图。
   *
   * 用 SQL 聚合而不是把全部任务拉回来再数：拉回来必然要带 limit，
   * 于是"任务总数"在超过 limit 之后就会静静地停止增长。
   */
  async summary(): Promise<{ total: number; byStatus: Record<string, number>; inbox: number }> {
    const byStatus = await this.tasks.countByStatus();
    const total = Object.values(byStatus).reduce((sum, count) => sum + count, 0);
    const inbox = (await this.inbox.list({ limit: 1000 })).length;
    return { total, byStatus, inbox };
  }
}

/** 从原始诉求里取一行标题。第一行去掉 markdown 标记，截到 60 字。 */
export function deriveTitle(request: string): string {
  const firstLine = request
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line !== '');
  const cleaned = (firstLine ?? '未命名工作').replace(/^#{1,6}\s*/, '').replace(/^[-*+]\s*/, '');
  return cleaned.length <= 60 ? cleaned : `${cleaned.slice(0, 60)}…`;
}
