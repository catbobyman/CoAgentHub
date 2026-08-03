import path from 'node:path';
import { CoagentError, toCoagentError } from '../../shared/errors.js';
import { ID_PREFIX, newId } from '../../shared/ids.js';
// 「这个状态会不会被消息唤醒」的唯一判据（SPEC §7）。散落的手写副本正是它要消灭的东西。
import { wakesOnMessage, type AgentState } from '../agents/types.js';
import type { Queryable } from '../db/queryable.js';
import type { EventLog } from '../events/event-log.js';
import {
  fingerprint,
  IdempotencyGuard,
  SerialChains,
  type IdempotencyScope,
} from '../events/idempotency.js';
import type { KernelEvent } from '../events/types.js';
import {
  ACTOR_HUMAN,
  ACTOR_KERNEL,
  actorForAgent,
  agentIdOfActor,
  isHumanActor,
} from '../events/types.js';
import {
  ConversationStore,
  type ConversationLink,
  type ConversationRecord,
} from '../conversations/store.js';
import { InboxProjection, type InboxItem } from '../inbox/projection.js';
import { OBSERVER_NOTIFICATION_PREFIX } from '../observers/events.js';
import {
  renderCancelMessage,
  renderClarifyMessage,
  renderDispatchMessage,
  renderEscalateMessage,
  renderHumanReplyMessage,
  renderHumanTaskMessage,
  renderMessageEscalationHint,
  renderReportToHumanMessage,
  renderRequestMessage,
  renderReviewRequestMessage,
  renderPauseMessage,
  renderReassignedAwayMessage,
  renderResumeMessage,
  renderRevisionMessage,
  renderUnblockMessage,
  type DispatchWorktreeInfo,
} from '../prompts/dispatch.js';
import {
  createTaskDirectory,
  readResultDocument,
  readSpec,
  removeTaskDirectory,
  taskDirLayout,
  writeWorktreeProjection,
} from './directory.js';
import { ProjectStore } from '../projects/store.js';
import type { ProjectRecord } from '../projects/types.js';
import { PROJECT_EVENT_TYPES } from '../projects/events.js';
import { isProjectOpenForWork } from '../projects/state-machine.js';
import type { CollaborationSpaceService } from '../spaces/service.js';
import { SPACE_EVENT_TYPES } from '../spaces/events.js';
import type { VendorPoolGate } from '../quota/pool.js';
import type { TeamAssetLookup, TeamRepositoryResolution } from '../teams/types.js';
import type { WorktreeService } from '../worktrees/service.js';
import { TaskWorktreeStore } from '../worktrees/store.js';
import type { TaskWorktreeRecord } from '../worktrees/types.js';
import type { RepositoryRouteResolution } from '../teams/service.js';
import { actorToMember, formatMemberRef, type SpaceMemberRef } from '../spaces/state-machine.js';
import {
  CONVERSATION_EVENT_TYPES,
  NOTIFICATION_TASK_EVENT_TYPES,
  TASK_EVENT_TYPES,
} from './events.js';
import {
  DEFAULT_LOOP_GUARD_SETTINGS,
  chainPeerKey,
  evaluateLoopGuard,
  type LoopGuardSettings,
} from './loop-guard.js';
import { type CodeLocation, isSuccessResultStatus, type ResultStatus } from './result-document.js';
import {
  assertTransition,
  isTaskSettled,
  transitionLabel,
  type TaskStatus,
  type TaskTrigger,
} from './state-machine.js';
import {
  TaskStore,
  type TaskCompensationSnapshot,
  type TransitionPatch,
} from './store.js';
import {
  ESCALATE_REASONS,
  REQUEST_TYPES,
  type AgentDispatcher,
  type DelegateRepoRef,
  type DispatchMessage,
  type EscalateReason,
  type ListTasksFilter,
  type MessageDeliveryOutcome,
  type MessageKind,
  type RequestType,
  type TaskAgentRef,
  type TaskRecord,
  type UndeliveredReason,
  type WorkspaceRepoResolver,
} from './types.js';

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

/**
 * 派单前的 DAG 闸门（09 号票）。由 {@link ProjectDagObserver} 结构性满足。
 *
 * 刻意做成窄接口而不是直接引用观察者：任务域能对 DAG 做的事就只有"问一句能不能派"，
 * 它没有任何办法去解析计划、发警告或改对账关系。
 */
export interface ProjectDagGate {
  assertDelegationAllowed(input: {
    project: ProjectRecord;
    nodeId: string | null;
    actor: string;
    title: string;
  }): Promise<void>;
  /**
   * 这个项目 plan.md 里现有的节点。只用来把清单写进给 Manager 的硬要求——
   * strict 项目下它必须带 nodeId，而 Agent 侧没有任何查 DAG 的工具。
   */
  planNodesOf(project: ProjectRecord): Promise<Array<{ id: string }>>;
}

export interface TaskServiceOptions {
  db: Queryable;
  eventLog: EventLog;
  /** 任务目录根（SPEC §8.2），通常是 ~/.coagenthub/tasks */
  tasksRoot: string;
  agents: AgentDispatcher;
  /**
   * 协作空间领域服务（24 号票）。**必填**，与 tool-kit.ts 的 projectService 同款理由：
   * 做成可选的话，忘了注入的后果是任务线程与人机频道悄悄没有成员表，
   * 而症状只会在 21 号票的投递路径上表现为"这两位不可达"，不报任何错。
   *
   * 依赖方向是单向的：任务域调空间域开空间、同步空间状态；空间域压根不认识任务域。
   */
  spaces: CollaborationSpaceService;
  /**
   * 团队资产的存在性校验（05 号票）。**必填**，与 spaces 同款理由：
   * 团队标识是 `~/.coagenthub/teams/` 下的目录名，写错一个字母的后果是任务被归到
   * 一个不存在的团队名下——它此后不出现在任何团队频道投影里（SPEC §7），
   * 而任务本身看着一切正常。校验放在领域服务里，是为了让 MCP、REST、CLI 三条路
   * 共用同一道闸门。
   */
  teams: TeamAssetLookup;
  /**
   * per-task worktree 服务（07 号票）。**必填**，与 spaces 同款理由：
   * 编码任务的现场创建、submit 的干净度检查都落在它上面；做成可选的话，
   * 忘了注入的症状是"派单消息里说好了 worktree 而磁盘上什么都没有"——
   * 又是那句"设了没生效且不报错"。
   */
  worktrees: WorktreeService;
  /**
   * 仓库名 → 绝对路径的解析（07 号票；Workspace 注册表）。**必填**：delegate
   * 输入里的 repos 是名字，建 worktree 要的是路径；查不到必须当场炸
   * （错误里带已注册名单），不许静默跳过。
   */
  repos: WorkspaceRepoResolver;
  /**
   * 厂商池冻结闸门（11 号票阶段二；SPEC §2 约束 2、§6）。**必填**，与 spaces 同款
   * 理由：做成可选的话，忘了注入的后果是"厂商额度耗尽、池已冻结，派单却照出不误"
   * ——烧一串必然失败的回合，而任何地方都不报错。
   *
   * 任务域只调 {@link VendorPoolGate.assertDispatchAllowed}：冻结判定与通知归
   * quota 域，这里只认"此刻这家厂商还能不能派"。
   */
  quota: VendorPoolGate;
  /**
   * 项目 DAG 闸门与观察者（09 号票；SPEC §8.5）。**必填**，与 quota 同款理由：
   * 做成可选的话，忘了注入的后果是 strict 项目照样放行任何派单——一道用户
   * 显式打开的闸门静默失效，而项目看起来一切正常。
   *
   * 任务域只调 {@link ProjectDagGate.assertDelegationAllowed}：解析、警告、
   * 对账都归观察者，这里只认"此刻这一单能不能派"。
   */
  dag: ProjectDagGate;
  /**
   * 防循环三段式的两个上限（21 号票）。不给则用 {@link DEFAULT_LOOP_GUARD_SETTINGS}
   * ——测试与暂不关心这两个值的调用方可以不传。真实内核由 shared/config.ts 接入
   * （`agents.maxChainDepth` / `agents.maxNoProgressMessages`），见 daemon.ts。
   */
  loopGuard?: LoopGuardSettings;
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
  /**
   * 这一单对应 plan.md 里的哪个节点（09 号票；SPEC §8.5 第 3 件感知事）。
   *
   * 非 strict 项目可省——SPEC §8.5 明说"派单工具不查 DAG"，不该因为 Leader
   * 懒得填就派不了单，顶多是对账对不上、图上少一条连线。
   * **strict 项目必填**：不填就无从判断依赖是否就绪，而"判不了就放行"
   * 等于这道闸门根本不存在，且失灵无症状。
   */
  planNodeId?: string | null;
  /**
   * 关单前是否必须人放行（SPEC §5）。
   *
   * 不给时按**派单方是谁**推定，见 {@link defaultRequiresHumanAcceptance}：
   * 人派的单默认要人验收（除了人没有第二个验收方），Agent 派的单默认自动验收
   * （派单方自己就是验收方，这正是 §5 说的"验收链默认全自动"）。
   */
  requiresHumanAcceptance?: boolean;
  /** 派单附注，进派单消息 */
  note?: string | null;
  /**
   * 编码任务的目标仓库（07 号票；设计 §七）。**多仓库 = 数组**（跨仓库任务
   * 一任务多 worktree），不落 tasks 表列——一对多装不进一列，真相源是
   * task_worktrees 台账。给了才会建 worktree；不给 = 非编码任务。
   */
  repos?: DelegateRepoRef[];
  /** 客户端幂等键（SPEC §10）。重复派单会建出第二个任务，所以这条链必须可幂等。 */
  idempotencyKey?: string | null;
}

/** 只建立任务现场；执行者稍后通过 {@link TaskService.assign} 指定。 */
export interface CreateTaskRequest {
  title: string;
  spec: string;
  /** 创建者/派单方：human / agent:<id> */
  delegatedBy: string;
  teamId?: string | null;
  projectId?: string | null;
  /**
   * 对应 plan.md 的节点（09 号票）。与 {@link DelegateTaskInput.planNodeId} 同义。
   *
   * 先建后派的路径同样要有它：没有的话，strict 项目下 `assign` 那一步必然被拒，
   * 而任务已经建出来了——人得到一个永远派不出去的空壳。
   */
  planNodeId?: string | null;
  requiresHumanAcceptance?: boolean;
  conversationId?: string | null;
}

export interface AssignTaskRequest {
  taskId: string;
  assignee: string;
  actor: string;
  note?: string | null;
  idempotencyKey?: string | null;
}

/** 验收方：派单方是 Agent 时就是它自己（SPEC §5 验收链）。 */
export interface TaskReviewer {
  agentId: string;
  name: string;
}

export interface SubmitTaskResult {
  task: TaskRecord;
  resultStatus: ResultStatus;
  summary: string;
  /** SPEC §8.3：仅 SUCCESS / SUCCESS_WITH_NOTES 算成功 */
  success: boolean;
  /** 提交后是否在等人放行 */
  awaitingHumanAcceptance: boolean;
  /** 内核把验收请求投给了谁；没有派单方 Agent 时为 null */
  reviewer: TaskReviewer | null;
}

export interface WorkerRouting {
  agentId: string;
  agentName: string;
  /** **必须展示给用户**（SPEC §13：显示路由到哪与原因，不静默猜测） */
  reason: string;
}

/**
 * `coagent do` 这一次走的是哪条路（SPEC §13：必须显示路由到哪与原因）。
 *
 * - `manager`：交给 Manager 澄清，任务要等它 delegate_task 才物化（SPEC §4、§14）；
 * - `direct`：内核直接派给 Worker（没有 Manager，或人显式 `--direct` 绕过它）。
 */
export interface StartWorkRouting extends WorkerRouting {
  mode: 'manager' | 'direct';
}

export interface StartWorkResult {
  conversation: ConversationRecord;
  /**
   * 已物化的任务。
   *
   * **manager 模式下是 null** —— 这正是 SPEC §4 的"随便聊两句不自动生成 Task"：
   * 人说了一句话，此刻只有一条会话，任务要等 Manager 判断"可以开工了"才存在。
   */
  task: TaskRecord | null;
  routing: StartWorkRouting;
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

const errorMessage = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

/**
 * 仓库判定已经完成后，后续选人失败也不能把判定依据丢掉。
 *
 * 保留原错误的稳定 code、结构化细节与底层 cause；只追加一份同时适合人类错误文本
 * 和 JSON error.details 的仓库路由上下文。
 */
function repositoryRoutingError(error: unknown, reason: string): CoagentError {
  const original = toCoagentError(error);
  return new CoagentError(original.code, `${reason}；${original.message}`, {
    details: {
      ...(original.details ?? {}),
      repositoryRoutingReason: reason,
    },
    ...(original.cause !== undefined ? { cause: original.cause } : {}),
  });
}

function sagaCompensationError(input: {
  taskId: string;
  action: '指派' | '改派';
  primary: unknown;
  compensation: unknown;
  retainedAuthority: string;
}): CoagentError {
  const primary = errorMessage(input.primary);
  const compensation = errorMessage(input.compensation);
  return new CoagentError(
    'internal',
    `任务 ${input.taskId}${input.action}失败，且协作空间反向补偿也失败：` +
      `原始失败：${primary}；补偿失败：${compensation}。` +
      `为避免任务记录与线程成员各退一半，已保留${input.retainedAuthority}作为最终权威。`,
    {
      details: {
        taskId: input.taskId,
        action: input.action,
        primaryError: primary,
        compensationError: compensation,
        retainedAuthority: input.retainedAuthority,
      },
      cause: input.compensation,
    },
  );
}

async function runCompensations(
  undo: ReadonlyArray<() => Promise<void>>,
  onError?: (error: unknown) => void,
): Promise<string[]> {
  const cleanupErrors: string[] = [];
  for (const step of [...undo].reverse()) {
    try {
      await step();
    } catch (error) {
      cleanupErrors.push(errorMessage(error));
      onError?.(error);
    }
  }
  return cleanupErrors;
}

function materializationCompensationError(input: {
  taskId: string;
  action: '创建' | '派单';
  primary: unknown;
  cleanupErrors: readonly string[];
}): CoagentError {
  const primary = errorMessage(input.primary);
  return new CoagentError(
    'internal',
    `任务 ${input.taskId}${input.action}失败，且未能完全回滚：原始失败：${primary}；` +
      `清理失败：${input.cleanupErrors.join('；')}`,
    {
      details: {
        taskId: input.taskId,
        action: input.action,
        primaryError: primary,
        cleanupErrors: [...input.cleanupErrors],
        rolledBack: false,
      },
      cause: input.primary,
    },
  );
}

function conversationConstraintCompensationError(input: {
  conversationId: string;
  teamId: string;
  primary: unknown;
  cleanupErrors: readonly string[];
  retainedState: {
    conversation: 'present' | 'absent' | 'unknown';
    space: 'present' | 'absent' | 'unknown';
  };
  verificationErrors: readonly string[];
}): CoagentError {
  const primary = errorMessage(input.primary);
  return new CoagentError(
    'internal',
    `会话 ${input.conversationId} 的团队约束 ${input.teamId} 写入失败，且未能完全回收会话现场：` +
      `原始失败：${primary}；清理失败：${input.cleanupErrors.join('；')}；` +
      `现场复核：Conversation=${input.retainedState.conversation}，space=${input.retainedState.space}` +
      (input.verificationErrors.length === 0
        ? ''
        : `；复核失败：${input.verificationErrors.join('；')}`),
    {
      details: {
        conversationId: input.conversationId,
        teamId: input.teamId,
        primaryError: primary,
        cleanupErrors: [...input.cleanupErrors],
        retainedState: input.retainedState,
        verificationErrors: [...input.verificationErrors],
        rolledBack: false,
      },
      cause: input.primary,
    },
  );
}

/**
 * 关单前要不要人放行的默认值（SPEC §5）。
 *
 * 规则只有一句：**看有没有第二个验收方**。
 * 人直接派的单，除了人自己没有别人能验收，所以默认 true；Agent（Manager/Leader）
 * 派的单，派单方就是验收方，默认 false —— 这才是 §5 说的"验收链默认全自动"。
 *
 * 03 号票期间这个值被硬编码成 true，因为那时根本没有 Manager，设 false 会让任务
 * 永久停在 submitted。Manager 上线后这个理由消失了，于是恢复成按派单方推定。
 */
export function defaultRequiresHumanAcceptance(delegatedBy: string): boolean {
  return agentIdOfActor(delegatedBy) === null;
}

export class TaskService {
  private readonly tasks: TaskStore;
  private readonly conversations: ConversationStore;
  private readonly inbox: InboxProjection;
  /**
   * 项目表的**只读**视图。
   *
   * 存在的理由只有一条：派单时给的 `projectId` 必须当场校验。存一个指向不存在
   * 项目的 id，症状是任务在项目活动流里永远不出现、而任何地方都不报错——
   * 与"过滤参数拼错却被静默忽略"是同一类失败（见 api/schemas.ts 顶部）。
   * 刻意不依赖 ProjectService：任务域只需要查状态，它没有任何办法迁移项目状态。
   */
  private readonly projects: ProjectStore;
  /** per-任务的串行链，保证同一任务上的迁移与事件严格有序。 */
  private readonly chains = new SerialChains();
  private readonly idempotency: IdempotencyGuard;

  private readonly loopGuard: LoopGuardSettings;
  /** worktree 台账的只读+降级写入口（07 号票）。真相源；创建/清理归 WorktreeService。 */
  private readonly worktreeLedger: TaskWorktreeStore;

  constructor(private readonly options: TaskServiceOptions) {
    // 运行时再拦一道（红线"必填或缺了 throw"）：JS 调用方绕过类型时，缺了闸门等于
    // "厂商额度池已冻结、派单却照出不误，且不报错"，必须与 AgentSupervisor 同款地
    // 在构造时就炸，而不是等第一单 delegate 跑出 undefined 调用。
    if (options.quota === undefined || options.quota === null) {
      throw new CoagentError(
        'internal',
        'TaskService 缺必填依赖 quota（VendorPoolGate）：没有它，厂商额度池冻结时' +
          '派单照出不误且不报错——这正是 11 号票"设了没生效且不报错"要堵的失败形态。',
      );
    }
    this.tasks = new TaskStore(options.db);
    this.conversations = new ConversationStore(options.db);
    this.projects = new ProjectStore(options.db);
    this.inbox = new InboxProjection(options.eventLog);
    this.idempotency = new IdempotencyGuard(options.eventLog);
    this.loopGuard = options.loopGuard ?? DEFAULT_LOOP_GUARD_SETTINGS;
    // worktree 台账（task_worktrees）是真相源（设计 §七双联）。submit 的干净度
    // 检查与「代码落点」校验读它；写只发生在 WorktreeService 与降级记录两处。
    this.worktreeLedger = new TaskWorktreeStore(options.db);
  }

  /**
   * 把同一个键上的操作排成队。
   *
   * 键通常是任务 id（{@link withTaskLock}），也可以是一次派单的幂等键——
   * 那时任务还不存在，但"同键的两次调用不能并发"这条要求是一样的。
   */
  private withChain<T>(key: string, fn: () => Promise<T>): Promise<T> {
    return this.chains.run(key, fn);
  }

  private withTaskLock<T>(taskId: string, fn: () => Promise<T>): Promise<T> {
    return this.withChain(taskId, fn);
  }

  /** 客户端幂等（SPEC §10：全员幂等）。实现见 kernel/events/idempotency.ts。 */
  private idempotent<T>(
    scope: string,
    context: IdempotencyScope,
    run: () => Promise<T>,
  ): Promise<T> {
    return this.idempotency.run(scope, context, run);
  }

  /** 状态迁移类调用的幂等作用域：调用方是那个 Agent（没有就是 actor），主体是任务。 */
  private static scopeOf(request: TransitionRequest): IdempotencyScope {
    return {
      callerId: request.agentId ?? request.actor,
      subjectId: request.taskId,
      key: request.idempotencyKey ?? null,
    };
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

  /**
   * 解析一次派单真正生效的团队。
   *
   * startWork 写下的 Conversation 约束是追加型事实；Manager MCP 必须在层级
   * 校验之前读取它，TaskService.delegate 也会在物化前再读一次，避免任何入口
   * 只靠提示词记住人的团队选择。
   */
  async resolveEffectiveDelegationTeam(input: {
    conversationId?: string | null;
    requestedTeamId?: string | null;
  }): Promise<string | null> {
    const requestedTeamId = input.requestedTeamId ?? null;
    if (input.conversationId === null || input.conversationId === undefined) {
      return requestedTeamId === null
        ? null
        : await this.options.teams.requireTeamName(requestedTeamId);
    }

    await this.conversations.require(input.conversationId);
    const [constraint] = await this.options.eventLog.query({
      conversationId: input.conversationId,
      types: [CONVERSATION_EVENT_TYPES.teamConstrained],
      limit: 1,
    });
    if (constraint === undefined) {
      return requestedTeamId === null
        ? null
        : await this.options.teams.requireTeamName(requestedTeamId);
    }
    if (constraint.teamId === null) {
      throw new CoagentError('internal', `会话 ${input.conversationId} 的团队约束事件缺少 teamId`, {
        details: { conversationId: input.conversationId, eventId: constraint.id },
      });
    }
    const constrainedTeamId = await this.options.teams.requireTeamName(constraint.teamId);
    if (requestedTeamId !== null && requestedTeamId !== constrainedTeamId) {
      throw new CoagentError(
        'conflict',
        `会话 ${input.conversationId} 已锁定团队 ${constrainedTeamId}，` +
          `delegate_task 不能改为 ${requestedTeamId}。请沿用原团队，或另开一条工作会话。`,
        {
          details: {
            conversationId: input.conversationId,
            constrainedTeamId,
            requestedTeamId,
            source:
              constraint.payload.source === 'explicit' ||
              constraint.payload.source === 'repository'
                ? constraint.payload.source
                : 'unknown',
          },
        },
      );
    }
    return constrainedTeamId;
  }

  /**
   * MCP Agent 的派单层级门禁。Human REST 不调用它，仍保留最高协调者的直派能力。
   */
  async assertAgentMayDelegateTo(input: {
    delegatorAgentId: string;
    assignee: string;
    teamId?: string | null;
  }): Promise<void> {
    const [delegator, assignee] = await Promise.all([
      this.options.agents.get(input.delegatorAgentId),
      this.options.agents.get(input.assignee),
    ]);

    if (
      input.teamId !== null &&
      input.teamId !== undefined &&
      input.teamId !== assignee.teamId
    ) {
      throw new CoagentError(
        'conflict',
        `显式团队归属 ${input.teamId} 与执行者 ${assignee.name} 的团队 ` +
          `${assignee.teamId ?? '（独立）'} 不一致。`,
        {
          details: {
            delegatorAgentId: delegator.id,
            assigneeAgentId: assignee.id,
            assigneeTeamId: assignee.teamId,
            requestedTeamId: input.teamId,
          },
        },
      );
    }

    if (delegator.role === 'manager') {
      if (assignee.role === 'leader') return;
      if (assignee.role === 'worker') {
        if (input.teamId !== null && input.teamId !== undefined) {
          throw new CoagentError(
            'conflict',
            `任务显式归属团队 ${input.teamId}，Manager 不能借独立 Worker ${assignee.name} ` +
              '绕过该团队的 Leader；请把整块工作派给该团队 Leader。',
            {
              details: {
                delegatorAgentId: delegator.id,
                assigneeAgentId: assignee.id,
                requestedTeamId: input.teamId,
              },
            },
          );
        }
        if (assignee.teamId === null) return;
        throw new CoagentError(
          'conflict',
          `Manager 不能越级把任务直接派给团队 ${assignee.teamId} 的 Worker ${assignee.name}；` +
            '请把整块工作派给该团队的 Leader。',
          {
            details: {
              delegatorAgentId: delegator.id,
              assigneeAgentId: assignee.id,
              teamId: assignee.teamId,
            },
          },
        );
      }
    }

    if (delegator.role === 'leader') {
      if (assignee.role === 'worker' && assignee.teamId === delegator.teamId) return;
      throw new CoagentError(
        'conflict',
        `Leader ${delegator.name} 只能给本团队 Worker 派单；${assignee.name} 不在它的 Worker 指挥范围内。`,
        {
          details: {
            delegatorAgentId: delegator.id,
            delegatorTeamId: delegator.teamId,
            assigneeAgentId: assignee.id,
            assigneeRole: assignee.role ?? null,
            assigneeTeamId: assignee.teamId,
          },
        },
      );
    }

    throw new CoagentError(
      'conflict',
      `Agent ${delegator.name} 的角色 ${delegator.role ?? 'unknown'} 不能使用 delegate_task 派单。`,
      { details: { delegatorAgentId: delegator.id, role: delegator.role ?? null } },
    );
  }

  readSpec(task: TaskRecord): string {
    return readSpec(task.dir);
  }

  createConversation(input: {
    title: string;
    createdBy?: string;
    participants?: string[];
  }): Promise<ConversationRecord> {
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

  private async inspectConversationScene(conversationId: string): Promise<{
    retainedState: {
      conversation: 'present' | 'absent' | 'unknown';
      space: 'present' | 'absent' | 'unknown';
    };
    verificationErrors: string[];
  }> {
    let conversation: 'present' | 'absent' | 'unknown' = 'unknown';
    let space: 'present' | 'absent' | 'unknown' = 'unknown';
    const verificationErrors: string[] = [];
    try {
      conversation =
        (await this.conversations.findById(conversationId)) === null ? 'absent' : 'present';
    } catch (error) {
      verificationErrors.push(`Conversation：${errorMessage(error)}`);
    }
    try {
      await this.options.spaces.resolve(`conversation:${conversationId}`);
      space = 'present';
    } catch (error) {
      if (
        error instanceof CoagentError &&
        error.details?.subjectType === 'conversation' &&
        error.details?.subjectId === conversationId
      ) {
        space = 'absent';
      } else {
        verificationErrors.push(`space：${errorMessage(error)}`);
      }
    }
    return { retainedState: { conversation, space }, verificationErrors };
  }

  /** 某个参与者（human / agent:<id>）名下的会话，最近的在前。 */
  listConversationsFor(actor: string, limit?: number): Promise<ConversationRecord[]> {
    return this.conversations.listForParticipant(actor, limit);
  }

  /** 线程投影：任务线程或会话线程（SPEC §7：同一条流按关联字段过滤）。 */
  readThread(filter: {
    taskId?: string;
    conversationId?: string;
    since?: number;
    limit?: number;
  }): Promise<KernelEvent[]> {
    return this.options.eventLog.query({
      ...(filter.taskId !== undefined ? { taskId: filter.taskId } : {}),
      ...(filter.conversationId !== undefined ? { conversationId: filter.conversationId } : {}),
      ...(filter.since !== undefined ? { since: filter.since } : {}),
      limit: filter.limit ?? 100,
      order: 'asc',
    });
  }

  /** MCP 读取线程前的成员门禁；成员关系只从协作空间权威表读取。 */
  async assertThreadReadableByAgent(input: {
    agentId: string;
    taskId?: string;
    conversationId?: string;
  }): Promise<void> {
    const subjectType = input.taskId !== undefined ? 'task' : 'conversation';
    const subjectId = input.taskId ?? input.conversationId;
    if (subjectId === undefined) {
      throw new CoagentError('invalid_request', '读取线程时必须给 taskId 或 conversationId。');
    }

    const target = await this.options.spaces.requireForSubject(subjectType, subjectId);
    let afterId: string | undefined;
    for (;;) {
      const spaces = await this.options.spaces.spacesForMember(
        { type: 'agent', id: input.agentId },
        {
          limit: 1_000,
          ...(afterId !== undefined ? { afterId } : {}),
        },
      );
      if (spaces.some((space) => space.id === target.id)) return;
      if (spaces.length < 1_000) break;
      afterId = spaces.at(-1)!.id;
    }

    const historicalIdentities = new Set(
      (await this.options.spaces.identitiesForMember({ type: 'agent', id: input.agentId })).map(
        formatMemberRef,
      ),
    );
    let since = 0;
    for (;;) {
      const events = await this.options.eventLog.query({
        ...(subjectType === 'task' ? { taskId: subjectId } : { conversationId: subjectId }),
        types: [
          SPACE_EVENT_TYPES.created,
          SPACE_EVENT_TYPES.memberAdded,
          SPACE_EVENT_TYPES.memberRemoved,
        ],
        since,
        limit: 1_000,
        order: 'asc',
      });
      const wasMember = events.some((event) => {
        if (event.type === SPACE_EVENT_TYPES.created) {
          const members = event.payload.members;
          return (
            Array.isArray(members) &&
            members.some(
              (member) => typeof member === 'string' && historicalIdentities.has(member),
            )
          );
        }
        const member = event.payload.member;
        return typeof member === 'string' && historicalIdentities.has(member);
      });
      if (wasMember) return;
      if (events.length < 1_000) break;
      since = events.at(-1)!.seq;
    }

    throw new CoagentError(
      'conflict',
      `你不是协作空间「${target.title}」的成员，不能读取这条线程。`,
      { details: { agentId: input.agentId, spaceId: target.id, subjectType, subjectId } },
    );
  }

  inboxProjection(): InboxProjection {
    return this.inbox;
  }

  /**
   * 建一条会话。
   *
   * 自 24 号票起**由协作空间服务实现**：会话（线程）与空间（成员表）必须一起诞生，
   * 否则"建了会话忘了开空间"就是一种可能状态，而它的症状是那条会话上谁都收不到消息。
   * `participants` 参数保留（REST 的 `POST /api/conversations` 用它），
   * 在这里转成成员单位——线上字段名不变，权威换了地方。
   */
  private async doCreateConversation(input: {
    title: string;
    createdBy?: string;
    participants?: string[];
  }): Promise<ConversationRecord> {
    const createdBy = input.createdBy ?? ACTOR_HUMAN;
    const members: SpaceMemberRef[] = (input.participants ?? [])
      .filter((actor) => actor !== ACTOR_KERNEL)
      .map((actor) => actorToMember(actor));
    const { conversation } = await this.options.spaces.createConversationSpace({
      title: input.title,
      createdBy,
      // 人机频道与 `coagent do` 建的会话都是内核作为副作用开出来的，
      // 审计上它们不是"人显式建的空间"——origin 必须如实。
      origin: 'kernel',
      members,
    });
    return conversation;
  }

  /**
   * 往会话线程发一条消息（人机频道的双向发言都走这里）。
   *
   * `deliver` 决定要不要顺带投给线程上的 Agent 参与者：
   * - 人说话 → 要投（否则 Manager 永远不知道人回了什么，澄清一轮就断在这儿）；
   * - Agent 说话 → 不投（那是说给人听的；投回去会让 Agent 收到自己的话）。
   *
   * 投递失败**不吞**：会话里留下 dispatch_failed 事件并抛错，因为"人说了话、
   * 而对面根本没收到"与"对面收到了还没回"在任何视图里长得一模一样。
   */
  async postConversationMessage(input: {
    conversationId: string;
    text: string;
    actor?: string;
    agentId?: string | null;
    /** 默认按 actor 判定：人说话就投递，Agent 说话不投递 */
    deliver?: boolean;
    idempotencyKey?: string | null;
  }): Promise<{ event: KernelEvent; deliveredTo: string[] }> {
    const conversation = await this.conversations.require(input.conversationId);
    const actor = input.actor ?? ACTOR_HUMAN;
    const isAgentSpeaking = agentIdOfActor(actor) !== null;

    // 冻结的空间不再投递（24 号票第 10 条验收标准）。校验放在落库之前：
    // 一条"记了账但谁都收不到"的消息与"对面还没回"在任何视图里长得一模一样，
    // 而这一条恰恰是可以当场说清的（本项目红线：严禁静默失效）。
    const space = await this.options.spaces.requireForSubject('conversation', conversation.id);
    await this.options.spaces.assertDeliverable(space);

    const event = await this.options.eventLog.append({
      type: CONVERSATION_EVENT_TYPES.message,
      actor,
      conversationId: conversation.id,
      ...(input.agentId ? { agentId: input.agentId } : {}),
      ...(input.idempotencyKey
        ? { idempotencyKey: `conversation-message:${conversation.id}:${input.idempotencyKey}` }
        : {}),
      payload: { text: input.text },
    });

    const shouldDeliver = input.deliver ?? !isAgentSpeaking;
    if (!shouldDeliver) return { event, deliveredTo: [] };

    // 收件人取自**权威成员表**（经空间域展开 team 成员），不是 participants 那份
    // 派生投影：一个后来才被实例化进团队的 Agent 必须立刻收得到这条会话的消息，
    // 而派生投影只在成员变动时才刷新。
    const speaker = agentIdOfActor(actor);
    const targets = (await this.options.spaces.agentMembersOf(space.id)).filter(
      (id) => id !== speaker,
    );

    const deliveredTo: string[] = [];
    for (const agentId of targets) {
      await this.deliverToConversationAgent(conversation, agentId, {
        text: renderHumanReplyMessage(conversation, input.text),
        actor,
      });
      deliveredTo.push(agentId);
    }
    return { event, deliveredTo };
  }

  /**
   * 把一条消息投给会话里的某个 Agent，并把它的 CLI 会话 id 记进 conversation。
   *
   * 记 session id 是 SPEC §4 的 `agent_session_ids` 落地：将来要"接着这条线程聊"
   * 就得知道当初用的是哪个会话存档（SPEC §2 约束 4：resume 必须回原会话与原目录）。
   */
  private async deliverToConversationAgent(
    conversation: ConversationRecord,
    agentId: string,
    message: { text: string; actor: string },
  ): Promise<void> {
    try {
      const delivered = (await this.options.agents.send(agentId, {
        text: message.text,
        actor: message.actor,
        conversationId: conversation.id,
      })) as TaskAgentRef | undefined;
      const sessionId = delivered?.sessionId ?? null;
      if (sessionId) {
        await this.conversations
          .recordAgentSession(conversation.id, agentId, sessionId)
          .catch((error) => this.options.onError?.(error));
      }
    } catch (error) {
      await this.options.eventLog
        .append({
          type: CONVERSATION_EVENT_TYPES.dispatchFailed,
          actor: ACTOR_KERNEL,
          conversationId: conversation.id,
          agentId,
          payload: {
            reason: error instanceof Error ? error.message : String(error),
            text: clip(message.text, 500),
          },
        })
        .catch((logError) => this.options.onError?.(logError));
      throw error;
    }
  }

  /**
   * 项目下尚未收尾的任务数（{@link ProjectTaskPort} 的一员）。
   *
   * 走 SQL 聚合而不是拉回列表再数：闸门数字必须诚实，理由见 TaskStore 同名方法。
   */
  async countOpenTasks(projectId: string): Promise<number> {
    const byStatus = await this.tasks.countByStatusForProject(projectId);
    return Object.entries(byStatus)
      .filter(([status]) => !isTaskSettled(status))
      .reduce((sum, [, count]) => sum + count, 0);
  }

  /**
   * 项目下按状态的任务计数（{@link ProjectTaskPort} 的一员）。
   *
   * 同样走 SQL 聚合：驾驶舱那排数字若由带 limit 的任务清单分组得来，
   * 大项目上会静静地报少，而且看不出它在说谎。
   */
  async countByStatusForProject(projectId: string): Promise<Record<string, number>> {
    return this.tasks.countByStatusForProject(projectId);
  }

  /**
   * 把一个既有任务挂进项目（08 号票：Task → Project 升格链条的第二步）。
   *
   * 只改归属、不碰状态机——正在跑的任务被升格之后还在跑。事件挂在**任务的串行链**上，
   * 与该任务的其他事件严格有序，否则项目活动流里会出现"任务先完成、后加入项目"。
   *
   * 它是 {@link ProjectTaskPort} 的实现之一：项目域能对任务做的事仅此而已。
   */
  assignProject(input: { taskId: string; projectId: string; actor: string }): Promise<TaskRecord> {
    return this.withTaskLock(input.taskId, async () => {
      const task = await this.tasks.require(input.taskId);
      if (task.projectId === input.projectId) return task;
      await this.requireProjectOpenForWork(input.projectId);

      const updated = await this.tasks.assignProject(task.id, input.projectId);
      if (updated === null) {
        throw new CoagentError('task_not_found', `找不到任务 "${task.id}"`, {
          details: { taskId: task.id },
        });
      }
      await this.options.eventLog.append({
        type: PROJECT_EVENT_TYPES.taskAttached,
        actor: input.actor,
        taskId: updated.id,
        projectId: input.projectId,
        teamId: updated.teamId,
        payload: {
          taskId: updated.id,
          title: updated.title,
          status: updated.status,
          previousProjectId: task.projectId,
        },
      });
      return updated;
    });
  }

  /**
   * 往任务线程发一条消息（21 号票：Agent 间消息投递的核心执法点）。
   *
   * `kind` 决定投不投、唤不唤醒（推演 §3.3，与业务分类解耦）：
   * - `inform`（默认）：只落这条事件，不投递——纯进度播报，人在 GUI/CLI 照样看得见。
   * - `request`：投递并唤醒 `to` 指定的收件人，先过可达性
   *   （{@link CollaborationSpaceService.reachabilityBetween}）；不可达**报错**
   *   而不是静默不投（本项目红线）。
   * - `escalate`：投递并唤醒**内核沿派单边解析**出的收件人（`task.delegatedBy`）；
   *   解析不到（派单方是人，或发起者本身已是派单方）就转人，这是它的设计出路，
   *   不算失败。
   *
   * 完成/验收/取消不占这里的档位，继续走 `submit_task` / `accept_result` / `cancel_task`。
   *
   * ## 事件先落库，再投递——顺序不能反
   *
   * 落库失败或进程中途没了时，这条消息仍在事件日志里；反过来则彻底丢失
   * （与 supervisor.ts 的 `send()` 同一条纪律，理由见那里的注释）。
   *
   * ## 任务线程投递前执法空间冻结（本票收掉 24 号票留下的接口债）
   *
   * `assertDeliverable` 挡在**追加事件之前**，与 `postConversationMessage` 同一个
   * 位置——冻结的任务线程不接受任何新消息，不止是不投递。
   *
   * ## 防循环三段式
   *
   * `request` / `escalate` 每次投递尝试都经 `TaskStore.bumpLoopCounters` 原子自增
   * 链深与无进展计数（见 loop-guard.ts）；`inform` 不参与——它本来就不唤醒任何人，
   * 谈不上"因果级联"。
   *
   * ## 全流程可幂等
   *
   * 与 `ack` / `submit` 同款：整段（含落库与投递副作用）包在 `IdempotencyGuard` 里，
   * 重复调用只重放首次结果，不会把同一条消息再投第二次。
   */
  async postTaskMessage(input: {
    taskId: string;
    text: string;
    actor?: string;
    agentId?: string | null;
    /** 投递语义档位，默认 `inform`（不投递，只落日志）。 */
    kind?: MessageKind;
    /** `request` 必填：收件人（Agent id 或名称，也接受 `agent:<id>` 形态）。 */
    to?: string | null;
    /** `request` 必填的子类型，纯标签与路由输入，不承担投递语义。 */
    requestType?: RequestType | null;
    /** `escalate` 必填的子类型，纯标签与路由输入。 */
    reason?: EscalateReason | null;
    idempotencyKey?: string | null;
  }): Promise<{ event: KernelEvent; delivery: MessageDeliveryOutcome }> {
    const kind: MessageKind = input.kind ?? 'inform';
    this.assertKindParams(kind, input);
    return this.withTaskLock(input.taskId, () =>
      this.idempotent(
        'post_task_message',
        TaskService.scopeOf({
          taskId: input.taskId,
          actor: input.actor ?? ACTOR_HUMAN,
          agentId: input.agentId ?? null,
          idempotencyKey: input.idempotencyKey ?? null,
        }),
        () => this.doPostTaskMessage(kind, input),
      ),
    );
  }

  /** 每档只接受自己的那一套参数，多给/少给都报错——绝不静默忽略多余参数。 */
  private assertKindParams(
    kind: MessageKind,
    input: { to?: string | null; requestType?: RequestType | null; reason?: EscalateReason | null },
  ): void {
    const has = (v: string | null | undefined): boolean => v !== undefined && v !== null && v !== '';
    if (kind === 'inform') {
      if (has(input.to) || has(input.requestType) || has(input.reason)) {
        throw new CoagentError(
          'invalid_request',
          'kind: inform 不投递、不唤醒任何人，不接受 to / requestType / reason——' +
            '给了这些参数会让人误以为它们生效了。要定向唤醒请用 kind: request 或 escalate。',
          { details: { kind } },
        );
      }
      return;
    }
    if (kind === 'request') {
      if (!has(input.to)) {
        throw new CoagentError(
          'invalid_request',
          'kind: request 必须显式指定收件人（to）——它不像 escalate 那样由内核解析。',
          { details: { kind } },
        );
      }
      if (!has(input.requestType)) {
        throw new CoagentError(
          'invalid_request',
          `kind: request 必须指定 requestType（${REQUEST_TYPES.join(' / ')}）。`,
          { details: { kind } },
        );
      }
      if (has(input.reason)) {
        throw new CoagentError(
          'invalid_request',
          'kind: request 不接受 reason——那是 escalate 的参数，两者不能同时给。',
          { details: { kind } },
        );
      }
      return;
    }
    // escalate
    if (!has(input.reason)) {
      throw new CoagentError(
        'invalid_request',
        `kind: escalate 必须指定 reason（${ESCALATE_REASONS.join(' / ')}）。`,
        { details: { kind } },
      );
    }
    if (has(input.to)) {
      throw new CoagentError(
        'invalid_request',
        'kind: escalate 的收件人由内核沿派单边解析，不接受显式 to——' +
          '给了会让人以为可以指定收件人，实际会被忽略。',
        { details: { kind } },
      );
    }
    if (has(input.requestType)) {
      throw new CoagentError(
        'invalid_request',
        'kind: escalate 不接受 requestType——那是 request 的参数。',
        { details: { kind } },
      );
    }
  }

  private async doPostTaskMessage(
    kind: MessageKind,
    input: {
      taskId: string;
      text: string;
      actor?: string;
      agentId?: string | null;
      to?: string | null;
      requestType?: RequestType | null;
      reason?: EscalateReason | null;
    },
  ): Promise<{ event: KernelEvent; delivery: MessageDeliveryOutcome }> {
    const task = await this.tasks.require(input.taskId);
    const actor = input.actor ?? ACTOR_HUMAN;

    // 冻结的任务线程不接受任何新消息（不止是不投递）——见方法注释。
    const space = await this.options.spaces.requireForSubject('task', task.id);
    await this.options.spaces.assertDeliverable(space);

    const event = await this.options.eventLog.append({
      type: TASK_EVENT_TYPES.message,
      actor,
      taskId: task.id,
      teamId: task.teamId,
      projectId: task.projectId,
      ...(input.agentId ? { agentId: input.agentId } : {}),
      payload: {
        text: input.text,
        kind,
        ...(input.to ? { to: input.to } : {}),
        ...(input.requestType ? { requestType: input.requestType } : {}),
        ...(input.reason ? { reason: input.reason } : {}),
      },
    });

    // 人发起消息重开因果链，但**不清无进展预算**（推演 §3.4、§4.6）：两者的重置
    // 条件刻意不同，否则人偶尔插一句话就会连带把预算也免单。
    //
    // 21 号票实现时这里还是一条"备好了但没有产品面入口"的能力（见设计文档 §6.2）；
    // 15 号票把入口补上了——但走的是**另一个方法** {@link postHumanTaskMessage}
    // （`POST /api/tasks/:id/messages` / `coagent say task:<id>`），不是这一个。
    // 这条分支因此仍然保留：内核 API 直调本方法并传人 actor 是合法用法（测试就在用），
    // 而两处都重置链深比"只在其中一处重置"更不容易出错。
    // 只有 `kind: inform` 才可能是人发起的（request/escalate 下面会因非 Agent actor
    // 报错），所以放在这里、`inform` 提前返回之前执行。
    if (isHumanActor(actor)) {
      await this.tasks.resetChainDepth(task.id).catch((error) => this.options.onError?.(error));
    }

    if (kind === 'inform') return { event, delivery: { attempted: false } };

    // request/escalate 只能由 Agent 发起——人的话另有专门通道（人机频道 say、
    // Inbox 放行/打回），这两档要解的是"沿派单边解析"与"可达性"，对人没有意义。
    const senderAgentId = this.requireSenderAgentId(actor, kind);
    const sender = await this.options.agents.get(senderAgentId);

    if (kind === 'request') {
      const delivery = await this.deliverRequest(task, {
        senderAgentId,
        senderName: sender.name,
        to: input.to!,
        requestType: input.requestType!,
        text: input.text,
      });
      return { event, delivery };
    }

    const delivery = await this.deliverEscalate(task, {
      senderAgentId,
      senderName: sender.name,
      reason: input.reason!,
      text: input.text,
      viaSpaceId: space.id,
    });
    return { event, delivery };
  }

  private requireSenderAgentId(actor: string, kind: MessageKind): string {
    const id = agentIdOfActor(actor);
    if (id === null) {
      throw new CoagentError(
        'invalid_request',
        `kind: ${kind} 只能由 Agent 发起（当前 actor 是 "${actor}"）。`,
        { details: { actor, kind } },
      );
    }
    return id;
  }

  /**
   * `request`：收件人显式指定，且必须在可达范围内（推演 §4.5：共处同一个未冻结的
   * 协作空间——不限于当前这条任务线程，peer 通道走的正是这条路）。
   */
  private async deliverRequest(
    task: TaskRecord,
    input: {
      senderAgentId: string;
      senderName: string;
      to: string;
      requestType: RequestType;
      text: string;
    },
  ): Promise<MessageDeliveryOutcome> {
    // `to` 既接受裸 id/名称也接受 `agent:<id>` 形态——Worker 从 get_task 里读到的
    // 派单方就是 `agent:<id>` 这个形态，逼它自己切字符串只会增加出错面。
    const toRef = input.to.startsWith('agent:') ? input.to.slice('agent:'.length) : input.to;
    const recipient = await this.options.agents.get(toRef);

    const reachability = await this.options.spaces.reachabilityBetween({
      from: { type: 'agent', id: input.senderAgentId },
      to: { type: 'agent', id: recipient.id },
    });
    if (!reachability.reachable) {
      throw new CoagentError('conflict', reachability.message, {
        details: {
          reachabilityReason: reachability.reason,
          from: input.senderAgentId,
          to: recipient.id,
        },
      });
    }

    return this.attemptLoopGuardedDelivery(task, {
      senderAgentId: input.senderAgentId,
      senderName: input.senderName,
      recipientAgentId: recipient.id,
      recipientName: recipient.name,
      viaSpaceId: reachability.via.id,
      text: renderRequestMessage(task, {
        fromAgentName: input.senderName,
        requestType: input.requestType,
        text: input.text,
      }),
      kindLabel: `request/${input.requestType}`,
    });
  }

  /**
   * `escalate`：收件人由内核沿派单边解析（当前任务的 `delegatedBy`）；解析不到
   * 就转人——这是它本来的设计出路，**不受空间约束**（派单方与承接方恒共处任务线程
   * 那个空间，重复判反而多一次无意义的查询）。
   */
  private async deliverEscalate(
    task: TaskRecord,
    input: {
      senderAgentId: string;
      senderName: string;
      reason: EscalateReason;
      text: string;
      viaSpaceId: string;
    },
  ): Promise<MessageDeliveryOutcome> {
    const targetAgentId = this.resolveEscalationTargetAgentId(task, input.senderAgentId);
    if (targetAgentId === null) {
      // 「发起者就是派单方」这一档在 06 号票（Leader 层）之后**语义不变**：
      // 沿的是**这条线程**的派单边，而一条任务线程只有两端。Leader 在自己派出去的
      // 子任务上 escalate 时，那条线程的上一级就是它自己，没有更上一级可去——
      // 它要向上反映得去 Manager 派给它的那条线程。做成"自动跨线程找上级"是错的：
      // 那会把一条 Manager 从没听说过的子任务的上下文，投进它手上另一个任务的会话里。
      const why =
        agentIdOfActor(task.delegatedBy) === null
          ? '这个任务的派单方是人，escalate 直接转人。'
          : '发起者本身就是这条任务线程的派单方，这条线程上没有更上一级可去，直接转人。' +
            '（你若是 Leader：要向上反映请到派给你的那条任务线程上 escalate，那条线程的上一级才是 Manager。）';
      await this.recordUndelivered(task, { reason: 'escalated_to_human', detail: why });
      await this.notify(task, NOTIFICATION_TASK_EVENT_TYPES.messageEscalated, {
        severity: 'warn',
        title: `${input.senderName} 升级了一件事：${task.title}`,
        detail: `${input.text}\n\n（${why}）`,
        hint: `完整上下文：coagent watch task:${task.id}`,
      });
      return { attempted: true, delivered: false, reason: 'escalated_to_human', detail: why };
    }

    const target = await this.options.agents.get(targetAgentId);
    return this.attemptLoopGuardedDelivery(task, {
      senderAgentId: input.senderAgentId,
      senderName: input.senderName,
      recipientAgentId: target.id,
      recipientName: target.name,
      viaSpaceId: input.viaSpaceId,
      text: renderEscalateMessage(task, {
        fromAgentName: input.senderName,
        reason: input.reason,
        text: input.text,
      }),
      kindLabel: `escalate/${input.reason}`,
    });
  }

  /** 沿派单边解析："我"够不着的话，找派我这个任务的那一位。 */
  private resolveEscalationTargetAgentId(task: TaskRecord, senderAgentId: string): string | null {
    const delegatorAgentId = agentIdOfActor(task.delegatedBy);
    if (delegatorAgentId === null) return null;
    if (delegatorAgentId === senderAgentId) return null;
    return delegatorAgentId;
  }

  /**
   * 一个任务可能后来又被挂进别的会话，但唤醒链必须始终回到最初物化它的根会话。
   * ConversationStore 已按 link.created_at、conversation_id 稳定排序，因此只取第一条。
   */
  private async rootConversationIdForTask(taskId: string): Promise<string | null> {
    const [conversationId] = await this.conversations.linkedConversations('task', taskId);
    return conversationId ?? null;
  }

  /** TaskService 内所有会唤醒 Agent 的任务消息都必须携带同一条根会话 lineage。 */
  private async sendTaskAgent(
    agentId: string,
    taskId: string,
    message: Omit<DispatchMessage, 'taskId' | 'conversationId'>,
  ): Promise<unknown> {
    return this.options.agents.send(agentId, {
      ...message,
      taskId,
      conversationId: await this.rootConversationIdForTask(taskId),
    });
  }

  /**
   * `request` / `escalate` 共用的最后一步：过防循环三段式，过了就真的投递。
   *
   * 计数**先自增再判断**——即使这一次因为熔断没投给原定收件人，这次尝试本身
   * 仍然计入链深与无进展预算（它确实是一次"想推进"的尝试，不计入的话熔断
   * 本身就可能被绕开）。
   *
   * 链深按"对话对象"（`chainPeerKey`）区分——同一任务上"我问 A"与"我问 B"是
   * 两条互不相关的链，不该共享一个计数（见 loop-guard.ts 的说明）。
   * `no_progress_count` 不受这条影响，仍按任务整体累加（票面定案：per-任务）。
   */
  private async attemptLoopGuardedDelivery(
    task: TaskRecord,
    input: {
      senderAgentId: string;
      senderName: string;
      recipientAgentId: string;
      recipientName: string;
      viaSpaceId: string;
      text: string;
      /** 给人看的一句话标签，如 `request/question`、`escalate/blocked`。 */
      kindLabel: string;
    },
  ): Promise<MessageDeliveryOutcome> {
    const pairKey = chainPeerKey(input.senderAgentId, input.recipientAgentId);
    const bumped = await this.tasks.bumpLoopCounters(task.id, pairKey);
    const verdict = evaluateLoopGuard(bumped, this.loopGuard);
    if (verdict.tripped) {
      const detail =
        verdict.breach === 'chain_ttl'
          ? `因果链 TTL 到顶（链深 ${verdict.counts.chainDepth} 超过上限 ${this.loopGuard.maxChainDepth}）`
          : `无进展预算用尽（连续 ${verdict.counts.noProgressCount} 条消息没有任何状态推进，超过上限 ${this.loopGuard.maxNoProgressMessages}）`;
      await this.recordUndelivered(task, {
        reason: verdict.breach,
        detail,
        to: input.recipientAgentId,
        chainDepth: verdict.counts.chainDepth,
        noProgressCount: verdict.counts.noProgressCount,
      });
      await this.notify(task, NOTIFICATION_TASK_EVENT_TYPES.messageEscalated, {
        severity: 'warn',
        title: `消息投递触发防循环熔断：${task.title}`,
        detail: renderMessageEscalationHint({
          fromAgentName: input.senderName,
          toDescription: `${input.recipientName}（${input.kindLabel}）`,
          reasonLabel: `触发了${detail}`,
          taskId: task.id,
          chainDepth: verdict.counts.chainDepth,
          noProgressCount: verdict.counts.noProgressCount,
        }),
        hint: `完整对话：coagent watch task:${task.id}`,
      });
      return {
        attempted: true,
        delivered: false,
        reason: verdict.breach,
        detail,
        chainDepth: verdict.counts.chainDepth,
        noProgressCount: verdict.counts.noProgressCount,
      };
    }

    try {
      // actor 是真实发件人，不是内核——收件人的事件流里应看到"是谁在跟它说话"，
      // 而不是把每一条 request/escalate 都记成内核说的话。
      await this.sendTaskAgent(input.recipientAgentId, task.id, {
        text: input.text,
        actor: actorForAgent(input.senderAgentId),
      });
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      await this.recordUndelivered(task, {
        reason: 'recipient_undeliverable',
        detail,
        to: input.recipientAgentId,
        chainDepth: bumped.chainDepth,
        noProgressCount: bumped.noProgressCount,
      });
      // 报错而不是静默不投（本项目红线）：调用方（发起 Agent）据此自行决定下一步
      // ——换个人 request，或自己 escalate / request_human。这一档刻意不自动转人：
      // "对方此刻投不进去"与撞上防循环熔断是两类不同的事，前者需要发起者判断。
      throw new CoagentError('conflict', `${input.recipientName} 此刻投不进去：${detail}`, {
        details: { recipientAgentId: input.recipientAgentId, reason: 'recipient_undeliverable' as UndeliveredReason },
      });
    }

    return {
      attempted: true,
      delivered: true,
      toAgentId: input.recipientAgentId,
      toAgentName: input.recipientName,
      viaSpaceId: input.viaSpaceId,
      chainDepth: bumped.chainDepth,
      noProgressCount: bumped.noProgressCount,
    };
  }

  /** 四种 UndeliveredReason 的共同落点：线程可见，绝不静默（推演 §4.6）。 */
  private async recordUndelivered(
    task: TaskRecord,
    input: {
      reason: UndeliveredReason;
      detail: string;
      to?: string | null;
      chainDepth?: number;
      noProgressCount?: number;
    },
  ): Promise<void> {
    await this.options.eventLog
      .append({
        type: TASK_EVENT_TYPES.messageUndelivered,
        actor: ACTOR_KERNEL,
        taskId: task.id,
        teamId: task.teamId,
        projectId: task.projectId,
        payload: {
          reason: input.reason,
          detail: input.detail,
          to: input.to ?? null,
          ...(input.chainDepth !== undefined ? { chainDepth: input.chainDepth } : {}),
          ...(input.noProgressCount !== undefined ? { noProgressCount: input.noProgressCount } : {}),
        },
      })
      .catch((error) => this.options.onError?.(error));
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
   * 仓库注册表只决定团队上下文；真正选人仍在这里，而且被限定在该团队内。
   * 这样“当前目录属于谁”与“此刻谁可接活”不会被揉成一套隐式猜测。
   */
  async routeWorker(
    explicit?: string | null,
    teamId?: string | null,
  ): Promise<{ agent: TaskAgentRef; reason: string }> {
    if (explicit) {
      const agent = await this.options.agents.get(explicit);
      // 冻结闸（11 号票）：人显式点名的直派也受厂商池约束——指定得再明确，
      // 冻结的那家厂商此刻也派不出去。在这里炸，下游 startWork 就连会话都不建。
      this.options.quota.assertDispatchAllowed(agent.vendor);
      return { agent, reason: `你用 --agent 显式指定了 ${agent.name}` };
    }

    const workers = await this.options.agents.list({
      role: 'worker',
      ...(teamId ? { teamId } : {}),
    });
    // 判据走 wakesOnMessage（同 startWorkViaManager）：手写的 `!== disabled && !== error`
    // 每多一处就多一个"新增第五个状态时会漏改"的地方
    const usable = workers.filter(
      (a) => a.state !== undefined && wakesOnMessage(a.state as AgentState),
    );

    if (usable.length === 0) {
      // "没有 Worker"与"有 Leader 但没有 Worker"的下一步不一样（06 号票）：
      // 直派这条路是人绕过 Manager 的控制面，它不该在队里明明站着一个 Leader 时
      // 只会说"先建一个 Worker"——那是把人往"自己拆活直接派"上引，正是不越级要防的。
      const leaders = (await this.options.agents.list({
        role: 'leader',
        ...(teamId ? { teamId } : {}),
      })).filter(
        (a) => a.state !== undefined && wakesOnMessage(a.state as AgentState),
      );
      throw new CoagentError(
        'precondition_failed',
        (workers.length === 0
          ? teamId
            ? `团队 ${teamId} 当前没有任何 Worker Agent。请先按团队模板起人，或用 --agent 明确指定可承接者。`
            : '当前没有任何 Worker Agent。先建一个：`coagent agent create <名称> --cwd <目录>`。'
          : `${teamId ? `团队 ${teamId} 的` : '现有的'} Worker Agent 都处于停用或异常态，无法派单。` +
            '用 `coagent agent list` 查看，再 `coagent agent wake <名称>` 恢复。') +
          (leaders.length > 0
            ? `\n（可用的 Team Leader：${leaders.map((a) => a.name).join('、')}。` +
              '整块活可以直接派给 Leader，由它在团队内部拆解与分派：`--agent <Leader 名>`。)'
            : ''),
        { details: { teamId: teamId ?? null, workerCount: workers.length, leaderCount: leaders.length } },
      );
    }
    if (usable.length > 1) {
      throw new CoagentError(
        'invalid_request',
        `${teamId ? `团队 ${teamId} 有` : '有'} ${usable.length} 个可用的 Worker` +
          `（${usable.map((a) => a.name).join('、')}），` +
          '内核不替你猜派给谁。请用 `--agent <名称>` 指定。' +
          '（自动选人是 Manager 的职责，由后续版本提供。）',
        {
          details: {
            teamId: teamId ?? null,
            candidates: usable.map((a) => ({ id: a.id, name: a.name })),
          },
        },
      );
    }

    const only = usable[0]!;
    // 冻结闸（11 号票）：自动路由选中的唯一 Worker 所属厂商已冻结时，在这里炸，
    // 不静默改派给别人——这家冻了不代表别家能接，那是 Manager 的拆解职责。
    this.options.quota.assertDispatchAllowed(only.vendor);
    return {
      agent: only,
      reason: `${teamId ? `团队 ${teamId} 内` : '当前'}只有 ${only.name} 一个可用 Worker，自动路由给它`,
    };
  }

  // -------------------------------------------------------------------------
  // create / assign / delegate：任务建立与派发（SPEC §10）
  // -------------------------------------------------------------------------

  /**
   * 建立尚未指派的任务现场。
   *
   * 它与 {@link delegate} 刻意分开：create 不解析/唤醒 Agent，也不发送派单消息；
   * 成功边界只有任务记录、目录骨架与 task_thread 空间。
   */
  async create(input: CreateTaskRequest): Promise<TaskRecord> {
    if (input.conversationId) await this.conversations.require(input.conversationId);
    const effectiveProjectId =
      input.projectId === null || input.projectId === undefined
        ? null
        : (await this.requireProjectOpenForWork(input.projectId)).id;
    const effectiveTeamId =
      input.teamId === null || input.teamId === undefined
        ? null
        : await this.options.teams.requireTeamName(input.teamId);

    const taskId = newId('task');
    const dir = path.join(this.options.tasksRoot, taskId);
    const undo: Array<() => Promise<void>> = [];
    let task: TaskRecord | null = null;

    try {
      task = await this.tasks.create({
        id: taskId,
        title: input.title,
        status: 'unassigned',
        dir,
        delegatedBy: input.delegatedBy,
        assigneeAgentId: null,
        teamId: effectiveTeamId,
        projectId: effectiveProjectId,
        planNodeId: input.planNodeId ?? null,
        requiresHumanAcceptance:
          input.requiresHumanAcceptance ?? defaultRequiresHumanAcceptance(input.delegatedBy),
      });
      undo.push(() => this.tasks.hardDeleteForRollback(taskId));

      const space = await this.options.spaces.openTaskThreadSpace({
        taskId,
        title: input.title,
        delegatedBy: input.delegatedBy,
        assigneeAgentId: null,
      });
      undo.push(() => this.options.spaces.hardDeleteSpaceForRollback(space.id));

      if (input.conversationId) {
        const conversationId = input.conversationId;
        await this.conversations.link(conversationId, 'task', taskId);
        undo.push(() => this.conversations.unlink(conversationId, 'task', taskId));
        await this.options.eventLog.append({
          type: CONVERSATION_EVENT_TYPES.taskMaterialized,
          actor: input.delegatedBy,
          conversationId,
          taskId,
          teamId: task.teamId,
          projectId: task.projectId,
          payload: { taskId, title: task.title },
        });
      }

      createTaskDirectory(dir, {
        taskId,
        title: input.title,
        spec: input.spec,
        delegatedBy: input.delegatedBy,
      });
      undo.push(async () => removeTaskDirectory(dir));

      await this.options.eventLog.append({
        type: TASK_EVENT_TYPES.created,
        actor: input.delegatedBy,
        taskId,
        teamId: task.teamId,
        projectId: task.projectId,
        ...(input.conversationId ? { conversationId: input.conversationId } : {}),
        payload: {
          title: task.title,
          status: task.status,
          dir: task.dir,
          requiresHumanAcceptance: task.requiresHumanAcceptance,
          specPreview: clip(input.spec.trim(), 500),
        },
      });
      this.options.onLog?.(`任务 ${taskId} 已建立，等待指派`);
      return task;
    } catch (error) {
      const cleanupErrors = await runCompensations(undo, this.options.onError);
      await this.options.eventLog
        .append({
          type: TASK_EVENT_TYPES.createFailed,
          actor: input.delegatedBy,
          payload: {
            taskId,
            title: input.title,
            reason: error instanceof Error ? error.message : String(error),
            rolledBack: cleanupErrors.length === 0,
            cleanupErrors,
          },
        })
        .catch((logError) => this.options.onError?.(logError));
      if (cleanupErrors.length > 0) {
        throw materializationCompensationError({
          taskId,
          action: '创建',
          primary: error,
          cleanupErrors,
        });
      }
      throw error;
    }
  }

  /** 把一个未指派任务交给唯一执行者；成员同步或投递失败会补偿回未指派。 */
  assign(request: AssignTaskRequest): Promise<TaskRecord> {
    return this.withTaskLock(request.taskId, () =>
      this.idempotent(
        'assign_task',
        {
          callerId: request.actor,
          subjectId: request.taskId,
          key: request.idempotencyKey ?? null,
        },
        async () => {
          const task = await this.tasks.require(request.taskId);
          // create 与 assign 可以相隔很久：创建时还在跑的项目，到真正指派时
          // 可能已被人暂停。开工闸门必须在这个最后可决定点重新校验，并且
          // 放在状态迁移、成员同步与通知之前，失败时一个副作用都不留。
          const assignProject =
            task.projectId === null ? null : await this.requireProjectOpenForWork(task.projectId);
          // DAG 闸门（09 号票）。**这一处不能省。** `create` + `assign` 是与
          // `delegate` 并列的第二条派活路径；只在 delegate 上装闸的话，strict 项目
          // 只要分两步走就能把依赖没就绪的活派出去，而且零事件零警告——
          // 人打开 strict 得到的是"我以为拦住了"。
          if (assignProject !== null) {
            await this.options.dag.assertDelegationAllowed({
              project: assignProject,
              nodeId: task.planNodeId,
              actor: request.actor,
              title: task.title,
            });
          }
          const assignee = await this.options.agents.get(request.assignee);
          this.assertExecutableAssignee(assignee);
          // 厂商池冻结闸（11 号票评审 P1 补齐）：与 doDelegate 同一道闸、同一个
          // 位置纪律——放在零副作用区（快照/状态迁移/成员同步/投递之前），
          // 冻结时这一单必然送不到执行者手上，那就一个副作用都不留地拒。
          this.options.quota.assertDispatchAllowed(assignee.vendor);
          const note = request.note ?? `指派给 ${assignee.name}`;
          const rollbackSnapshot = await this.tasks.snapshotForCompensation(task.id);
          const assigned = await this.applyTransition(task, 'assign_task', {
            actor: request.actor,
            note,
            patch: { assigneeAgentId: assignee.id },
          });

          let memberAdded = false;
          try {
            memberAdded = await this.options.spaces.attachTaskAssignee({
              taskId: task.id,
              agentId: assignee.id,
              reason: note,
            });
            const dispatchText = renderDispatchMessage(assigned, { note });
            await this.options.eventLog.append({
              type: TASK_EVENT_TYPES.delegated,
              actor: request.actor,
              taskId: assigned.id,
              agentId: assignee.id,
              teamId: assigned.teamId,
              projectId: assigned.projectId,
              payload: {
                assigneeAgentId: assignee.id,
                assigneeName: assignee.name,
                dir: assigned.dir,
                note,
                message: dispatchText,
              },
            });
            await this.sendTaskAgent(assignee.id, assigned.id, {
              text: dispatchText,
              actor: request.actor,
            });
            this.options.onLog?.(`任务 ${assigned.id} 已指派给 ${assignee.name}`);
            return assigned;
          } catch (error) {
            if (
              error instanceof CoagentError &&
              error.details?.retainedAssigneeAgentId === assignee.id
            ) {
              // attach 自身已确认新成员仍在（或 DB 中断导致无法证明它不在）。
              // 此时把任务单边退回 unassigned 只会制造第二个不一致；保留 assigned
              // 权威并把双重原因原样上报。
              throw error;
            }
            if (memberAdded) {
              try {
                await this.options.spaces.detachTaskAssigneeForRollback({
                  taskId: task.id,
                  agentId: assignee.id,
                  reason: '指派失败，恢复为未指派',
                });
              } catch (rollbackError) {
                throw sagaCompensationError({
                  taskId: task.id,
                  action: '指派',
                  primary: error,
                  compensation: rollbackError,
                  retainedAuthority: `assigned / ${assignee.id}`,
                });
              }
            }
            await this.rollbackAssign(assigned, rollbackSnapshot, error);
            throw error;
          }
        },
      ),
    );
  }

  private async rollbackAssign(
    current: TaskRecord,
    snapshot: TaskCompensationSnapshot,
    cause: unknown,
  ): Promise<void> {
    const reason = errorMessage(cause);
    const reverted = await this.tasks.restoreCompensationSnapshot(snapshot, current);
    if (reverted === null) {
      throw new CoagentError('internal', `任务 ${current.id} 指派失败后无法恢复指派前的完整记录`, {
        details: {
          taskId: current.id,
          expected: 'assigned',
          restoredStatus: snapshot.record.status,
        },
        cause,
      });
    }
    await this.options.eventLog.append({
      type: TASK_EVENT_TYPES.assignRolledBack,
      actor: ACTOR_KERNEL,
      taskId: reverted.id,
      teamId: reverted.teamId,
      projectId: reverted.projectId,
      payload: {
        failedAssigneeAgentId: current.assigneeAgentId,
        restoredStatus: reverted.status,
        reason,
      },
    });
  }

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
  delegate(input: DelegateTaskInput): Promise<TaskRecord> {
    if (!input.idempotencyKey) return this.doDelegate(input);

    // 幂等作用域的"主体"：会话 + **这次派单的内容指纹**。
    //
    // 派单时任务还不存在，所以主体只能取别的东西。光取会话 id 不够：Manager 在
    // 同一条会话里拆两个子任务、又复用了同一个键（模型极爱用 "1" / "retry"），
    // 第二个任务就会被静默回放成第一个——工具报成功、Worker 没活干、没人报错。
    // 加上内容指纹之后，"同一次调用的重试"仍然命中，"换了活的复用键"则不会。
    //
    // 注意冻结闸（doDelegate 里的 assertDispatchAllowed）在幂等包装**内侧**：
    // 重放命中缓存结果时根本不会走到闸门。这是刻意且正确的——冻结拒的是
    // "新建一次派单"，而重放只是把他**已经派出去**的那一单的结果再给他一遍；
    // 对一次零副作用的重放抛 quota_frozen，会让调用方以为单没派出去。
    const scope: IdempotencyScope = {
      callerId: input.delegatedBy,
      subjectId: `${input.conversationId ?? '-'}:${fingerprint(
        input.title,
        input.assignee,
        input.spec,
        // 目标仓库也在内容指纹里：同键重试仍命中，"同键但换了仓库"不会把上一个
        // 没有这些 worktree 的任务静默回放给调用方。
        ...(input.repos ?? []).map((repo) => `${repo.name}@${repo.base ?? ''}`),
      )}`,
      key: input.idempotencyKey,
    };
    // 必须串行化：idempotent 是"先查再做再记"，两个并发的同键调用会双双查不到
    // 既有记录，于是各建一个任务、各通知一次 Worker，然后其中一个把另一个的结果
    // 回放给调用方——多出来的那个任务连派单方都不知道它存在。
    return this.withChain(`delegate:${scope.callerId}:${scope.subjectId}:${scope.key}`, () =>
      this.idempotent('delegate_task', scope, () => this.doDelegate(input)),
    );
  }

  /**
   * 派单前校验归属项目（SPEC §4、§7），并把引用**收敛成规范 id**。
   *
   * 三件事：引用得解析得开（id 或名称都收，SPEC §13：名称仅作便利别名）、
   * 项目得存在、它的状态得允许接新活。第三条是人按下的暂停键真正生效的地方——
   * 不校验的话，`coagent project pause` 只是改了个字段，Manager 照样往里派单。
   *
   * 返回记录而不是 void，是为了让调用方落库时用解析后的 id：存一个名字进
   * `tasks.project_id` 的话，项目改名当天所有投影都会静默失灵。
   */
  private async requireProjectOpenForWork(ref: string): Promise<ProjectRecord> {
    const project = await this.projects.resolve(ref);
    if (!isProjectOpenForWork(project.status)) {
      throw new CoagentError(
        'conflict',
        `项目「${project.name}」当前是 ${project.status}，不接新任务。` +
          `先 \`coagent project resume ${project.id}\` 让它跑起来，或把任务派到别的项目下。`,
        { details: { projectId: project.id, status: project.status } },
      );
    }
    return project;
  }

  private async doDelegate(input: DelegateTaskInput): Promise<TaskRecord> {
    // 前置校验放在建任何东西之前：派单目标不存在是最常见的失败，
    // 让它在"什么都还没建"的时候失败，回滚就完全不必发生。
    const assignee = await this.options.agents.get(input.assignee);
    this.assertExecutableAssignee(assignee);
    // 厂商池冻结闸（11 号票票面第 4 条）：与"目标不存在"同属前置校验——冻结时
    // 这一单必然派不出去，那就让它在任务记录/目录/空间/消息一个都没建的时候炸，
    // 零物化、无回滚、无 delegate_failed 噪音事件。
    // Manager 经 MCP 的 delegate_task 与人的直派殊途同归到本函数，一道闸管两层。
    this.options.quota.assertDispatchAllowed(assignee.vendor);
    const constrainedOrRequestedTeamId = await this.resolveEffectiveDelegationTeam({
      conversationId: input.conversationId,
      requestedTeamId: input.teamId,
    });
    // 校验的是**生效的**那个项目引用（显式参数优先，其次是执行者自己的归属），
    // 而不是只校验显式参数：落库的是哪个就该校验哪个。
    const projectRef = input.projectId ?? assignee.projectId ?? null;
    const effectiveProject = projectRef === null ? null : await this.requireProjectOpenForWork(projectRef);
    const effectiveProjectId = effectiveProject?.id ?? null;
    // DAG 闸门（09 号票；SPEC §8.5）。与厂商池闸同属**前置校验**：strict 项目下
    // 依赖没就绪时这一单本来就不该存在，那就让它在任务记录/目录/空间/消息一个都
    // 没建的时候炸——零物化、无回滚。非 strict 时它只留一条顾问式警告后放行。
    //
    // 挂了项目才查。散单（projectId 为空）连 DAG 都没有，SPEC §8.5 也明说
    // "派单工具不查 DAG"——闸门只在人显式把项目调成 strict 时才升级成拦截。
    if (effectiveProject !== null) {
      await this.options.dag.assertDelegationAllowed({
        project: effectiveProject,
        nodeId: input.planNodeId ?? null,
        actor: input.delegatedBy,
        title: input.title,
      });
    } else if (input.planNodeId != null) {
      throw new CoagentError(
        'invalid_request',
        `派单带了 nodeId "${input.planNodeId}"，但这一单不属于任何项目——节点是项目 plan.md 里的东西。` +
          '要么带上 projectId，要么去掉 nodeId；静默忽略它的话，你会以为这单已经挂进项目图了。',
        { details: { planNodeId: input.planNodeId } },
      );
    }
    // 团队与项目在这里刻意**不同款**：Conversation 硬约束或本次显式给出的
    // 团队引用会被校验；只有最后回退到执行者自身归属时不重新校验团队资产。
    //
    // 理由是团队是**文件资产**，一个目录随时可能被人删掉或改名，而那不该让这个
    // Worker 从此再也接不到活——它照样能干、照样能提交，只是任务归到了一个
    // 目录已经不在的团队名下（事件仍带 team_id，历史依旧可追）。
    // 动态层那边对同一件事也是降级处理（见 prompts/collect.ts），两处口径一致。
    // 显式参数才是"人/Manager 刚刚敲进来、可能敲错"的那个，它必须当场炸。
    const effectiveTeamId = constrainedOrRequestedTeamId ?? assignee.teamId ?? null;

    // 目标仓库的重复名在"什么都还没建"时拦下：重复名多半是把同一行贴了两次，
    // 幂等复用会让第二个静默变成第一个，而派单方以为派出了两个现场。
    const repoRefs = input.repos ?? [];
    const seenRepoNames = new Set<string>();
    for (const repoRef of repoRefs) {
      if (seenRepoNames.has(repoRef.name)) {
        throw new CoagentError(
          'invalid_request',
          `派单输入里仓库 "${repoRef.name}" 出现了两次。一个任务在同一个仓库只有一个 worktree；` +
            '去掉重复的一行再派。',
          { details: { repo: repoRef.name } },
        );
      }
      seenRepoNames.add(repoRef.name);
    }

    const taskId = newId('task');
    const dir = path.join(this.options.tasksRoot, taskId);
    const undo: Array<() => Promise<void>> = [];
    let task: TaskRecord | null = null;

    try {
      // 1) DB 记录
      task = await this.tasks.create({
        id: taskId,
        title: input.title,
        status: 'assigned',
        dir,
        delegatedBy: input.delegatedBy,
        assigneeAgentId: assignee.id,
        teamId: effectiveTeamId,
        projectId: effectiveProjectId,
        planNodeId: input.planNodeId ?? null,
        requiresHumanAcceptance:
          input.requiresHumanAcceptance ?? defaultRequiresHumanAcceptance(input.delegatedBy),
      });
      undo.push(() => this.tasks.hardDeleteForRollback(taskId));

      // 1.5) 任务线程的协作空间（24 号票第 4 条）。成员 = 派单方 + 承接方，
      // 由内核**写进成员表**，不是查询时按 delegated_by / assignee_agent_id 现算——
      // 现算就意味着成员模型又多了一套，而"查询路径只有一条"这条性质一旦破了，
      // 可达性判定立刻退回三段特判。
      // 放在建目录之前：它是纯数据库动作，失败时要撤的东西最少。
      const space = await this.options.spaces.openTaskThreadSpace({
        taskId,
        title: input.title,
        delegatedBy: input.delegatedBy,
        assigneeAgentId: assignee.id,
      });
      undo.push(() => this.options.spaces.hardDeleteSpaceForRollback(space.id));

      if (input.conversationId) {
        const conversationId = input.conversationId;
        await this.conversations.link(conversationId, 'task', taskId);
        undo.push(() => this.conversations.unlink(conversationId, 'task', taskId));
        // "物化"就发生在这一刻，所以事件必须由这里发出，而不是由某个调用方补一条。
        // 早先它挂在 startWork 的直派分支上，结果 Manager 派单时人机频道的时间流里
        // 完全看不到任务是什么时候冒出来的——而那正是人最关心的一刻（SPEC §4）。
        await this.options.eventLog.append({
          type: CONVERSATION_EVENT_TYPES.taskMaterialized,
          actor: input.delegatedBy,
          conversationId,
          taskId,
          // 关联字段挂全（SPEC §7：消息只存一份，各视图按字段过滤投影）：
          // 少挂 projectId 的话，项目活动流里就看不到"这活是什么时候从对话里
          // 冒出来的"，而那正是项目最开头的一条
          teamId: task.teamId,
          projectId: task.projectId,
          payload: { taskId, title: task.title },
        });
      }

      // 2) 任务目录骨架
      createTaskDirectory(dir, {
        taskId,
        title: input.title,
        spec: input.spec,
        delegatedBy: input.delegatedBy,
      });
      undo.push(async () => removeTaskDirectory(dir));

      // 2.5) 编码任务的 worktree（07 号票；设计 §十三.2：任务目录之后、派单消息之前）。
      //
      // 每个目标仓库各建一个（幂等复用见 WorktreeService：同 (taskId, repoName)
      // 不新建第二条分支）。补偿是补偿式不是事务：撤销失败绝不吞——
      // runCompensations 会把失败记进 delegate_failed 事件的 cleanupErrors；
      // 崩在补偿跑完之前留下的孤儿 worktree 归启动对账（10 号票）兜。
      const createdWorktrees: Array<{
        repoName: string;
        repoPath: string;
        worktreePath: string;
        branch: string;
        base: string;
        baseCommit: string;
        reused: boolean;
      }> = [];
      for (const repoRef of repoRefs) {
        // 注册表是文件资产，每次现读；查不到当场炸（错误里带已注册名单），不静默跳过
        const registered = this.options.repos.show(repoRef.name);
        const created = await this.options.worktrees.create({
          taskId,
          repoName: registered.name,
          repoPath: registered.path,
          ...(repoRef.base !== undefined ? { base: repoRef.base } : {}),
        });
        const repoName = registered.name;
        undo.push(async () => {
          await this.options.worktrees.cleanup({ taskId, repoName, policy: 'delete' });
        });
        createdWorktrees.push({
          repoName,
          repoPath: registered.path,
          worktreePath: created.record.worktreePath,
          branch: created.record.branch,
          base: created.base,
          baseCommit: created.baseCommit,
          reused: created.reused,
        });
      }
      if (createdWorktrees.length > 0) {
        // 双联的目录侧：台账是真相源，worktree.md 是内核唯一写者的只读投影（设计 §七）
        writeWorktreeProjection(dir, createdWorktrees);
        await this.options.eventLog.append({
          type: TASK_EVENT_TYPES.worktreeCreated,
          actor: input.delegatedBy,
          taskId,
          teamId: task.teamId,
          projectId: task.projectId,
          ...(input.conversationId ? { conversationId: input.conversationId } : {}),
          payload: { worktrees: createdWorktrees },
        });
      }

      // 3) 开任务线程并发派单消息
      const dispatchText = renderDispatchMessage(task, {
        note: input.note ?? null,
        worktrees: createdWorktrees,
      });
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
          ...(createdWorktrees.length > 0 ? { worktrees: createdWorktrees } : {}),
        },
      });

      // 4) 投递/唤醒 Worker —— 这一步才是"通知"，前三步只是"创建"
      await this.sendTaskAgent(assignee.id, taskId, {
        text: dispatchText,
        actor: input.delegatedBy,
      });

      this.options.onLog?.(`任务 ${taskId} 已派给 ${assignee.name}`);
      return task;
    } catch (error) {
      const cleanupErrors = await runCompensations(undo, this.options.onError);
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
            rolledBack: cleanupErrors.length === 0,
            cleanupErrors,
          },
        })
        .catch((logError) => this.options.onError?.(logError));
      if (cleanupErrors.length > 0) {
        throw materializationCompensationError({
          taskId,
          action: '派单',
          primary: error,
          cleanupErrors,
        });
      }
      throw error;
    }
  }

  /**
   * `coagent do` 的内核入口：先建 Conversation，**开始执行时才物化 Task**（SPEC §4、§13、§14）。
   *
   * ## 两条路，一个入口
   *
   * - **有 Manager**（且没显式 `--direct`）：建完会话就把诉求交给 Manager 澄清，
   *   本方法返回时 `task` 是 **null** —— 任务要等 Manager 判断"可以开工了"、
   *   调 `delegate_task` 时才存在。这就是 SPEC §4 的"随便聊两句不自动生成 Task"。
   * - **没有 Manager，或人显式绕过**：内核直接路由并派单（03 号票那条路），
   *   它同时是 SPEC §12 说的"人拥有绕过 Manager 的直接确定性控制面"。
   *
   * 两条路都在这一个方法里，是因为 GUI 的"新建工作"、CLI 的 `do`、将来的
   * MCP `create_project` 必须共用同一条物化链条；各写一套的话，"什么时候才算
   * 开始执行"这个判断会在三处慢慢分叉。
   */
  async startWork(input: {
    request: string;
    /** CLI 发起时的绝对 cwd；daemon 不能用自己的 cwd 代替它做仓库路由。 */
    cwd?: string;
    title?: string | null;
    assignee?: string | null;
    teamId?: string | null;
    projectId?: string | null;
    /**
     * 对应 plan.md 的节点（09 号票）。**strict 项目下的直派必须给**，
     * 否则闸门会在会话已经建好之后才拒——留下一条永远派不出去的空人机频道。
     */
    planNodeId?: string | null;
    requiresHumanAcceptance?: boolean;
    actor?: string;
    /** 绕过 Manager 直接派单（SPEC §12：人的直接控制面） */
    direct?: boolean;
    /** Manager 工作台专用前置条件：缺失时失败，不允许静默退化为直派。 */
    requireManager?: boolean;
  }): Promise<StartWorkResult> {
    const actor = input.actor ?? ACTOR_HUMAN;
    const title = (input.title?.trim() || deriveTitle(input.request)).slice(0, 200);
    const manager = input.direct === true ? null : await this.findManager();

    const managerUnavailable =
      manager === null ||
      (manager.state !== undefined && !wakesOnMessage(manager.state as AgentState));
    if (input.requireManager === true && managerUnavailable) {
      throw new CoagentError(
        'precondition_failed',
        manager === null
          ? '当前 Workspace 没有 Manager；请运行 `coagent manager init` 后重试。'
          : `Manager「${manager.name}」当前状态为 ${manager.state}，不能接收消息；请先恢复它再重试。`,
        {
          details: {
            requireManager: true,
            ...(manager === null
              ? { reason: 'manager_missing' }
              : { reason: 'manager_unavailable', managerId: manager.id, state: manager.state }),
          },
        },
      );
    }

    // 显式上下文永远优先；只有人没有点名团队/执行者时，才让 repos.yaml 提供团队
    // 上下文。匹配在建会话之前完成，冲突不会留下空 Conversation。
    const explicitTeam =
      input.teamId === null || input.teamId === undefined
        ? null
        : await this.options.teams.requireTeamName(input.teamId);
    const repositoryResolution =
      input.cwd !== undefined && explicitTeam === null && !input.assignee
        ? await this.options.teams.resolveRepositoryRoute(input.cwd)
        : null;
    const inferredTeam = repositoryResolution?.match?.teamName ?? null;
    const effectiveTeam = explicitTeam ?? inferredTeam;
    const repositoryReason = this.repositoryRoutingReason({
      cwd: input.cwd ?? null,
      resolution: repositoryResolution,
      explicitTeam,
      explicitAssignee: Boolean(input.assignee),
    });

    if (manager !== null && !input.assignee) {
      // 人的显式指定一律**当场校验、原样带到派单那一刻**（下面的 hint），
      // 而不是静默丢掉——静默丢掉时人会以为自己指定成功了（SPEC §13：不静默猜测）。
      // `--team` 从 05 号票起可用：delegate_task 有了 teamId，Manager 还能照这个
      // 模板实例化 Worker。`--project` 从 08 号票起可用。
      // 项目得先存在且能接活，否则人会以为自己归好类了，而 Manager 派单时才失败
      const project =
        input.projectId === null || input.projectId === undefined
          ? null
          : await this.requireProjectOpenForWork(input.projectId);

      return this.startWorkViaManager(manager, {
        request: input.request,
        title,
        actor,
        ...(effectiveTeam !== null
          ? {
              team: effectiveTeam,
              teamSource: explicitTeam !== null ? ('explicit' as const) : ('repository' as const),
            }
          : {}),
        ...(project !== null ? { project } : {}),
        // strict 项目：把现有节点清单一并交给 Manager（09 号票）。查 DAG 的入口
        // 只有 REST，Agent 侧没有对应工具，不给它就只能猜。
        ...(project !== null && project.strict
          ? { strictPlanNodes: (await this.options.dag.planNodesOf(project)).map((n) => n.id) }
          : {}),
        ...(repositoryReason !== null ? { routingReason: repositoryReason } : {}),
        ...(input.requiresHumanAcceptance !== undefined
          ? { requiresHumanAcceptance: input.requiresHumanAcceptance }
          : {}),
      });
    }

    // 直派：路由先行，派不出去就别建会话，免得每次手滑都留一条空对话
    let routed: { agent: TaskAgentRef; reason: string };
    try {
      routed = await this.routeWorker(input.assignee ?? null, effectiveTeam);
    } catch (error) {
      if (repositoryReason === null) throw error;
      throw repositoryRoutingError(error, repositoryReason);
    }
    // 与 manager 分支同款纪律：项目引用在建会话之前解析并校验开放状态。
    // 否则 missing/paused 的项目会在 delegate 里才炸，而 Conversation、
    // 空间与首条消息已经落库——一条永远派不出去的空人机频道。
    const project =
      input.projectId === null || input.projectId === undefined
        ? null
        : await this.requireProjectOpenForWork(input.projectId);
    const conversation = await this.doCreateConversation({ title, createdBy: actor });
    await this.postConversationMessage({
      conversationId: conversation.id,
      text: input.request,
      actor,
      deliver: false,
    });

    const task = await this.delegate({
      title,
      spec: input.request,
      assignee: routed.agent.id,
      delegatedBy: actor,
      conversationId: conversation.id,
      teamId: effectiveTeam,
      projectId: project !== null ? project.id : null,
      planNodeId: input.planNodeId ?? null,
      ...(input.requiresHumanAcceptance !== undefined
        ? { requiresHumanAcceptance: input.requiresHumanAcceptance }
        : {}),
    });

    // 物化事件由 delegate 发出（那才是任务真正诞生的地方），这里不必再补一条

    return {
      conversation,
      task,
      routing: {
        mode: 'direct',
        agentId: routed.agent.id,
        agentName: routed.agent.name,
        reason: [
          repositoryReason,
          this.directRoutingReason(routed.reason, {
            bypassed: input.direct === true,
            explicitAssignee: Boolean(input.assignee),
            managerExists: manager !== null,
          }),
        ]
          .filter((part): part is string => part !== null)
          .join('；'),
      },
    };
  }

  /**
   * 把仓库匹配的每一种分支都翻译成用户可见理由；不存在静默的“没匹配上”。
   *
   * 四档（设计 07 §九）：命中唯一团队 / 已注册但无团队管辖（中间态，给两条出路后
   * 按默认路径走）/ 不在任何注册仓库内（明示）/ 多团队管辖（在 resolveRepositoryRoute
   * 里直接报错，走不到这里）。registeredRepo 由 TeamAssetService 在装配了 Workspace
   * 注册表时填；undefined = 无法区分中间两档，如实用通用"未命中"措辞。
   */
  private repositoryRoutingReason(input: {
    cwd: string | null;
    resolution: TeamRepositoryResolution | null;
    explicitTeam: string | null;
    explicitAssignee: boolean;
  }): string | null {
    if (input.cwd === null) return null;
    if (input.explicitAssignee || input.explicitTeam !== null) {
      const explicit = [
        input.explicitAssignee ? '--agent' : null,
        input.explicitTeam !== null ? `--team ${input.explicitTeam}` : null,
      ].filter((part): part is string => part !== null);
      return `你显式提供了 ${explicit.join(' 与 ')}，优先于当前目录的 repos.yaml 团队推断`;
    }

    const resolution = input.resolution;
    if (resolution === null) {
      // 只可能由未来的非 CLI 调用方触发；仍然明确说没做匹配，不假装已经查过。
      return `调用方提供了 cwd「${input.cwd}」，但本次没有执行仓库注册表匹配`;
    }
    const unreadable =
      resolution.unreadableTeams.length === 0
        ? ''
        : `；另有团队配置读坏（其仓库登记仍参与最深/并列判定）：${resolution.unreadableTeams
            .map((team) => team.name)
            .join('、')}`;
    if (resolution.match === null) {
      const registeredRepo = (resolution as RepositoryRouteResolution).registeredRepo;
      if (registeredRepo != null) {
        // 第三档（中间态）：仓库已注册但无人管辖——给两条出路，然后按默认路径走
        return (
          `当前目录「${resolution.directory}」在已注册的仓库「${registeredRepo.name}」` +
          `（${registeredRepo.path}）内，但没有团队声明管辖它；不做团队猜测，按默认路径继续。` +
          '要路由给某个团队：用 `--team <团队>` 显式指定，' +
          `或在 teams/<团队>/repos.yaml 里加一条「${registeredRepo.name}」的管辖声明${unreadable}`
        );
      }
      if (registeredRepo === null) {
        // 第四档：不在任何注册仓库内——必须明说，否则用户无从判断是
        // "平台没认出我的仓库"还是"根本没有这个功能"（设计 07 §九）
        return (
          `当前目录「${resolution.directory}」不在任何已注册的仓库内` +
          `（Workspace 注册表与所有团队的 repos.yaml 都未覆盖它）；` +
          `不做团队猜测，按默认路径继续${unreadable}`
        );
      }
      return `当前目录「${resolution.directory}」未命中任何团队的 repos.yaml；` +
        `不做团队猜测，按常规规则继续${unreadable}`;
    }
    return (
      `当前目录「${resolution.directory}」位于团队「${resolution.match.teamName}」` +
      `在 repos.yaml 登记的仓库「${resolution.match.repositoryName}」` +
      `（${resolution.match.repositoryPath}）内，因此锁定该团队${unreadable}`
    );
  }

  /** 直派模式的路由说明。SPEC §13：必须说清楚为什么走了这条路，不静默猜测。 */
  private directRoutingReason(
    workerReason: string,
    context: { bypassed: boolean; explicitAssignee: boolean; managerExists: boolean },
  ): string {
    if (context.bypassed) {
      return `你用 --direct 绕过了 Manager（人始终拥有直接控制面）：${workerReason}`;
    }
    if (context.explicitAssignee) {
      return `你指定了执行者，因此不经 Manager 澄清：${workerReason}`;
    }
    if (!context.managerExists) {
      return `当前 Workspace 还没有 Manager（可用 \`coagent manager init\` 创建），本次由内核直接派单：${workerReason}`;
    }
    return workerReason;
  }

  /** Workspace 单例 Manager（SPEC §5）；没有就是 null。 */
  private async findManager(): Promise<TaskAgentRef | null> {
    const managers = await this.options.agents.list({ role: 'manager' });
    return managers[0] ?? null;
  }

  /**
   * 交给 Manager 澄清（SPEC §14 的第二步："建 Conversation，Manager 被唤醒澄清需求"）。
   *
   * 与 delegate 同款的原子性要求：会话建好了却没人收到，人机频道就是一条
   * 永远等不到回复的空线程。投递失败时保留会话（它是一等对象，且人可能想接着改口），
   * 但**必须留下 dispatch_failed 事件并把错误抛给调用方**——静默地留一条死线程
   * 是这条链上最难查的失败。
   */
  private async startWorkViaManager(
    manager: TaskAgentRef,
    input: {
      request: string;
      title: string;
      actor: string;
      /** 人指定的团队：转成硬要求，由 Manager 照这个模板起人并在 delegate_task 时带上 */
      team?: string;
      /** 团队来自显式旗标还是仓库注册表；提示词与用户可见理由不能把两者混称。 */
      teamSource?: 'explicit' | 'repository';
      /** repos.yaml 命中/未命中/显式覆盖的完整可审计说明。 */
      routingReason?: string;
      /** 人指定的归属项目：同样转成硬要求，由 Manager 在 delegate_task 时带上 */
      project?: { id: string; name: string };
      /**
       * 项目是 strict 时，plan.md 里现有的节点 id（09 号票）。
       *
       * undefined = 不是 strict 项目。给了就会写进给 Manager 的硬要求里——
       * 内核不告诉它节点名的话，它没有任何途径查得到（DAG 只有 REST 面）。
       */
      strictPlanNodes?: string[];
      /** 人指定的验收方式：转成给 Manager 的硬要求，由它在 delegate_task 时带上 */
      requiresHumanAcceptance?: boolean;
    },
  ): Promise<StartWorkResult> {
    if (input.team !== undefined && input.teamSource === undefined) {
      throw new CoagentError('internal', '会话团队约束缺少来源，无法建立可审计绑定', {
        details: { teamId: input.team },
      });
    }
    const conversation = await this.doCreateConversation({
      title: input.title,
      createdBy: input.actor,
      participants: [input.actor, actorForAgent(manager.id)],
    });
    if (input.team !== undefined) {
      try {
        await this.options.eventLog.append({
          type: CONVERSATION_EVENT_TYPES.teamConstrained,
          actor: input.actor,
          conversationId: conversation.id,
          teamId: input.team,
          payload: {
            teamId: input.team,
            source: input.teamSource,
          },
        });
      } catch (error) {
        // runCompensations 逆序执行：先删空间，再删 Conversation；任一步失败仍继续
        // 下一步，避免一个清理错误遮住另一个残留现场。
        const cleanupErrors = await runCompensations(
          [
            () => this.conversations.hardDeleteForRollback(conversation.id),
            () =>
              this.options.spaces.hardDeleteSpaceForSubjectRollback(
                'conversation',
                conversation.id,
              ),
          ],
          this.options.onError,
        );
        if (cleanupErrors.length > 0) {
          const scene = await this.inspectConversationScene(conversation.id);
          throw conversationConstraintCompensationError({
            conversationId: conversation.id,
            teamId: input.team,
            primary: error,
            cleanupErrors,
            ...scene,
          });
        }
        throw error;
      }
    }
    await this.postConversationMessage({
      conversationId: conversation.id,
      text: input.request,
      actor: input.actor,
      deliver: false,
    });

    // 可派的人是 Manager 做判断的必要上下文：它不该靠猜，也不该为此多调一轮工具。
    //
    // **Leader 必须一起查出来**（06 号票）：只查 role: worker 的话，一个三层
    // Workspace 里 Manager 收到的名单只有 Worker，而它的协议层同时写着
    // "有 Leader 的团队把活派给 Leader"——名单里根本没有那个 Leader，
    // 它无从遵守这条规矩。措辞与取舍见 renderClarifyMessage 的 candidateBlock。
    //
    // 过滤判据走 `wakesOnMessage` 而不是就地写 `!== 'disabled' && !== 'error'`：
    // 那个函数存在的全部理由就是消灭这类散落的手写副本（agents/types.ts），
    // 每多一处就多一个"将来新增第五个状态时会漏改"的地方，而漏改的症状是
    // 名单上出现一个消息唤不醒的执行者，Manager 派过去当场失败。
    const usable = <T extends { state?: string | undefined }>(list: T[]): T[] =>
      list.filter((a) => a.state !== undefined && wakesOnMessage(a.state as AgentState));
    const [workers, leaders] = await Promise.all([
      this.options.agents.list({ role: 'worker' }),
      this.options.agents.list({ role: 'leader' }),
    ]);
    await this.deliverToConversationAgent(conversation, manager.id, {
      text: renderClarifyMessage(conversation, input.request, {
        workers: usable(workers).map((w) => ({ name: w.name, state: w.state, teamId: w.teamId })),
        leaders: usable(leaders).map((l) => ({ name: l.name, state: l.state, teamId: l.teamId })),
        // 人的显式要求要原样带到派单那一刻，否则 `--project` / `--review human`
        // 在 manager 模式下就是"接受了但没生效"的参数
        ...(() => {
          const hints = [
            input.team
              ? `${input.teamSource === 'repository' ? '仓库注册表把这件事路由到' : '人指定了这件事交给'}团队` +
                `「${input.team}」：delegate_task 时请带 teamId: "${input.team}"；` +
                `队里没有可用的人手时，用 spawn_worker 带 team: "${input.team}" 与 member: <成员名> 按模板起一个。`
              : null,
            input.project
              ? `人指定了这件事归属项目「${input.project.name}」：delegate_task 时请带 projectId: "${input.project.id}"。`
              : null,
            // strict 项目必须把"还要带 nodeId、现有节点有哪些"一并说清（09 号票）。
            // 不说的话，Manager 必然先撞一次闸门，而它**没有任何工具能查 DAG**
            // ——只能去猜节点名。那正是票面第 1 条点名的形态："平台的文案教模型
            // 走一条闸门不放行的路"，而这一处会是本票自己新造的。
            input.strictPlanNodes !== undefined
              ? `这是 **strict 项目**：delegate_task 除了 projectId 还必须带 nodeId，` +
                `指明这一单对应 plan.md 里的哪个节点，且它的依赖必须都已完成。` +
                (input.strictPlanNodes.length > 0
                  ? `现有节点：${input.strictPlanNodes.join('、')}。`
                  : '这份计划里现在一个节点都没有——先请人把节点写进 plan.md。')
              : null,
            input.requiresHumanAcceptance === undefined
              ? null
              : input.requiresHumanAcceptance
                ? '人指定了这件事**需人工验收**：delegate_task 时请带 requiresHumanAcceptance: true。'
                : '人指定了这件事**自动验收**：delegate_task 时请带 requiresHumanAcceptance: false。',
          ].filter((line): line is string => line !== null);
          return hints.length > 0 ? { hint: hints.join('\n') } : {};
        })(),
      }),
      actor: input.actor,
    });

    this.options.onLog?.(`已把「${input.title}」交给 Manager ${manager.name} 澄清`);
    return {
      conversation,
      task: null,
      routing: {
        mode: 'manager',
        agentId: manager.id,
        agentName: manager.name,
        reason: [
          input.routingReason ?? null,
          `交给 Manager「${manager.name}」澄清需求；任务在它判断可以开工时才会被物化`,
        ]
          .filter((part): part is string => part !== null)
          .join('；'),
      },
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
    const snapshot = await this.tasks.snapshotForCompensation(task.id);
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

    try {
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
    } catch (eventError) {
      try {
        const restored = await this.tasks.restoreCompensationSnapshot(snapshot, updated);
        if (restored === null) {
          throw new Error('任务行已被再次修改，条件恢复未命中');
        }
      } catch (rollbackError) {
        throw new CoagentError(
          'internal',
          `任务 ${task.id} 的 ${trigger} 状态事件写入失败，且旧记录补偿也失败：` +
            `${errorMessage(eventError)}；补偿：${errorMessage(rollbackError)}`,
          {
            details: {
              taskId: task.id,
              trigger,
              eventError: errorMessage(eventError),
              compensationError: errorMessage(rollbackError),
            },
            cause: rollbackError,
          },
        );
      }
      throw eventError;
    }

    // 任务暂停/收尾 → 冻结线程；从暂停恢复 → 解冻。空间状态是任务状态的派生投影，
    // 所以所有入口都在这一处同步，CLI/REST 不各写一遍。
    const desiredSpaceStatus =
      to === 'paused' || isTaskSettled(to)
        ? 'frozen'
        : task.status === 'paused' && to === 'assigned'
          ? 'active'
          : null;
    if (desiredSpaceStatus !== null) {
      try {
        await this.options.spaces.syncSubjectStatus({
          subjectType: 'task',
          subjectId: task.id,
          desired: desiredSpaceStatus,
          actor: ACTOR_KERNEL,
          note:
            to === 'paused'
              ? '任务暂停，线程冻结'
              : desiredSpaceStatus === 'active'
                ? '任务恢复，线程重新开放'
                : `任务已${to === 'completed' ? '验收关单' : '撤销'}，线程收尾`,
        });
      } catch (spaceError) {
        // 空间自身的反向补偿也失败时，空间仍是新状态。此时任务也必须
        // 保留新状态，否则会把原本一致的两个权威各退一半。仍向调用方报错，
        // 因为空间状态事件没有持久化，不能把这当成完整成功。
        if (
          spaceError instanceof CoagentError &&
          spaceError.details?.spaceCompensationFailed === true
        ) {
          throw spaceError;
        }

        let restored: TaskRecord | null;
        try {
          restored = await this.tasks.restoreCompensationSnapshot(snapshot, updated);
          if (restored === null) throw new Error('任务行已被再次修改，条件恢复未命中');
        } catch (taskCompensationError) {
          throw new CoagentError(
            'internal',
            `任务 ${task.id} 的 ${trigger} 线程空间同步失败，且任务快照补偿也失败：` +
              `${errorMessage(spaceError)}；补偿：${errorMessage(taskCompensationError)}`,
            {
              details: {
                taskId: task.id,
                trigger,
                spaceError: errorMessage(spaceError),
                compensationError: errorMessage(taskCompensationError),
              },
              cause: taskCompensationError,
            },
          );
        }

        try {
          await this.options.eventLog.append({
            type: TASK_EVENT_TYPES.statusSpaceSyncRolledBack,
            actor: ACTOR_KERNEL,
            taskId: restored.id,
            teamId: restored.teamId,
            projectId: restored.projectId,
            ...(restored.assigneeAgentId ? { agentId: restored.assigneeAgentId } : {}),
            payload: {
              attemptedTrigger: trigger,
              attemptedStatus: updated.status,
              restoredStatus: restored.status,
              reason: errorMessage(spaceError),
            },
          });
        } catch (auditError) {
          this.options.onError?.(auditError);
          throw new CoagentError(
            'internal',
            `任务 ${task.id} 的 ${trigger} 线程空间同步失败，任务已恢复，` +
              `但补偿审计事件写入也失败：${errorMessage(spaceError)}；` +
              `审计：${errorMessage(auditError)}`,
            {
              details: {
                taskId: task.id,
                trigger,
                spaceError: errorMessage(spaceError),
                auditError: errorMessage(auditError),
                restoredStatus: restored.status,
              },
              cause: auditError,
            },
          );
        }
        throw spaceError;
      }
    }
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

  /** Manager 只编排、不执行；把任务派给它会生成一个没有 ack/submit 能力的死单。 */
  private assertExecutableAssignee(agent: TaskAgentRef): void {
    if (agent.role !== 'manager') return;
    throw new CoagentError(
      'invalid_request',
      `Manager「${agent.name}」不能承接任务：Manager 的工具面没有 ack_task / submit_task。` +
        '请改派给 Leader 或 Worker。',
      { details: { agentId: agent.id, role: agent.role } },
    );
  }

  /** Agent 只能处置自己派出的任务；没有 agentId 的人类入口保留最高协调权。 */
  private assertDelegator(
    task: TaskRecord,
    agentId: string | null | undefined,
    action: string,
  ): void {
    if (!agentId) return;
    if (agentIdOfActor(task.delegatedBy) === agentId) return;
    throw new CoagentError(
      'conflict',
      `任务 ${task.id} 的派单方不是你，不能${action}。它由 ${task.delegatedBy} 派出。`,
      {
        details: {
          taskId: task.id,
          delegatedBy: task.delegatedBy,
          callerAgentId: agentId,
        },
      },
    );
  }

  /** Worker 接单（SPEC §8.3：assigned → in_progress）。 */
  ack(request: TransitionRequest): Promise<TaskRecord> {
    return this.withTaskLock(request.taskId, () =>
      this.idempotent('ack_task', TaskService.scopeOf(request), async () => {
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
      this.idempotent('submit_task', TaskService.scopeOf(request), async () => {
        const task = await this.tasks.require(request.taskId);
        this.assertAssignee(task, request.agentId, '提交结果');
        assertTransition(task.status, 'submit_task');

        // 内核读文件、内核判成败（SPEC §8.1：状态入库、内容落盘）
        const parsed = readResultDocument(task.dir);

        // 07 号票：有 worktree 台账 = 编码任务，提交时多两道如实检查（设计 §七）——
        // 1.「代码落点」段对照台账校验：验收方验的是分支，不是模型自述；
        // 2. 工作区干净度：脏**不阻断**提交，但清理档自动降级 keep 并写事件。
        const ledgerRows = await this.worktreeLedger.listByTask(task.id);
        if (ledgerRows.length > 0) {
          this.assertCodeLocationsMatchLedger(parsed.codeLocations, ledgerRows);
        }
        const worktreeCleanliness = await this.checkWorktreesOnSubmit(task, ledgerRows, request.actor);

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
            ...(worktreeCleanliness.length > 0 ? { worktreeCleanliness } : {}),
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
            reviewer: null,
          };
        }

        const outcome = await this.routeForReview(updated, parsed);
        return {
          task: outcome.task,
          resultStatus: parsed.status,
          summary: parsed.summary,
          success: isSuccessResultStatus(parsed.status),
          awaitingHumanAcceptance: outcome.task.requiresHumanAcceptance,
          reviewer: outcome.reviewer,
        };
      }),
    );
  }

  /**
   * 改派/重派消息里的编码现场段：从台账现读（真相源），只带还活着的现场。
   * base 标签（'origin/main' 之类）只在创建那一刻知道、台账只存 baseCommit，
   * 所以这里 base 照实给 commit id——不给它编一个标签。
   */
  private async worktreeDispatchInfo(taskId: string): Promise<DispatchWorktreeInfo[]> {
    const rows = await this.worktreeLedger.listByTask(taskId);
    return rows
      .filter((row) => row.state === 'active')
      .map((row) => ({
        repoName: row.repoName,
        repoPath: row.repoPath,
        worktreePath: row.worktreePath,
        branch: row.branch,
        base: row.baseCommit,
        baseCommit: row.baseCommit,
      }));
  }

  /**
   * 「代码落点」段对照 worktree 台账校验（07 号票；设计 §七）。
   *
   * 纪律与状态行同款：格式上容忍写法变体（解析层），语义上一个字都不让——
   * 仓库名、分支、base 必须与台账逐字一致，head 必须是完整 commit id。
   * 错误信息里直接给出该写的准确内容，Worker 一次就能改对。
   */
  private assertCodeLocationsMatchLedger(
    locations: CodeLocation[] | null,
    rows: readonly TaskWorktreeRecord[],
  ): void {
    const expected = rows.map(
      (row) =>
        `- 仓库：${row.repoName}；分支：${row.branch}；base：${row.baseCommit}；` +
        `head：<提交时 ${row.branch} 的头 commit（git -C <worktree> rev-parse HEAD）>`,
    );
    const hint =
      '这个任务有编码现场，result.md 必须含「代码落点」段，每个仓库一行，坐标照台账填：\n' +
      expected.join('\n');
    if (locations === null || locations.length === 0) {
      throw new CoagentError(
        'invalid_request',
        `result.md 缺少「代码落点」段（或段里没有任何有效条目）。${hint}`,
        { details: { expected } },
      );
    }
    for (const row of rows) {
      const loc = locations.find((candidate) => candidate.repoName === row.repoName);
      if (loc === undefined) {
        throw new CoagentError(
          'invalid_request',
          `「代码落点」段缺仓库 ${row.repoName} 的一行。${hint}`,
          { details: { repo: row.repoName, expected } },
        );
      }
      if (loc.branch !== row.branch) {
        throw new CoagentError(
          'invalid_request',
          `「代码落点」段里仓库 ${row.repoName} 的分支写的是 "${loc.branch ?? '（空）'}"，` +
            `台账里是 ${row.branch}。照抄台账，不要凭记忆写。\n${hint}`,
          { details: { repo: row.repoName, written: loc.branch, expected: row.branch } },
        );
      }
      if (loc.base !== row.baseCommit) {
        throw new CoagentError(
          'invalid_request',
          `「代码落点」段里仓库 ${row.repoName} 的 base 写的是 "${loc.base ?? '（空）'}"，` +
            `台账里是 ${row.baseCommit}。照抄台账，不要凭记忆写。\n${hint}`,
          { details: { repo: row.repoName, written: loc.base, expected: row.baseCommit } },
        );
      }
      if (!/^[0-9a-f]{40}$/i.test(loc.head ?? '')) {
        throw new CoagentError(
          'invalid_request',
          `「代码落点」段里仓库 ${row.repoName} 的 head 不是完整 commit id（40 位十六进制）：` +
            `"${loc.head ?? '（空）'}"。填提交那一刻分支的头——git -C ${row.worktreePath} rev-parse HEAD 的输出。`,
          { details: { repo: row.repoName, written: loc.head } },
        );
      }
    }
    const unknown = locations.filter(
      (candidate) => !rows.some((row) => row.repoName === candidate.repoName),
    );
    if (unknown.length > 0) {
      throw new CoagentError(
        'invalid_request',
        `「代码落点」段里有台账不认识的仓库：${unknown.map((u) => u.repoName).join('、')}。` +
          `这个任务的编码现场只有：${rows.map((row) => row.repoName).join('、')}。`,
        { details: { unknown: unknown.map((u) => u.repoName), expected: rows.map((r) => r.repoName) } },
      );
    }
  }

  /**
   * submit 时的干净度检查（设计 §七"提交干净度"、裁决点 6）。
   *
   * 只读 `git status --porcelain`。脏（含"检查本身失败、判断不了"）**不阻断**提交，
   * 但该 worktree 的清理档自动降级 keep：未提交改动不是交付物，删掉现场等于
   * 静默丢代码。降级与原因写台账 + 写事件，验收方看得见。
   */
  private async checkWorktreesOnSubmit(
    task: TaskRecord,
    rows: readonly TaskWorktreeRecord[],
    actor: string,
  ): Promise<Array<{ repoName: string; clean: boolean; detail: string }>> {
    const summary: Array<{ repoName: string; clean: boolean; detail: string }> = [];
    for (const row of rows) {
      // 已不在手上的现场（清理过/清理中）不再评——那归 cleanup 自己的准入门
      if (row.state !== 'active') continue;
      let cleanliness: { clean: boolean; detail: string };
      try {
        // 走 WorktreeService 的 git command/env 注入（P2-7）：与 cleanup 准入
        // 共用同一份 git 配置，不直调 git.ts 的默认 git。
        cleanliness = await this.options.worktrees.checkCleanliness(row.worktreePath);
      } catch (error) {
        // "判断不了干净"按脏处理：准入条件的全部理由就是"删之前必须确定干净"
        cleanliness = { clean: false, detail: `干净度检查本身失败：${errorMessage(error)}` };
      }
      summary.push({ repoName: row.repoName, clean: cleanliness.clean, detail: cleanliness.detail });
      if (cleanliness.clean || row.cleanupPolicy === 'keep') continue;
      const reason = `submit_task 时工作区不干净，清理档自动降级为 keep：${cleanliness.detail}`;
      await this.worktreeLedger.update(task.id, row.repoName, {
        cleanupPolicy: 'keep',
        cleanupNote: reason,
      });
      await this.options.eventLog.append({
        type: TASK_EVENT_TYPES.worktreeDowngraded,
        actor,
        taskId: task.id,
        teamId: task.teamId,
        projectId: task.projectId,
        payload: {
          repoName: row.repoName,
          worktreePath: row.worktreePath,
          detail: cleanliness.detail,
          previousPolicy: row.cleanupPolicy,
          downgradedTo: 'keep',
          reason,
        },
      });
    }
    return summary;
  }

  /**
   * 任务落定（验收关单 / 撤单）时按台账档位逐现场清理（07 号票；票面
   * "任务结束按策略清理"；设计 §十三.7：清理幂等，"目录已不存在"不算失败）。
   *
   * - **档位照台账当前值**（不给 policy 覆盖）：submit 已把脏现场降级 keep 的
   *   就尊重那档，这里不重评干净度——submit 评过了；
   * - 回炉（revision → assigned）**不走这里**：幂等复用语义，现场留给下一棒；
   * - 已收场的现场（kept/removed/archived）跳过；active 与 cleanup_failed
   *   （上次没清掉的）借落定再清一次；
   * - **清理失败不阻断关单/撤单**——任务本身已成功/已取消；台账已被 cleanup
   *   自己记成 cleanup_failed，这里再把事件面补上（task.worktree.cleanup_failed），
   *   两处都看得见；
   * - 非编码任务（台账无行）零开销跳过——一次空查询，没有 git 子进程。
   */
  private async cleanupWorktreesOnSettle(
    task: TaskRecord,
    options: { actor: string; trigger: 'accept' | 'cancel' },
  ): Promise<void> {
    let rows: TaskWorktreeRecord[];
    try {
      rows = await this.worktreeLedger.listByTask(task.id);
    } catch (error) {
      // 台账都读不出来时绝不能把关单/撤单搞挂——记守护日志，现场留给人查
      this.options.onError?.(error);
      return;
    }
    const pending = rows.filter((row) => row.state === 'active' || row.state === 'cleanup_failed');
    for (const row of pending) {
      try {
        const result = await this.options.worktrees.cleanup({
          taskId: task.id,
          repoName: row.repoName,
          // archive 档要打包留在任务目录（deliverables/worktree-archive/<repoName>/）
          taskDir: task.dir,
        });
        await this.options.eventLog
          .append({
            type: TASK_EVENT_TYPES.worktreeCleaned,
            actor: options.actor,
            taskId: task.id,
            teamId: task.teamId,
            projectId: task.projectId,
            payload: {
              trigger: options.trigger,
              repoName: row.repoName,
              worktreePath: row.worktreePath,
              branch: row.branch,
              policy: result.policy,
              removed: result.removed,
              archivePath: result.archivePath,
              downgraded: result.downgraded,
              downgradeReason: result.downgradeReason,
              headCommit: result.record.headCommit,
            },
          })
          .catch((logError) => this.options.onError?.(logError));
      } catch (error) {
        // 清理失败不阻断关单/撤单（见方法头注）。台账已被 cleanup 记成
        // cleanup_failed；事件面也补上，两处可见。
        this.options.onError?.(error);
        await this.options.eventLog
          .append({
            type: TASK_EVENT_TYPES.worktreeCleanupFailed,
            actor: options.actor,
            taskId: task.id,
            teamId: task.teamId,
            projectId: task.projectId,
            payload: {
              trigger: options.trigger,
              repoName: row.repoName,
              worktreePath: row.worktreePath,
              policy: row.cleanupPolicy,
              error: errorMessage(error),
            },
          })
          .catch((logError) => this.options.onError?.(logError));
      }
    }
  }

  /**
   * 改派移交前的 worktree 健康复核（设计 §八；P2-5 的最小如实版本）。
   *
   * 复核"目录在、源仓库登记在、任务分支在"，**不健康不阻断改派**——结构性
   * 隔离（不同 cwd、独立 index/HEAD）仍在，复核只是如实告知；但必须写事件
   * （task.worktree.handoff_unhealthy）让人看得见。"有没有别的进程正在占用"
   * 在 Windows 上没有可靠只读判据，做不到的那部分登记为票文件已知限制。
   * 非编码任务（台账无行）零开销跳过。
   */
  private async warnUnhealthyWorktreesOnHandoff(task: TaskRecord, actor: string): Promise<void> {
    let rows: TaskWorktreeRecord[];
    try {
      rows = await this.worktreeLedger.listByTask(task.id);
    } catch (error) {
      this.options.onError?.(error);
      return;
    }
    for (const row of rows) {
      if (row.state !== 'active') continue;
      let health: { healthy: boolean; problems: string[] };
      try {
        health = await this.options.worktrees.checkHealth({ taskId: task.id, repoName: row.repoName });
      } catch (error) {
        // 复核本身失败按"不健康"如实报——判不了就不能假装健康
        health = { healthy: false, problems: [`健康复核本身失败：${errorMessage(error)}`] };
      }
      if (health.healthy) continue;
      await this.options.eventLog
        .append({
          type: TASK_EVENT_TYPES.worktreeHandoffUnhealthy,
          actor,
          taskId: task.id,
          teamId: task.teamId,
          projectId: task.projectId,
          payload: {
            repoName: row.repoName,
            worktreePath: row.worktreePath,
            branch: row.branch,
            problems: health.problems,
          },
        })
        .catch((logError) => this.options.onError?.(logError));
    }
  }

  /**
   * 提交之后，谁来验收（SPEC §5 验收链）。三种去向，必居其一：
   *
   * 1. **派单方是 Agent** → 内核把验收请求投给它（这就是"验收链自动"）。
   *    投递失败要进收件箱：任务停在 submitted 而没人在验收，与"正在被验收"
   *    在任何视图里长得一模一样。
   * 2. **没有派单方 Agent，且标了需人工验收** → 进收件箱等人放行（03 号票那条路）。
   * 3. **没有派单方 Agent，也不需要人工验收** → 内核按结构化结果自动关单。
   *    这不是内核在做语义判断：成功与否的判定规则（仅 SUCCESS / SUCCESS_WITH_NOTES）
   *    本来就由内核执法。真正的替代方案是让任务永久停在 submitted，那更糟。
   *    结果不算成功时仍然转人处理，绝不自动放行。
   */
  private async routeForReview(
    task: TaskRecord,
    parsed: { status: ResultStatus; summary: string },
  ): Promise<{ task: TaskRecord; reviewer: TaskReviewer | null }> {
    const reviewerId = agentIdOfActor(task.delegatedBy);

    if (reviewerId !== null) {
      const reviewer = await this.dispatchReviewRequest(task, reviewerId, parsed);
      if (reviewer !== null) return { task, reviewer };
      // 投不出去就退回人：这是"验收链断了"的唯一出口
      await this.notify(task, NOTIFICATION_TASK_EVENT_TYPES.reviewUndeliverable, {
        severity: 'warn',
        title: `没人在验收：${task.title}`,
        detail:
          `任务已提交，但验收请求投不到派单方（${task.delegatedBy}）。` +
          `在它恢复之前，这个任务不会有人验收。`,
        hint: `你可以自己验收：coagent inbox approve task:${task.id}；或打回：coagent inbox reject task:${task.id} --reason "…"`,
      });
      return { task, reviewer: null };
    }

    if (task.requiresHumanAcceptance) {
      await this.notify(task, NOTIFICATION_TASK_EVENT_TYPES.reviewRequired, {
        severity: 'info',
        title: `待验收：${task.title}`,
        detail: parsed.summary,
        hint: `放行：coagent inbox approve ${task.id}；打回：coagent inbox reject ${task.id} --reason "…"`,
      });
      return { task, reviewer: null };
    }

    if (isSuccessResultStatus(parsed.status)) {
      // 刻意不传 humanRelease：这条分支的前提就是 requiresHumanAcceptance 为 false，
      // 关单闸门本来就不会触发。写一个 humanRelease: true 会让人以为"内核冒充了人放行"，
      // 而事实是这个任务压根没要求人放行。
      const completed = await this.doAccept(task, {
        actor: ACTOR_KERNEL,
        note: '无派单方 Agent 且任务标了自动验收，内核按结构化结果关单',
      });
      return { task: completed, reviewer: null };
    }

    await this.notify(task, NOTIFICATION_TASK_EVENT_TYPES.reviewRequired, {
      severity: 'warn',
      title: `结果不算成功，等你处置：${task.title}`,
      detail: `${parsed.status}：${parsed.summary}`,
      hint: `打回重做：coagent inbox reject task:${task.id} --reason "…"；确实要放行：coagent inbox approve task:${task.id} --force`,
    });
    return { task, reviewer: null };
  }

  /** 把验收请求投给派单方；投不出去返回 null（调用方负责退回人）。 */
  private async dispatchReviewRequest(
    task: TaskRecord,
    reviewerId: string,
    parsed: { status: ResultStatus; summary: string },
  ): Promise<TaskReviewer | null> {
    try {
      const reviewer = await this.options.agents.get(reviewerId);
      await this.sendTaskAgent(reviewerId, task.id, {
        text: renderReviewRequestMessage(task, parsed, {
          requiresHumanAcceptance: task.requiresHumanAcceptance,
        }),
        actor: ACTOR_KERNEL,
      });
      await this.options.eventLog.append({
        type: TASK_EVENT_TYPES.reviewRequested,
        actor: ACTOR_KERNEL,
        taskId: task.id,
        agentId: reviewerId,
        teamId: task.teamId,
        projectId: task.projectId,
        payload: {
          reviewerAgentId: reviewerId,
          reviewerName: reviewer.name,
          resultStatus: parsed.status,
          requiresHumanAcceptance: task.requiresHumanAcceptance,
        },
      });
      return { agentId: reviewerId, name: reviewer.name };
    } catch (error) {
      this.options.onError?.(error);
      await this.options.eventLog
        .append({
          type: TASK_EVENT_TYPES.reviewRequested,
          actor: ACTOR_KERNEL,
          taskId: task.id,
          agentId: reviewerId,
          teamId: task.teamId,
          projectId: task.projectId,
          payload: {
            reviewerAgentId: reviewerId,
            delivered: false,
            reason: error instanceof Error ? error.message : String(error),
          },
        })
        .catch((logError) => this.options.onError?.(logError));
      return null;
    }
  }

  /**
   * 验收通过（SPEC §8.3：submitted → completed）。
   *
   * ## 两段式：派单方背书 + 人放行
   *
   * 任务标了「需人工验收」时，派单方 Agent 调 accept_result **不会关单**——
   * 它只是背书，任务留在 submitted 并进人的收件箱等放行（SPEC §5：
   * "Manager 通过后仍须你放行"）。只有 `humanRelease` 那一档才真的迁移状态。
   *
   * ## force 只给人
   *
   * `force` 是人的越权门（SPEC §5：人是最高协调者），**MCP 工具面不暴露它**。
   * 理由：Worker 自评 REVISION_NEEDED / INTERRUPTED 的结果若能被 Manager 一句
   * "我觉得行"放过去，"仅前两者算成功"就名存实亡，而且这类放行没有任何人看得见。
   * Manager 认为自评过严时正确的动作是 request_revision（让 Worker 改对 result.md）
   * 或把情况说给人听，而不是替人做决定。
   */
  accept(
    request: TransitionRequest & { force?: boolean; humanRelease?: boolean },
  ): Promise<TaskRecord> {
    return this.withTaskLock(request.taskId, () =>
      this.idempotent('accept_result', TaskService.scopeOf(request), async () => {
        const task = await this.tasks.require(request.taskId);
        this.assertDelegator(task, request.agentId, '验收');
        return this.doAccept(task, {
          actor: request.actor,
          note: request.note ?? null,
          agentId: request.agentId ?? null,
          force: request.force === true,
          // 只在调用方**明确表态**时透传：写成 `=== true` 会把"没说"变成"不是人放行"，
          // 于是 actor 推定那一档永远走不到，人点了通过任务却不关单。
          ...(request.humanRelease !== undefined ? { humanRelease: request.humanRelease } : {}),
        });
      }),
    );
  }

  /**
   * 验收的唯一实现。**不加锁、不做幂等**——调用方（accept / submit 的自动关单）
   * 已经持有该任务的串行链，这里再取一次会死锁。
   */
  private async doAccept(
    task: TaskRecord,
    options: {
      actor: string;
      note: string | null;
      agentId?: string | null;
      force?: boolean;
      /**
       * 这次是"人放行"，才允许关掉标了需人工验收的任务。
       *
       * 不给时**按 actor 推定**：人调的就是放行，Agent 调的只是背书。
       * 做成推定而不是必填，是因为将来还会有 GUI 放行、`coagent task accept` 等
       * 人发起的路径——每处都得记得传一个 flag 的设计，迟早有一处忘记传，
       * 而忘记的后果是"人点了通过、任务却没关"，且没有任何报错。
       * 内核自己（ACTOR_KERNEL）不算人，必须显式传，见 {@link isHumanActor}。
       */
      humanRelease?: boolean;
    },
  ): Promise<TaskRecord> {
    assertTransition(task.status, 'accept_result');
    const humanRelease = options.humanRelease ?? isHumanActor(options.actor);

    if (
      options.force !== true &&
      (task.resultStatus === null || !isSuccessResultStatus(task.resultStatus))
    ) {
      throw new CoagentError(
        'conflict',
        `任务结果是 ${task.resultStatus ?? '（未知）'}，不算成功（仅 SUCCESS / SUCCESS_WITH_NOTES 算），` +
          '不能直接验收通过。要打回重做请用 request_revision（reject）；' +
          '确实要放行只能由人显式 --force。',
        { details: { taskId: task.id, resultStatus: task.resultStatus } },
      );
    }

    // 派单方背书 ≠ 关单：标了需人工验收的任务，关单权只在人手上（SPEC §5）
    if (task.requiresHumanAcceptance && !humanRelease) {
      await this.options.eventLog.append({
        type: TASK_EVENT_TYPES.reviewAccepted,
        actor: options.actor,
        taskId: task.id,
        teamId: task.teamId,
        projectId: task.projectId,
        ...(options.agentId ? { agentId: options.agentId } : {}),
        payload: {
          note: options.note,
          resultStatus: task.resultStatus,
          closed: false,
          awaitingHumanRelease: true,
        },
      });
      await this.notify(task, NOTIFICATION_TASK_EVENT_TYPES.reviewRequired, {
        severity: 'info',
        title: `待你放行：${task.title}`,
        detail:
          `派单方（${task.delegatedBy}）已验收通过` +
          `${options.note ? `：${options.note}` : ''}。本任务标了「需人工验收」，等你放行才关单。`,
        hint: `放行：coagent inbox approve task:${task.id}；打回：coagent inbox reject task:${task.id} --reason "…"`,
      });
      return task;
    }

    await this.options.eventLog.append({
      type: TASK_EVENT_TYPES.reviewAccepted,
      actor: options.actor,
      taskId: task.id,
      teamId: task.teamId,
      projectId: task.projectId,
      ...(options.agentId ? { agentId: options.agentId } : {}),
      payload: { note: options.note, resultStatus: task.resultStatus, closed: true },
    });

    const updated = await this.applyTransition(task, 'accept_result', {
      actor: options.actor,
      note: options.note,
      ...(options.agentId ? { agentId: options.agentId } : {}),
    });
    // 票面"任务结束按策略清理"：验收关单是一个落定挂点（另一个是撤单）。
    // 清理失败不阻断关单——任务本身已成功，失败写事件如实记录。
    await this.cleanupWorktreesOnSettle(updated, { actor: options.actor, trigger: 'accept' });
    await this.resolveTaskNotifications(updated, 'approved', options.actor, options.note);
    await this.afterCompleted(updated);
    return updated;
  }

  /**
   * 关单之后：让人在人机频道收到最终报告（SPEC §14 的最后一步）。
   *
   * 两件事，缺一不可：
   * 1. 往会话线程写一条 `task_completed` 事件 —— 即使派单方一句话都不说，
   *    人机频道也要能看出"这件事结束了"；
   * 2. 请派单方 Agent 去人机频道汇报 —— 那才是人真正想读的东西。
   *
   * 全程**失败不影响关单**：任务已经完成了，为了一条汇报消息把它回滚回去毫无道理。
   */
  private async afterCompleted(task: TaskRecord): Promise<void> {
    const conversationIds = await this.conversations
      .linkedConversations('task', task.id)
      .catch(() => [] as string[]);
    if (conversationIds.length === 0) return;

    let result: { status: string; summary: string } | null = null;
    try {
      result = readResultDocument(task.dir);
    } catch {
      result = null;
    }

    const reviewerId = agentIdOfActor(task.delegatedBy);
    for (const conversationId of conversationIds) {
      try {
        const conversation = await this.conversations.require(conversationId);
        await this.options.eventLog.append({
          type: CONVERSATION_EVENT_TYPES.taskCompleted,
          actor: ACTOR_KERNEL,
          conversationId,
          taskId: task.id,
          // 同上：关联字段挂全，项目活动流才看得到"这件事结束了"
          teamId: task.teamId,
          projectId: task.projectId,
          payload: {
            taskId: task.id,
            title: task.title,
            resultStatus: task.resultStatus,
            summary: task.resultSummary,
            dir: task.dir,
          },
        });
        if (reviewerId === null) continue;
        // 冻结的会话空间不再投递（24 号票第 10 条；本票收掉这里遗留的接口债——
        // 此前是直投，不过会话空间的冻结校验，人手工冻结人机频道后仍会收到完工
        // 报告）。与 postConversationMessage 同一条纪律：冻结校验挡在投递之前。
        // 抛出后仍落进本方法的 catch（onError），符合"全程失败不影响关单"。
        const conversationSpace = await this.options.spaces.requireForSubject(
          'conversation',
          conversation.id,
        );
        await this.options.spaces.assertDeliverable(conversationSpace);
        await this.deliverToConversationAgent(conversation, reviewerId, {
          text: renderReportToHumanMessage(task, conversation, { result }),
          actor: ACTOR_KERNEL,
        });
      } catch (error) {
        this.options.onError?.(error);
      }
    }
  }

  /**
   * 撤单（SPEC §10 `cancel_task`）。
   *
   * 状态迁移与"通知执行者停手"是两件独立的事：撤单本身必须落地（否则 Worker
   * 继续干、人却以为已经取消了），而通知失败只是让 Worker 晚一点知道——
   * 它下次调任何工具都会撞上"这个任务已撤销"。所以通知失败不回滚，如实记进事件。
   */
  cancel(request: TransitionRequest & { reason: string }): Promise<TaskRecord> {
    return this.withTaskLock(request.taskId, () =>
      this.idempotent('cancel_task', TaskService.scopeOf(request), async () => {
        const task = await this.tasks.require(request.taskId);
        this.assertDelegator(task, request.agentId, '撤单');
        const cancelled = await this.applyTransition(task, 'cancel_task', {
          actor: request.actor,
          note: request.reason,
          ...(request.agentId ? { agentId: request.agentId } : {}),
        });
        await this.resolveTaskNotifications(cancelled, 'cancelled', request.actor, request.reason);

        let notified = false;
        if (cancelled.assigneeAgentId !== null) {
          try {
            await this.sendTaskAgent(cancelled.assigneeAgentId, cancelled.id, {
              text: renderCancelMessage(cancelled, request.reason),
              actor: request.actor,
            });
            notified = true;
          } catch (error) {
            this.options.onError?.(error);
          }
        }

        await this.options.eventLog.append({
          type: TASK_EVENT_TYPES.cancelled,
          actor: request.actor,
          taskId: cancelled.id,
          teamId: cancelled.teamId,
          projectId: cancelled.projectId,
          ...(cancelled.assigneeAgentId ? { agentId: cancelled.assigneeAgentId } : {}),
          payload: {
            reason: request.reason,
            assigneeAgentId: cancelled.assigneeAgentId,
            // 执行者到底知不知道自己被撤单了，必须如实记下来
            notified,
          },
        });
        // 票面"任务结束按策略清理"：撤单也是一个落定挂点。清理失败不阻断
        // 撤单——任务本身已取消，失败写事件如实记录。
        await this.cleanupWorktreesOnSettle(cancelled, { actor: request.actor, trigger: 'cancel' });
        return cancelled;
      }),
    );
  }

  /**
   * 普通暂停：先冻结任务现场，再把协作式停手通知送给 Worker，但不硬杀
   * Agent 级进程。通知投不出去时会恢复任务与线程快照并报错，不返回一个
   * 实际上没有协作停下来的“成功”。`notifyAssignee: false` 仅供 emergency：
   * 那条路由 Supervisor 的硬中断提供停手确定性，不发协作通知。
   *
   * 同一个 Agent 可能同时名下有多个任务，而 Supervisor 当前只知道“这个 Agent
   * 正在一回合”，不知道回合属于哪个 task。这里硬杀会误伤别的任务；需要立即
   * 物理停止时走 emergency-stop，由 Supervisor 的唯一中断判据执法。
   */
  pause(request: TransitionRequest & { notifyAssignee?: boolean }): Promise<TaskRecord> {
    return this.withTaskLock(request.taskId, () =>
      this.idempotent('pause_task', TaskService.scopeOf(request), async () => {
        const task = await this.tasks.require(request.taskId);
        const rollbackSnapshot = await this.tasks.snapshotForCompensation(task.id);
        const paused = await this.applyTransition(task, 'pause_task', {
          actor: request.actor,
          note: request.note ?? null,
          ...(request.agentId ? { agentId: request.agentId } : {}),
        });
        let notified = false;
        if (request.notifyAssignee !== false && paused.assigneeAgentId !== null) {
          try {
            await this.sendTaskAgent(paused.assigneeAgentId, paused.id, {
              text: renderPauseMessage(paused, request.note ?? null),
              actor: request.actor,
            });
            notified = true;
          } catch (error) {
            await this.rollbackPauseAfterNotificationFailure(paused, rollbackSnapshot, error);
            throw error;
          }
        }
        await this.options.eventLog.append({
          type: TASK_EVENT_TYPES.paused,
          actor: request.actor,
          taskId: paused.id,
          teamId: paused.teamId,
          projectId: paused.projectId,
          ...(paused.assigneeAgentId ? { agentId: paused.assigneeAgentId } : {}),
          payload: {
            note: request.note ?? null,
            assigneeAgentId: paused.assigneeAgentId,
            notified,
          },
        });
        return paused;
      }),
    );
  }

  private async rollbackPauseAfterNotificationFailure(
    paused: TaskRecord,
    snapshot: TaskCompensationSnapshot,
    cause: unknown,
  ): Promise<void> {
    try {
      await this.options.spaces.syncSubjectStatus({
        subjectType: 'task',
        subjectId: paused.id,
        desired: 'active',
        actor: ACTOR_KERNEL,
        note: '协作式暂停通知失败，线程恢复开放',
      });
    } catch (spaceRollbackError) {
      // 解冻行已落库、事件补偿却失败时，空间已是 active。尝试也把
      // 任务恢复为旧快照，优先保住两个权威的当前一致性。
      if (
        spaceRollbackError instanceof CoagentError &&
        spaceRollbackError.details?.spaceCompensationFailed === true &&
        spaceRollbackError.details?.retainedSpaceStatus === 'active'
      ) {
        const restored = await this.tasks.restoreCompensationSnapshot(snapshot, paused);
        if (restored !== null) {
          throw new CoagentError(
            'internal',
            `任务 ${paused.id} 的暂停通知失败，状态已恢复，` +
              `但线程解冻审计失败：${errorMessage(cause)}；${errorMessage(spaceRollbackError)}`,
            {
              details: {
                taskId: paused.id,
                notificationError: errorMessage(cause),
                spaceRollbackError: errorMessage(spaceRollbackError),
                restoredStatus: restored.status,
              },
              cause: spaceRollbackError,
            },
          );
        }
      }
      throw new CoagentError(
        'internal',
        `任务 ${paused.id} 的暂停通知失败，且无法将线程恢复为 active：` +
          `${errorMessage(cause)}；补偿：${errorMessage(spaceRollbackError)}`,
        {
          details: {
            taskId: paused.id,
            notificationError: errorMessage(cause),
            spaceRollbackError: errorMessage(spaceRollbackError),
            retainedAuthority: 'paused / frozen',
          },
          cause: spaceRollbackError,
        },
      );
    }

    let restored: TaskRecord;
    try {
      const result = await this.tasks.restoreCompensationSnapshot(snapshot, paused);
      if (result === null) throw new Error('任务行已被再次修改，条件恢复未命中');
      restored = result;
    } catch (taskRollbackError) {
      // 空间已先解冻；任务却因并发写入不能回滚时，尽量重新冻结，
      // 把空间重新对齐到仍然是 paused 的任务权威。
      let realignError: unknown = null;
      try {
        await this.options.spaces.syncSubjectStatus({
          subjectType: 'task',
          subjectId: paused.id,
          desired: 'frozen',
          actor: ACTOR_KERNEL,
          note: '暂停补偿遇到并发修改，线程重新对齐任务状态',
        });
      } catch (error) {
        realignError = error;
      }
      throw new CoagentError(
        'internal',
        `任务 ${paused.id} 的暂停通知失败，且任务快照补偿失败：` +
          `${errorMessage(cause)}；补偿：${errorMessage(taskRollbackError)}` +
          (realignError === null ? '' : `；线程重新对齐也失败：${errorMessage(realignError)}`),
        {
          details: {
            taskId: paused.id,
            notificationError: errorMessage(cause),
            taskRollbackError: errorMessage(taskRollbackError),
            ...(realignError === null ? {} : { realignError: errorMessage(realignError) }),
          },
          cause: taskRollbackError,
        },
      );
    }

    await this.options.eventLog.append({
      type: TASK_EVENT_TYPES.pauseRolledBack,
      actor: ACTOR_KERNEL,
      taskId: restored.id,
      teamId: restored.teamId,
      projectId: restored.projectId,
      ...(restored.assigneeAgentId ? { agentId: restored.assigneeAgentId } : {}),
      payload: {
        attemptedStatus: paused.status,
        restoredStatus: restored.status,
        reason: errorMessage(cause),
      },
    });
  }

  /**
   * 恢复：paused → assigned，重新投递完整任务现场，Worker 必须重新 ack。
   *
   * “创建/迁移成功但没人收到”不能留在 assigned；投递失败时经同一状态机补偿回
   * paused，并留下两条状态事件，让时间流如实显示恢复尝试与回滚。
   */
  resume(request: TransitionRequest): Promise<TaskRecord> {
    return this.withTaskLock(request.taskId, () =>
      this.idempotent('resume_task', TaskService.scopeOf(request), async () => {
        const task = await this.tasks.require(request.taskId);
        const assigned = await this.applyTransition(task, 'resume_task', {
          actor: request.actor,
          note: request.note ?? null,
          ...(request.agentId ? { agentId: request.agentId } : {}),
        });
        if (assigned.assigneeAgentId === null) {
          await this.applyTransition(assigned, 'pause_task', {
            actor: ACTOR_KERNEL,
            note: '恢复失败：任务没有执行者，已回滚为暂停',
          });
          throw new CoagentError('precondition_failed', `任务 ${assigned.id} 没有执行者，无法恢复`, {
            details: { taskId: assigned.id },
          });
        }
        try {
          await this.sendTaskAgent(assigned.assigneeAgentId, assigned.id, {
            text: renderResumeMessage(assigned, request.note ?? null),
            actor: request.actor,
          });
          return assigned;
        } catch (error) {
          await this.applyTransition(assigned, 'pause_task', {
            actor: ACTOR_KERNEL,
            note: '恢复投递失败，已回滚为暂停',
          });
          throw error;
        }
      }),
    );
  }

  /**
   * 改派：任务目录与验收归属不变，只替换唯一执行者。
   *
   * active/blocked 任务都回到 assigned 让新人重新 ack；paused 仍保持 paused，
   * 不借“换人”偷偷恢复。任务线程成员与投递任一步失败都会补偿回原执行者/原状态。
   */
  reassign(
    request: TransitionRequest & { assignee: string },
  ): Promise<TaskRecord> {
    return this.withTaskLock(request.taskId, () =>
      this.idempotent('reassign_task', TaskService.scopeOf(request), async () => {
        const task = await this.tasks.require(request.taskId);
        const nextAssignee = await this.options.agents.get(request.assignee);
        this.assertExecutableAssignee(nextAssignee);
        // 厂商池冻结闸（11 号票评审 P1 补齐）：改派 = 把同一个任务派给一个**新**
        // 执行者，与 doDelegate 同一道闸。放在零副作用区（状态迁移/空间成员替换/
        // 通知之前）：新执行者的池冻结时这单必然送不到，那就原样留下旧执行者，
        // 一个副作用都不留地拒。
        this.options.quota.assertDispatchAllowed(nextAssignee.vendor);
        if (task.assigneeAgentId === null) {
          throw new CoagentError('precondition_failed', `任务 ${task.id} 当前没有执行者，不能按改派处理`, {
            details: { taskId: task.id },
          });
        }
        if (task.assigneeAgentId === nextAssignee.id) {
          throw new CoagentError('conflict', `任务 ${task.id} 已经派给 ${nextAssignee.name}，无需重复改派。`, {
            details: { taskId: task.id, assigneeAgentId: nextAssignee.id },
          });
        }
        if (task.delegatedBy === actorForAgent(nextAssignee.id)) {
          throw new CoagentError('conflict', `派单方 ${nextAssignee.name} 不能把同一个任务改派给自己。`, {
            details: { taskId: task.id, delegatedBy: task.delegatedBy, assigneeAgentId: nextAssignee.id },
          });
        }

        const previousAssigneeId = task.assigneeAgentId;
        const note = request.note ?? `改派给 ${nextAssignee.name}`;
        const rollbackSnapshot = await this.tasks.snapshotForCompensation(task.id);
        const reassigned = await this.applyTransition(task, 'reassign_task', {
          actor: request.actor,
          note,
          ...(request.agentId ? { agentId: request.agentId } : {}),
          patch: { assigneeAgentId: nextAssignee.id },
        });

        // 设计 §八：移交前复核旧 worktree 健康（P2-5 最小如实版本）——不健康
        // 不阻断改派，但写事件如实记录；非编码任务零开销跳过。
        await this.warnUnhealthyWorktreesOnHandoff(reassigned, request.actor);

        let spaceReplaced = false;
        let previousAssigneeNotified = false;
        try {
          await this.options.spaces.replaceTaskAssignee({
            taskId: task.id,
            previousAgentId: previousAssigneeId,
            nextAgentId: nextAssignee.id,
            reason: note,
          });
          spaceReplaced = true;

          // 先把“任务行 + 线程成员”这个权威提交点写进审计，再发任何
          // 外部通知。这条 append 失败时仍能安全反向替换成员并恢复任务快照；
          // 若把它放在通知之后，调用方只会得到“失败”，但新 Worker 已经开工且无法重试。
          await this.options.eventLog.append({
            type: TASK_EVENT_TYPES.reassigned,
            actor: request.actor,
            taskId: reassigned.id,
            teamId: reassigned.teamId,
            projectId: reassigned.projectId,
            agentId: nextAssignee.id,
            payload: {
              note,
              previousAssigneeAgentId: previousAssigneeId,
              nextAssigneeAgentId: nextAssignee.id,
              notificationState: task.status === 'paused' ? 'not_required' : 'pending',
            },
          });

          if (task.status !== 'paused') {
            // 先让旧执行者确认停手，再把现场交给新人。反过来排序时，
            // 旧人通知失败已经无法阻止新人开工，会造成两人同时改一个任务目录。
            await this.sendTaskAgent(previousAssigneeId, reassigned.id, {
              text: renderReassignedAwayMessage(reassigned, nextAssignee.name, note),
              actor: request.actor,
            });
            previousAssigneeNotified = true;

            await this.sendTaskAgent(nextAssignee.id, reassigned.id, {
              text: renderDispatchMessage(reassigned, {
                note: `这是一次改派，请接手既有任务目录。${note}`,
                // 新 Worker 从没见过原派单消息，编码现场必须再交代一遍
                //（台账是真相源；幂等复用 = 还是原来那份现场，不新建）。
                worktrees: await this.worktreeDispatchInfo(reassigned.id),
              }),
              actor: request.actor,
            });
          }
        } catch (error) {
          if (
            error instanceof CoagentError &&
            error.details?.retainedAssigneeAgentId === nextAssignee.id
          ) {
            // 空间层已经复核：旧成员不在、而撤销失败的新成员仍在（或至少无法
            // 证明已移除）。此时再把任务退回旧执行者只会制造确定的不一致。
            // 保留当前 task assignee，并把主失败与补偿失败一起交给调用方处理。
            throw error;
          }
          if (spaceReplaced) {
            try {
              await this.options.spaces.replaceTaskAssignee({
                taskId: task.id,
                previousAgentId: nextAssignee.id,
                nextAgentId: previousAssigneeId,
                reason: '改派失败，恢复原执行者',
              });
            } catch (rollbackError) {
              throw sagaCompensationError({
                taskId: task.id,
                action: '改派',
                primary: error,
                compensation: rollbackError,
                retainedAuthority: `${reassigned.status} / ${nextAssignee.id}`,
              });
            }
          }
          const restored = await this.rollbackReassign(reassigned, rollbackSnapshot, error);
          if (previousAssigneeNotified && restored.assigneeAgentId !== null) {
            try {
              await this.sendTaskAgent(restored.assigneeAgentId, restored.id, {
                text: renderDispatchMessage(restored, {
                  note: `改派未完成，你仍是当前执行者，请继续原任务。${note}`,
                }),
                actor: ACTOR_KERNEL,
              });
            } catch (restoreNoticeError) {
              throw new CoagentError(
                'internal',
                `任务 ${task.id} 改派失败并已恢复原执行者，但恢复通知投递失败：` +
                  `${errorMessage(error)}；恢复通知：${errorMessage(restoreNoticeError)}`,
                {
                  details: {
                    taskId: task.id,
                    primaryError: errorMessage(error),
                    restoreNoticeError: errorMessage(restoreNoticeError),
                    retainedAuthority: `${restored.status} / ${restored.assigneeAgentId}`,
                  },
                  cause: restoreNoticeError,
                },
              );
            }
          }
          throw error;
        }

        if (task.status === 'blocked') {
          // Inbox 是事件投影，不是改派权威的一部分。清理失败时保留改派成功，
          // 同时把错误交给守护日志；否则会出现“返回失败，但任务已换人且不可重试”。
          await this.resolveTaskNotifications(reassigned, 'reassigned', request.actor, note).catch(
            (error) => this.options.onError?.(error),
          );
        }
        if (task.status !== 'paused') {
          await this.options.eventLog
            .append({
              type: TASK_EVENT_TYPES.reassignNotificationsCompleted,
              actor: ACTOR_KERNEL,
              taskId: reassigned.id,
              teamId: reassigned.teamId,
              projectId: reassigned.projectId,
              agentId: nextAssignee.id,
              payload: {
                previousAssigneeAgentId: previousAssigneeId,
                nextAssigneeAgentId: nextAssignee.id,
                previousAssigneeNotified,
                nextAssigneeNotified: true,
              },
            })
            .catch((error) => this.options.onError?.(error));
        }
        return reassigned;
      }),
    );
  }

  private async rollbackReassign(
    current: TaskRecord,
    snapshot: TaskCompensationSnapshot,
    cause: unknown,
  ): Promise<TaskRecord> {
    const reason = errorMessage(cause);
    const original = snapshot.record;
    const reverted = await this.tasks.restoreCompensationSnapshot(snapshot, current);
    if (reverted === null) {
      const error = new CoagentError('internal', `任务 ${current.id} 改派失败后无法恢复原状态`, {
        details: {
          taskId: current.id,
          expected: current.status,
          restoreStatus: original.status,
          restoreAssigneeAgentId: original.assigneeAgentId,
        },
      });
      this.options.onError?.(error);
      throw error;
    }
    await this.options.eventLog.append({
      type: TASK_EVENT_TYPES.reassignRolledBack,
      actor: ACTOR_KERNEL,
      taskId: current.id,
      teamId: current.teamId,
      projectId: current.projectId,
      ...(original.assigneeAgentId ? { agentId: original.assigneeAgentId } : {}),
      payload: {
        failedAssigneeAgentId: current.assigneeAgentId,
        restoredAssigneeAgentId: original.assigneeAgentId,
        fromStatus: current.status,
        restoredStatus: original.status,
        reason,
      },
    });
    return reverted;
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
      this.idempotent('request_revision', TaskService.scopeOf(request), async () => {
        const task = await this.tasks.require(request.taskId);
        this.assertDelegator(task, request.agentId, '打回');
        const rollbackSnapshot = await this.tasks.snapshotForCompensation(task.id);
        const marked = await this.applyTransition(task, 'request_revision', {
          actor: request.actor,
          note: request.reason,
          // 谁打回的要挂在事件上：GUI 时间流按 agent_id 归属，缺了它
          // 一次 Manager 的打回会显示成"不知道谁做的"
          ...(request.agentId ? { agentId: request.agentId } : {}),
          patch: { bumpRevision: true },
        });
        const assigned = await this.redispatch(marked, {
          actor: request.actor,
          text: renderRevisionMessage(marked, request.reason),
          note: request.reason,
        }, rollbackSnapshot);
        // 只有 Worker 真正收到返工现场后，这条验收待办才算处理完。
        // 提前清掉会在投递失败时留下 revision 任务，却没有任何待办提醒人。
        await this.resolveTaskNotifications(assigned, 'rejected', request.actor, request.reason);
        return assigned;
      }),
    );
  }

  /** Ticket 19 的 retry：只允许 blocked → assigned，并重新投递完整现场。 */
  retry(request: TransitionRequest): Promise<TaskRecord> {
    return this.retryBlocked(request, 'retry_task');
  }

  /** 04 号票的既有 MCP 名称保留为兼容入口，与 retry 共用唯一实现。 */
  unblock(request: TransitionRequest & { note: string }): Promise<TaskRecord> {
    return this.retryBlocked(request, 'unblock_task');
  }

  private retryBlocked(
    request: TransitionRequest,
    operation: 'retry_task' | 'unblock_task',
  ): Promise<TaskRecord> {
    return this.withTaskLock(request.taskId, () =>
      this.idempotent(operation, TaskService.scopeOf(request), async () => {
        const task = await this.tasks.require(request.taskId);
        this.assertDelegator(task, request.agentId, '解除阻塞');
        const note = request.note ?? '请重新尝试。';
        const assigned = await this.applyTransition(task, 'retry_task', {
          actor: request.actor,
          note,
          ...(request.agentId ? { agentId: request.agentId } : {}),
        });
        if (assigned.assigneeAgentId === null) {
          await this.applyTransition(assigned, 'block_task', {
            actor: ACTOR_KERNEL,
            note: '重试失败：任务没有执行者，已回滚为阻塞',
          });
          throw new CoagentError('precondition_failed', `任务 ${task.id} 没有执行者，无法重试`, {
            details: { taskId: task.id },
          });
        }

        try {
          await this.sendTaskAgent(assigned.assigneeAgentId, assigned.id, {
            text: renderUnblockMessage(assigned, note),
            actor: request.actor,
          });
        } catch (error) {
          await this.applyTransition(assigned, 'block_task', {
            actor: ACTOR_KERNEL,
            note: '重试投递失败，已回滚为阻塞',
          });
          throw error;
        }

        // 只有 Worker 真正收到重试现场之后，旧的 blocked 待办才算处理完成。
        await this.resolveTaskNotifications(assigned, 'retried', request.actor, note);
        return assigned;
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
    rollbackSnapshot: TaskCompensationSnapshot,
  ): Promise<TaskRecord> {
    const assigned = await this.applyTransition(task, 'redispatch', {
      actor: options.actor,
      note: options.note ?? null,
    });
    if (assigned.assigneeAgentId === null) {
      const error = new CoagentError('precondition_failed', `任务 ${task.id} 没有执行者，无法重新派单`, {
        details: { taskId: task.id },
      });
      await this.rollbackRedispatch(assigned, rollbackSnapshot, error);
      throw error;
    }
    try {
      await this.sendTaskAgent(assigned.assigneeAgentId, assigned.id, {
        text: options.text,
        actor: options.actor,
      });
    } catch (error) {
      // 通知失败就把状态迁回去，别留下"以为派出去了"的假象
      await this.rollbackRedispatch(assigned, rollbackSnapshot, error);
      throw error;
    }
    return assigned;
  }

  private async rollbackRedispatch(
    assigned: TaskRecord,
    snapshot: TaskCompensationSnapshot,
    cause: unknown,
  ): Promise<void> {
    const reason = errorMessage(cause);
    const original = snapshot.record;
    const restored = await this.tasks.restoreCompensationSnapshot(snapshot, assigned);
    if (restored === null) {
      const error = new CoagentError(
        'internal',
        `任务 ${assigned.id} 重新派单失败后无法恢复 ${original.status}`,
        {
          details: {
            taskId: assigned.id,
            expected: 'assigned',
            restoredStatus: original.status,
          },
          cause,
        },
      );
      this.options.onError?.(error);
      throw error;
    }
    await this.options.eventLog.append({
      type: TASK_EVENT_TYPES.redispatchRolledBack,
      actor: ACTOR_KERNEL,
      taskId: restored.id,
      teamId: restored.teamId,
      projectId: restored.projectId,
      ...(restored.assigneeAgentId ? { agentId: restored.assigneeAgentId } : {}),
      payload: {
        fromStatus: assigned.status,
        restoredStatus: restored.status,
        reason,
      },
    });
  }

  // -------------------------------------------------------------------------
  // Inbox 协作
  // -------------------------------------------------------------------------

  /**
   * 只发一条待办给人，**不动任何状态**（内核监控的升级路径之一）。
   *
   * 与 {@link blockForAgentFailure} 刻意分开：待验收的任务卡住时活已经干完了，
   * 把它转成阻塞会让人以为是 Worker 出了问题，而正确的动作是人自己放行或打回。
   */
  async notifyHuman(input: {
    taskId: string;
    type: string;
    severity: string;
    title: string;
    detail: string;
    hint: string;
  }): Promise<void> {
    const task = await this.tasks.require(input.taskId);
    await this.notify(task, input.type, {
      severity: input.severity,
      title: input.title,
      detail: input.detail,
      hint: input.hint,
    });
  }

  /**
   * "这一轮"的判别码：该任务**最近一次状态迁移**那条事件的 seq。
   *
   * 收件箱去重与催办计数都按它分轮。用它而不是 `revisionCount` 是一次事故修复：
   * `revisionCount` 只有 `request_revision` 会 +1，而 `blocked --> assigned`
   * （人解除阻塞重派）不会。于是一个被内核催办转阻塞、又被人推回去的任务，
   * 轮次判别码原地不动，后果有两条且都很硬——催办计数一进来就已经是满的，
   * 任务几分钟后被原地再次阻塞；而第二条阻塞通知的幂等键与第一条相同，
   * 被当成重复写入丢掉，于是**任务是 blocked、收件箱里却什么都没有**。
   *
   * 状态迁移的 seq 天然满足"每换一个局面就换一个值"，且不需要任何一方记账。
   */
  private async currentRound(taskId: string): Promise<number> {
    const [latest] = await this.options.eventLog.query({
      taskId,
      types: [TASK_EVENT_TYPES.statusChanged],
      order: 'desc',
      limit: 1,
    });
    return latest?.seq ?? 0;
  }

  private async notify(
    task: TaskRecord,
    type: string,
    payload: { severity: string; title: string; detail: string; hint: string },
  ): Promise<void> {
    const round = await this.currentRound(task.id);
    await this.options.eventLog.append({
      type,
      actor: ACTOR_KERNEL,
      taskId: task.id,
      teamId: task.teamId,
      projectId: task.projectId,
      ...(task.assigneeAgentId ? { agentId: task.assigneeAgentId } : {}),
      // 同一个任务的同一轮不该在收件箱里堆出两条一样的待办：Manager 不带幂等键
      // 重复调 accept_result 时，人看到的应该还是那一条，而不是越积越多。
      idempotencyKey: `notify:${type}:${task.id}:${round}`,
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
      // **观察者的提醒不跟着任务一起被扫掉**（09 号票）。它们带着 taskId，所以
      // 原先会被 accept / cancel / reject / reassign 顺手 resolve 成 approved——
      // 人验收一单，那条"Worker 越权改了 spec.md"就永远消失了，而人从没看见过它。
      // 这恰好否掉了让它进收件箱的全部理由（不会自愈、人必须知道）。
      // 它们只有一条出路：显式 `coagent inbox dismiss`。
      if (item.type.startsWith(OBSERVER_NOTIFICATION_PREFIX)) continue;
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

    // 过滤掉观察者提醒：它们在回合结束时产生，比 submit 通知晚，于是
    // `coagent inbox approve task:xxx` 会取到"越权写"那条当 item 打印出来
    // （"已放行：越权写任务目录……"），而实际放行的是任务。approve/reject 找的
    // 永远是那条推动状态机的待办；观察者提醒只能按条目 id 单独 dismiss。
    const pending = (await this.inbox.pendingForTask(taskId)).filter(
      (item) => !item.type.startsWith(OBSERVER_NOTIFICATION_PREFIX),
    );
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

  /**
   * approve / reject 的准入闸门，与 {@link dismissInboxItem} 那条**方向相反、判据同源**。
   *
   * dismiss 只对观察者提醒开放；approve/reject 就必须对观察者提醒**关闭**。缺了这一半，
   * 闸门只挡住了一个方向：观察者提醒（`ownership_violation` 那类）是带 `taskId` 的，
   * 于是 `coagent inbox approve <evt_id>` 会一路走到 `accept()`——人以为自己只是
   * "处理掉一条越权写提醒"，实际把它挂着的那个 submitted 任务**验收关单**了。
   * reject 同理（会把任务打回重做）。
   *
   * 判据故意与 dismiss 共用同一个 {@link OBSERVER_NOTIFICATION_PREFIX} 常量：
   * 两处各写一份字符串，迟早只改一边，那时闸门又只剩半扇。
   */
  private assertNotObserverNotification(item: InboxItem, action: '放行' | '打回'): void {
    if (!item.type.startsWith(OBSERVER_NOTIFICATION_PREFIX)) return;
    throw new CoagentError(
      'invalid_request',
      `收件箱条目 ${item.id}（${item.type}）不能${action}——它是内核观察者的提醒，` +
        '只是"内核看见了一件事"，背后没有任何待办状态机。' +
        `${action}会去动它挂着的那个任务（验收关单 / 打回重做），而人只是想处理掉这条提醒。` +
        '这类提醒只能划掉：`coagent inbox dismiss`，它不推动任何状态机。',
      { details: { itemId: item.id, type: item.type } },
    );
  }

  /** 收件箱放行：submitted → completed。 */
  async approveInboxItem(input: {
    itemRef: string;
    actor?: string;
    note?: string | null;
    force?: boolean;
  }): Promise<{ item: InboxItem; task: TaskRecord }> {
    const item = await this.resolveInboxItem(input.itemRef);
    this.assertNotObserverNotification(item, '放行');
    if (item.taskId === null) {
      throw new CoagentError('invalid_request', `收件箱条目 ${item.id} 不是任务验收条目，无法放行`, {
        details: { itemId: item.id, type: item.type },
      });
    }
    const task = await this.accept({
      taskId: item.taskId,
      actor: input.actor ?? ACTOR_HUMAN,
      note: input.note ?? null,
      // 这是人在放行：标了「需人工验收」的任务只有这条路径能关单（SPEC §5）
      humanRelease: true,
      ...(input.force !== undefined ? { force: input.force } : {}),
    });
    return { item, task };
  }

  /**
   * 收件箱划掉（09 号票）。
   *
   * **只对 `notification.observer.*` 开放。** 放开成通用动作的话，一条"任务待人工
   * 验收"就能被划掉——任务还卡在 submitted 等人放行，而它已经从收件箱消失了，
   * 谁也不会再想起它。观察者那一族不一样：它们只是"内核看见了一件事"，
   * 没有任何待办状态挂在后面，人看过就该能划掉。
   *
   * 不补这个动作的话，越权写警告就成了 projects/events.ts 顶部点破的那种坑——
   * 发了没人能 resolve，只会在收件箱里永久堆积，"那比不发更糟"。
   */
  async dismissInboxItem(input: {
    itemRef: string;
    actor?: string;
    note?: string | null;
  }): Promise<{ item: InboxItem }> {
    const item = await this.resolveInboxItem(input.itemRef);
    if (!item.type.startsWith(OBSERVER_NOTIFICATION_PREFIX)) {
      throw new CoagentError(
        'invalid_request',
        `收件箱条目 ${item.id}（${item.type}）不能划掉——它背后挂着一个还没了结的待办。` +
          'dismiss 只对内核观察者的提醒（notification.observer.*）开放；' +
          '这一条要么 `coagent inbox approve`，要么 `coagent inbox reject`。',
        { details: { itemId: item.id, type: item.type } },
      );
    }
    await this.inbox.resolve({
      item,
      action: 'dismissed',
      actor: input.actor ?? ACTOR_HUMAN,
      note: input.note ?? null,
    });
    return { item };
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
    this.assertNotObserverNotification(item, '打回');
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

  // -------------------------------------------------------------------------
  // 内核周期监控的接口（SPEC §7：任务超时由内核定时器发现，构造带上下文事件定向唤醒）
  // -------------------------------------------------------------------------

  /**
   * 一条线程最近一次有动静是什么时候（epoch ms）。
   *
   * 判"停滞"必须看**事件流**而不是 `tasks.updated_at`：Worker 一边干活一边
   * `send_message` 播报进度，那些消息一条都不会碰 tasks 表。用 updated_at 判的话，
   * 一个正干得热火朝天的任务会在十五分钟后被判成停滞并收到催办——催办本身要烧额度，
   * 而且会打断它的思路。
   *
   * 没有任何事件时退回任务的创建时刻。
   */
  async lastActivityAt(task: TaskRecord): Promise<number> {
    const [latest] = await this.options.eventLog.query({
      taskId: task.id,
      order: 'desc',
      limit: 1,
    });
    return Date.parse(latest?.ts ?? task.updatedAt ?? task.createdAt);
  }

  /**
   * 内核催办：把一条**带上下文**的消息定向投给相关 Agent（SPEC §7）。
   *
   * 这就是"周期监控内核化，无 Agent Heartbeat"的落地形态：Agent 不轮询、不心跳，
   * 只有在内核发现真的有事时才被唤醒——休眠的会被 resume 回原会话原 cwd，
   * 正在跑回合的则按排队语义等到回合结束（SPEC §6，`interrupt` 一律不给）。
   *
   * 投递失败**不抛**：催办本身是尽力而为的补救动作，它失败不该让监控循环中断。
   * 但要如实记事件，否则"催了没催到"与"催了它不理"分不开。
   */
  async nudge(input: {
    task: TaskRecord;
    /** 催谁：执行者（assigned / in_progress）或派单方（submitted 等验收） */
    targetAgentId: string;
    kind: string;
    text: string;
    attempt: number;
  }): Promise<boolean> {
    const { task } = input;
    const round = await this.currentRound(task.id);
    let delivered = false;
    let reason: string | null = null;
    try {
      await this.sendTaskAgent(input.targetAgentId, task.id, {
        text: input.text,
        actor: ACTOR_KERNEL,
      });
      delivered = true;
    } catch (error) {
      reason = error instanceof Error ? error.message : String(error);
      this.options.onError?.(error);
    }
    await this.options.eventLog
      .append({
        type: TASK_EVENT_TYPES.nudged,
        actor: ACTOR_KERNEL,
        taskId: task.id,
        agentId: input.targetAgentId,
        teamId: task.teamId,
        projectId: task.projectId,
        // 同一个任务、同一轮、同一次催办只记一条：监控是定时跑的，
        // 不去重的话一个卡住的任务会在时间流里刷出几十条一模一样的行。
        // 轮次用状态迁移的 seq，理由见 currentRound —— 用 revisionCount 的话，
        // 人解除阻塞之后新一轮的第一次催办会与上一轮的撞键，被静默丢掉。
        idempotencyKey: `nudge:${task.id}:${round}:${input.kind}:${input.attempt}`,
        payload: {
          kind: input.kind,
          attempt: input.attempt,
          // 轮次进 payload 而不是只藏在幂等键里：读事件的人（与内核监控自己）
          // 不该靠反解字符串键才知道这条催办属于哪一轮
          round,
          status: task.status,
          targetAgentId: input.targetAgentId,
          delivered,
          reason,
          text: clip(input.text, 800),
        },
      })
      .catch((error) => this.options.onError?.(error));
    return delivered;
  }

  /**
   * 执行者不在了/催不动了，把任务转阻塞并进收件箱（SPEC §6 监督那一段）。
   *
   * 走的是新增的 `block_task` 边（见 state-machine.ts 里的说明：§6 要求它、
   * §8.3 的图漏画了它）。转阻塞而不是撤单，因为这活多半还要继续干——
   * 人把 Agent 修好之后 `coagent inbox reject task:<id>` 就能把它推回去。
   */
  blockForAgentFailure(input: {
    taskId: string;
    reason: string;
    actor?: string;
    hint?: string;
  }): Promise<TaskRecord> {
    return this.withTaskLock(input.taskId, async () => {
      const task = await this.tasks.require(input.taskId);
      const blocked = await this.applyTransition(task, 'block_task', {
        actor: input.actor ?? ACTOR_KERNEL,
        note: input.reason,
        ...(task.assigneeAgentId ? { agentId: task.assigneeAgentId } : {}),
      });
      await this.notify(blocked, NOTIFICATION_TASK_EVENT_TYPES.blocked, {
        severity: 'error',
        title: `执行者出问题，任务转阻塞：${blocked.title}`,
        detail: input.reason,
        hint:
          input.hint ??
          `修好执行者后把任务推回去：coagent inbox reject task:${blocked.id} --reason "已恢复，继续干"`,
      });
      return blocked;
    });
  }

  // -------------------------------------------------------------------------
  // 人往任务线程插话（15 号票）
  //
  // 刻意与上面 21 号票的 postTaskMessage 分开，而不是给它加一个 `interrupt` 参数：
  // 那个方法的三档 kind 解的是「Agent 之间谁该收到谁的消息」——可达性、沿派单边
  // 解析、防循环三段式。人不在那套语义里：人对每一个 Agent 都可达（SPEC §5：
  // 人是最高协调者）、不需要沿任何边解析收件人、也不该被防循环熔断挡住
  // （熔断挡的是 Agent 之间打转，而人恰恰是那时唯一能打断的角色）。
  // 塞进同一个方法就意味着每一处都要写 `if (isHuman)` 分支，而漏写一处的症状是
  // 人的话被当成 Agent 的话处理。
  // -------------------------------------------------------------------------

  /**
   * 人往任务线程说一句话（SPEC §7 人类介入原语之首：**插话**）。
   *
   * ## 它同时是 21 号票记下的那个缺口的收口
   *
   * `.scratch/v1/design/21-delivery-semantics.md` §6.2 记了一条：
   * "人发起消息重置因果链"这条内核能力已经接好，但 v1 **没有任何 CLI/REST 能让人
   * 往任务线程发消息**，所以那个触发条件在产品面上没有落点。本方法就是那个落点
   * （REST `POST /api/tasks/:id/messages`、CLI `coagent say task:<id>`）。
   *
   * ## 默认排队，`interrupt` 才打断（SPEC §6）
   *
   * 两者都要，而且要能分辨：默认排队是为了不打断一个正在干活的 Worker 的思路
   * （AgentTeams 的防串台协议）；而人**有权**打断，因为有些话晚一个回合说就没意义了
   * （"停，你在改错的文件"）。打断的执法点不在这里——统一走
   * `AgentSupervisor.send` 的 `mayInterrupt(actor)`，见 DispatchMessage.interrupt。
   *
   * ## 收件人：这条线程上的**全部** Agent 成员
   *
   * 取自协作空间的权威成员表（24 号票），与 `postConversationMessage` 同一条路子，
   * 而不是只投给 `assigneeAgentId`：任务线程的成员是"派单方 + 承接方"，人说
   * "这个需求我改主意了"时，两边都得知道。只投给承接方的话，派单方会拿着旧的
   * 验收标准去验收，而它完全不知道标准变过。
   *
   * ## 投递失败不吞
   *
   * 与 `postConversationMessage` 同一条纪律：谁没收到必须回给调用方并落一条
   * `task.thread.message_undelivered`。"人说了话、对面根本没收到"与"对面收到了
   * 还没回"在任何视图里长得一模一样，而前者只有内核知道。
   */
  async postHumanTaskMessage(input: {
    taskId: string;
    text: string;
    /** 默认 `human`。传 Agent actor 会被拒绝——Agent 有自己的通道。 */
    actor?: string;
    /** 立即打断收件人当前的回合；默认 false（排队，回合结束后注入）。 */
    interrupt?: boolean;
    idempotencyKey?: string | null;
  }): Promise<{
    event: KernelEvent;
    deliveredTo: string[];
    undelivered: Array<{ agentId: string; reason: string }>;
    interrupt: boolean;
  }> {
    const actor = input.actor ?? ACTOR_HUMAN;
    if (!isHumanActor(actor)) {
      throw new CoagentError(
        'invalid_request',
        `这条通道只给人用（当前 actor 是 "${actor}"）。Agent 往任务线程说话请用 ` +
          '`send_message`（kind: inform / request / escalate），那条路要过可达性与防循环三段式。',
        { details: { actor, taskId: input.taskId } },
      );
    }
    const interrupt = input.interrupt === true;

    return this.withTaskLock(input.taskId, () =>
      this.idempotent(
        'post_human_task_message',
        TaskService.scopeOf({
          taskId: input.taskId,
          actor,
          agentId: null,
          idempotencyKey: input.idempotencyKey ?? null,
        }),
        async () => {
          const task = await this.tasks.require(input.taskId);
          // 冻结的任务线程不接受任何新消息（与 postTaskMessage 同一个位置执法）
          const space = await this.options.spaces.requireForSubject('task', task.id);
          await this.options.spaces.assertDeliverable(space);

          // 事件先落库，再投递——顺序不能反，理由见 postTaskMessage 与 supervisor.send
          const event = await this.options.eventLog.append({
            type: TASK_EVENT_TYPES.message,
            actor,
            taskId: task.id,
            teamId: task.teamId,
            projectId: task.projectId,
            payload: {
              text: input.text,
              // 刻意**不复用** MessageKind 的三档：那三档描述的是 Agent 之间的投递
              // 语义，而这条一律投递、一律唤醒。给它一个自己的取值，GUI 与
              // `coagent watch` 才能把"人插话"渲染成它本来的样子。
              kind: 'human',
              interrupt,
            },
          });

          // 人发起的消息重开因果链（21 号票推演 §3.4）：**不清无进展预算**。
          // 两者的重置条件刻意不同，否则人偶尔插一句话就会连带把预算也免单，
          // 而那个预算防的正是"靠反复重开新链把任务拖着不动"。
          await this.tasks
            .resetChainDepth(task.id)
            .catch((error) => this.options.onError?.(error));

          const targets = await this.options.spaces.agentMembersOf(space.id);
          const deliveredTo: string[] = [];
          const undelivered: Array<{ agentId: string; reason: string }> = [];
          for (const agentId of targets) {
            try {
              await this.sendTaskAgent(agentId, task.id, {
                text: renderHumanTaskMessage(task, input.text, { interrupt }),
                actor,
                ...(interrupt ? { interrupt: true } : {}),
              });
              deliveredTo.push(agentId);
            } catch (error) {
              const detail = error instanceof Error ? error.message : String(error);
              undelivered.push({ agentId, reason: detail });
              await this.recordUndelivered(task, {
                reason: 'recipient_undeliverable',
                detail,
                to: agentId,
              });
            }
          }
          return { event, deliveredTo, undelivered, interrupt };
        },
      ),
    );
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
    // 与上面那句注释同理：收件箱数也不能靠 list().length，否则待办超过 limit 之后
    // 摘要里的数字会静静地停住。InboxProjection.count() 分页走完，数的是真数。
    const inbox = await this.inbox.count();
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
