import path from 'node:path';
import { CoagentError } from '../../shared/errors.js';
import { newId } from '../../shared/ids.js';
import { ConversationStore } from '../conversations/store.js';
import type { Queryable } from '../db/queryable.js';
import type { EventLog } from '../events/event-log.js';
import {
  IdempotencyGuard,
  SerialChains,
  fingerprint,
  type IdempotencyScope,
} from '../events/idempotency.js';
import { ACTOR_HUMAN, ACTOR_KERNEL, type KernelEvent } from '../events/types.js';
import type { CollaborationSpaceService } from '../spaces/service.js';
import { isTaskSettled } from '../tasks/state-machine.js';
import type { TaskRecord } from '../tasks/types.js';
import { PROJECT_EVENT_TYPES } from './events.js';
import {
  assertProjectTransition,
  isProjectOpenForWork,
  projectTransitionLabel,
  type ProjectStatus,
  type ProjectTrigger,
} from './state-machine.js';
import { ProjectStore } from './store.js';
import type {
  ListProjectsFilter,
  ProjectAgentLookup,
  ProjectRecord,
  ProjectTaskPort,
} from './types.js';

/**
 * 项目领域服务（SPEC §4、§10、§13）。
 *
 * ## 它是项目状态的唯一迁移入口
 *
 * MCP 的 `create_project` / `close_project`、REST 的 `/api/projects/*`、
 * CLI 的 `coagent project …`，全部落在这几个方法上。与任务域同一条边界：
 * **不存在"直接写 status 列"的路径**（ProjectStore 只有带 expectedStatus 的条件更新）。
 *
 * ## 两个创建入口，一个实现
 *
 * SPEC §4 明确要求 `createProject` 与 `promoteToProject` **共用同一领域服务**，
 * GUI / CLI / MCP 三面不得各自维护创建逻辑。所以 {@link promoteToProject} 内部
 * 调的就是 {@link createProject} 本身，而不是"另一条也建项目的路径"——
 * 后者迟早会在"默认状态是什么""要不要校验 Leader"这类细节上分叉。
 *
 * ## Project 与 Leader / DAG 解耦（SPEC §4）
 *
 * Leader 与 plan.md 都是项目的**可空属性**：无 DAG 的项目合法，换/删 Leader 项目仍在。
 * 因此这里没有任何一个方法要求"先有 Leader"或"先有 plan"。
 *
 * ## 事件顺序
 *
 * 每个项目一条串行链（{@link withProjectLock}），与任务域的 per-任务链、
 * Agent 域的 per-Agent 链刻意分开：合成一条全局链的话，一个慢项目会把整个
 * Workspace 的事件都堵住；不串行化则项目活动流的 seq 顺序会与真实顺序不符。
 */

export interface ProjectServiceOptions {
  db: Queryable;
  eventLog: EventLog;
  /** 只用来确认 Leader 存在；项目域碰不到 Agent 的任何状态 */
  agents: ProjectAgentLookup;
  /** 升格链条的第二步用它把任务挂进项目；不给则 Task 升格不可用 */
  tasks: ProjectTaskPort;
  /**
   * 协作空间领域服务（24 号票）。**必填**：可选的话，忘了注入的后果是项目
   * 悄悄没有成员表，而症状只会在 21 号票的可达性判定上表现为"这两位不可达"。
   */
  spaces: CollaborationSpaceService;
  onLog?: (message: string) => void;
  onError?: (error: unknown) => void;
}

export interface CreateProjectRequest {
  name: string;
  goal?: string | null;
  /** human / agent:<id> */
  createdBy?: string;
  leaderAgentId?: string | null;
  /** strict 标记（SPEC §8.5）：执法在 observers/plan-observer.ts 的派单闸门 */
  strict?: boolean;
  /** 09 号票的 DAG 挂载点：Leader 那份 plan.md 的路径 */
  planPath?: string | null;
  /** 建完直接启动。默认 false（新项目落在 draft） */
  activate?: boolean;
  idempotencyKey?: string | null;
}

/** 升格来源（SPEC §4：Conversation 可独立、可物化为 Task、可升格为 Project）。 */
export interface PromotionSource {
  type: 'conversation' | 'task';
  id: string;
}

export interface PromoteProjectRequest extends Omit<CreateProjectRequest, 'activate'> {
  from: PromotionSource;
}

export interface ProjectTransitionRequest {
  projectId: string;
  actor?: string;
  note?: string | null;
  idempotencyKey?: string | null;
}

/** 项目详情：给 GUI 驾驶舱（SPEC §12.2 的 B 型视图）与 `coagent project show` 用。 */
export interface ProjectDetail {
  project: ProjectRecord;
  tasks: TaskRecord[];
  taskCountByStatus: Record<string, number>;
  /** 挂在这个项目上的会话 id（经 conversation_links，SPEC §4） */
  conversationIds: string[];
  /** 最近活动（事件按 project_id 投影，SPEC §7） */
  activity: KernelEvent[];
}

export class ProjectService {
  private readonly projects: ProjectStore;
  private readonly conversations: ConversationStore;
  /** per-项目的串行链，保证同一项目上的迁移与事件严格有序。 */
  private readonly chains = new SerialChains();
  private readonly idempotency: IdempotencyGuard;

  constructor(private readonly options: ProjectServiceOptions) {
    this.projects = new ProjectStore(options.db);
    this.conversations = new ConversationStore(options.db);
    this.idempotency = new IdempotencyGuard(options.eventLog);
  }

  private withProjectLock<T>(projectId: string, fn: () => Promise<T>): Promise<T> {
    return this.chains.run(`project:${projectId}`, fn);
  }

  private idempotent<T>(
    scope: string,
    context: IdempotencyScope,
    run: () => Promise<T>,
  ): Promise<T> {
    return this.idempotency.run(scope, context, run);
  }

  // -------------------------------------------------------------------------
  // 查询
  // -------------------------------------------------------------------------

  get(projectId: string): Promise<ProjectRecord> {
    return this.projects.require(projectId);
  }

  /** 按 id 或名称解析（SPEC §13：名称仅作便利别名）。 */
  resolve(idOrName: string): Promise<ProjectRecord> {
    return this.projects.resolve(idOrName);
  }

  /**
   * 列项目。
   *
   * `leaderAgentId` 收 id 也收名称（SPEC §13：名称仅作便利别名）——库里存的是 id，
   * 不解析的话 `--leader Alice` 会安静地返回空列表，而"没有项目"与"过滤器写错了"
   * 对人来说是完全不同的两件事。认不出的 Agent 报 `agent_not_found`，
   * 与 API 层"未知过滤器一律报错"是同一条纪律。
   */
  async list(filter: ListProjectsFilter = {}): Promise<ProjectRecord[]> {
    if (filter.leaderAgentId === undefined) return this.projects.list(filter);
    const leader = await this.options.agents.get(filter.leaderAgentId);
    return this.projects.list({ ...filter, leaderAgentId: leader.id });
  }

  /**
   * 项目活动流 = 事件按 `project_id` 的投影（SPEC §7、§12.2）。
   *
   * **消息只存一份**：这里返回的行与任务线程、团队频道看到的是同一批行，
   * seq 相同。项目详情页的「活动」标签、GUI 驾驶舱的「最近活动」都从这里取。
   */
  activity(
    projectId: string,
    window: { since?: number; until?: number; limit?: number; order?: 'asc' | 'desc' } = {},
  ): Promise<KernelEvent[]> {
    return this.options.eventLog.query({
      ...window,
      projectId,
      limit: window.limit ?? 100,
      order: window.order ?? 'desc',
    });
  }

  /** 项目详情：状态 + 任务 + 关联会话 + 最近活动。 */
  async detail(idOrName: string, activityLimit = 20): Promise<ProjectDetail> {
    const project = await this.projects.resolve(idOrName);
    const tasks = await this.options.tasks.list({ projectId: project.id, limit: 500 });
    // 计数走 SQL 聚合，**不是**数上面那个列表的长度：列表必然有 limit（这里 500，
    // 给的是"任务清单"这个展示用途），拿它数数会让超过 500 个任务的项目在驾驶舱上
    // 报出静静停止增长的数字。同一个坑 close_project 的闸门踩过一次，聚合方法
    // 就是那次加的，这里直接复用。
    const taskCountByStatus = await this.options.tasks.countByStatusForProject(project.id);
    const conversationIds = await this.conversations.linkedConversations('project', project.id);
    const activity = await this.activity(project.id, { limit: activityLimit });
    return { project, tasks, taskCountByStatus, conversationIds, activity };
  }

  /** 按状态计数，供 `coagent status` 的工作台摘要。 */
  async summary(): Promise<{ total: number; byStatus: Record<string, number> }> {
    const byStatus = await this.projects.countByStatus();
    const total = Object.values(byStatus).reduce((sum, count) => sum + count, 0);
    return { total, byStatus };
  }

  // -------------------------------------------------------------------------
  // 创建（GUI / CLI / MCP 三面共用的唯一入口）
  // -------------------------------------------------------------------------

  /**
   * 直接创建一个项目。
   *
   * 新项目落在 `draft`：SPEC §4 的状态机第一格就是它，而"登记了但还没开工"
   * 是真实存在的一档——人在 GUI 里先把一件长周期工作记下来，过两天才开工。
   * 想一步到位就给 `activate: true`（CLI 的 `--activate`）。
   *
   * 失败**不留半个项目**：Leader 校验在建行之前；建完行之后若 activate 失败，
   * 把行删掉（{@link ProjectStore.hardDeleteForRollback}）。与 delegate 同款的
   * 补偿式回滚而不是数据库事务——事件日志的追加不受调用方事务保护。
   */
  createProject(request: CreateProjectRequest): Promise<ProjectRecord> {
    if (!request.idempotencyKey) return this.doCreateProject(request);

    // 幂等作用域的"主体"：项目名 + 这次创建的内容指纹。项目还不存在，所以主体
    // 只能取别的东西；光取名字不够——同一个 Manager 用同一个键建两个不同的项目
    // 时，第二个会被静默回放成第一个（工具报成功、项目没建出来）。
    const scope: IdempotencyScope = {
      callerId: request.createdBy ?? ACTOR_HUMAN,
      subjectId: `${request.name}:${fingerprint(request.name, request.goal ?? '')}`,
      key: request.idempotencyKey,
    };
    // 必须串行化：idempotent 是"先查再做再记"，两个并发的同键调用会双双查不到
    // 既有记录，于是各建一个项目，然后其中一个把另一个的结果回放给调用方。
    return this.chains.run(
      `create-project:${scope.callerId}:${scope.subjectId}:${scope.key}`,
      () => this.idempotent('create_project', scope, () => this.doCreateProject(request)),
    );
  }

  /**
   * plan.md 路径必须是**绝对路径**——写入前当场拒，不留给观察者去读空。
   *
   * 观察者读它时走 `path.resolve`，而那是按**守护进程自己的 cwd** 解析的，
   * 与调用方的工作目录毫无关系。CLI 的 `project create --plan` 在用户 shell 里
   * 先绝对化过（cli/project-commands.ts），但 `PATCH /api/projects/:ref` 与任何
   * 非 CLI 客户端（curl、GUI）都没有这道兜底：写 `docs/plan.md` 会写入成功、
   * 不报任何错，然后内核去别的目录读，readState 恒为 unreadable——strict 项目
   * 从此拒绝一切派单并报"plan.md 读不出来"，而用户看自己仓库里那个文件明明在。
   * "设了没生效且不报错"是本项目的红线，所以这里报错。
   */
  private static assertAbsolutePlanPath(planPath: string | null | undefined): void {
    if (planPath === null || planPath === undefined || planPath === '') return;
    if (path.isAbsolute(planPath)) return;
    throw new CoagentError(
      'invalid_request',
      `plan.md 路径必须是绝对路径，收到的是 "${planPath}"。` +
        '内核是独立进程，相对路径会按守护进程自己的工作目录去解析，' +
        '基本一定读不到你想要的那个文件（而且不会报错，只会表现成"计划读不出来"）。',
      { details: { planPath } },
    );
  }

  private async doCreateProject(request: CreateProjectRequest): Promise<ProjectRecord> {
    const createdBy = request.createdBy ?? ACTOR_HUMAN;
    const name = request.name.trim();
    if (name === '') {
      throw new CoagentError('invalid_request', '项目名不能为空。');
    }
    // 前置校验在建任何东西之前：指定了不存在的 Leader 是最常见的失败，
    // 让它在"什么都还没建"的时候失败，就完全不必回滚。
    ProjectService.assertAbsolutePlanPath(request.planPath);
    const leaderAgentId = await this.resolveLeader(request.leaderAgentId ?? null);

    const project = await this.projects.create({
      id: newId('project'),
      name,
      goal: request.goal ?? null,
      status: 'draft',
      createdBy,
      leaderAgentId,
      strict: request.strict ?? false,
      planPath: request.planPath ?? null,
    });

    try {
      await this.options.eventLog.append({
        type: PROJECT_EVENT_TYPES.created,
        actor: createdBy,
        projectId: project.id,
        payload: {
          name: project.name,
          goal: project.goal,
          leaderAgentId: project.leaderAgentId,
          strict: project.strict,
          planPath: project.planPath,
        },
      });
      // 项目的协作空间（24 号票）。初始成员 = 建它的人/Agent + Leader（若有）。
      // **刻意不按 agent.project_id 反查把项目下的 Agent 都塞进来**——那正是本票要
      // 根除的第三套推导规则，而且归属项目与"能跟谁说话"本来就该解耦：解耦之后
      // 人才能跨项目组队（用户定案：「人可以把不同 agent 拉进来」）。
      await this.options.spaces.openProjectSpace({
        projectId: project.id,
        title: project.name,
        createdBy,
        leaderAgentId: project.leaderAgentId,
        openForWork: isProjectOpenForWork(project.status),
      });
      this.options.onLog?.(`项目 ${project.id}（${project.name}）已创建`);

      if (request.activate !== true) return project;
      return await this.activate({ projectId: project.id, actor: createdBy });
    } catch (error) {
      // 一个建出来了却没人知道、也没启动起来的项目，会占着那个唯一的名字，
      // 于是重试会撞 conflict——人看到的是"重名"，而真正的错早就被盖住了。
      await this.rollbackProject(project.id);
      throw error;
    }
  }

  /**
   * 创建链条失败时的补偿：把项目行连同它的协作空间一起删掉。
   * 删不掉只记日志，别把原始错误盖住。
   *
   * 空间必须一起撤：项目行没了、空间还在，就是一个锚定在空气上的孤儿——
   * 它的成员"看得见"一个不存在的项目，而 requireBySubject 会把它当成
   * 数据不一致炸出来，指向错误的根因。
   */
  private async rollbackProject(projectId: string): Promise<void> {
    await this.options.spaces
      .hardDeleteSpaceForSubjectRollback('project', projectId)
      .catch((cleanupError) => this.options.onError?.(cleanupError));
    await this.projects
      .hardDeleteForRollback(projectId)
      .catch((cleanupError) => this.options.onError?.(cleanupError));
  }

  /**
   * 由 Conversation / Task 升格（SPEC §4：多阶段/多团队/长周期再升格 Project）。
   *
   * **复用 {@link createProject}**，不是第二条创建路径。升格额外做三件事：
   *   1. 直接启动 —— 会升格就说明活已经在干了，再让人按一次"启动"是纯摩擦；
   *   2. 经 conversation_links 把来源会话挂上（**不用 nullable 外键**，SPEC §4）；
   *   3. 来源是任务时，把任务挂进项目，并把任务原本的会话也一并挂上——
   *      一段对话完全可能同时牵着一个任务和一个项目，这正是关联表的存在理由。
   *
   * 来源不存在时**在建项目之前**就失败：先建后回滚会在事件流里留下一个
   * 转瞬即逝的项目，而那比直接报错更难解释。
   *
   * ## 已知边界：升格之前的历史不进项目活动流
   *
   * 事件的 `project_id` 是**写入那一刻**的事实，升格不会回填既有事件——事件日志
   * 是追加型的单点真相，回填等于事后改写历史，那条性质比"活动流上补齐几行"值钱。
   * 因此一个由任务升格来的项目，活动流是从 {@link PROJECT_EVENT_TYPES.taskAttached}
   * 那条开始的；任务此前的经过仍然完整地留在任务线程里，GUI 可经这条事件跳过去。
   * 要不要在展示层把来源任务的历史也拼进项目活动页，是 17 号票的取舍。
   */
  async promoteToProject(request: PromoteProjectRequest): Promise<ProjectRecord> {
    const createdBy = request.createdBy ?? ACTOR_HUMAN;
    const source = await this.loadPromotionSource(request.from);

    const { from: _from, ...createRequest } = request;
    const project = await this.createProject({
      ...createRequest,
      createdBy,
      activate: true,
    });

    return this.withProjectLock(project.id, async () => {
      const linked: string[] = [];
      try {
        for (const conversationId of source.conversationIds) {
          await this.conversations.link(conversationId, 'project', project.id);
          linked.push(conversationId);
        }
        if (source.task !== null) {
          await this.options.tasks.assignProject({
            taskId: source.task.id,
            projectId: project.id,
            actor: createdBy,
          });
        }
      } catch (error) {
        // 挂载失败就把项目连同已建的关联一起撤掉：一个"升格了但没挂上来源"的项目
        // 与一个正常项目长得一模一样，人只会在几天后发现活动流里什么都没有。
        // 任务归属不必撤——assignProject 抛错时它根本没改成。
        for (const conversationId of linked) {
          await this.conversations
            .unlink(conversationId, 'project', project.id)
            .catch((cleanupError) => this.options.onError?.(cleanupError));
        }
        await this.rollbackProject(project.id);
        throw error;
      }

      await this.options.eventLog.append({
        type: PROJECT_EVENT_TYPES.promoted,
        actor: createdBy,
        projectId: project.id,
        ...(source.task !== null ? { taskId: source.task.id } : {}),
        ...(source.conversationIds[0] !== undefined
          ? { conversationId: source.conversationIds[0] }
          : {}),
        // 幂等键重放时 createProject 会原样返回既有项目，但下面这几步会再跑一遍。
        // 挂载与归属都是幂等的，唯独事件是追加型的——不加这个键就会在项目活动流里
        // 出现两条"由 X 升格而来"，而人看到的是同一件事发生了两次。
        idempotencyKey: `project-promoted:${project.id}:${request.from.type}:${request.from.id}`,
        payload: {
          projectId: project.id,
          name: project.name,
          fromType: request.from.type,
          fromId: request.from.id,
          conversationIds: source.conversationIds,
          taskId: source.task?.id ?? null,
        },
      });
      this.options.onLog?.(
        `${request.from.type === 'task' ? '任务' : '会话'} ${request.from.id} 已升格为项目 ${project.id}`,
      );
      return project;
    });
  }

  /** 解析升格来源，顺带把要挂上的会话都找出来。 */
  private async loadPromotionSource(
    from: PromotionSource,
  ): Promise<{ conversationIds: string[]; task: TaskRecord | null }> {
    if (from.type === 'conversation') {
      const conversation = await this.conversations.require(from.id);
      return { conversationIds: [conversation.id], task: null };
    }
    const task = await this.options.tasks.get(from.id);
    if (task.projectId !== null) {
      throw new CoagentError(
        'conflict',
        `任务 ${task.id} 已经属于项目 ${task.projectId}，不能再升格成一个新项目。`,
        { details: { taskId: task.id, projectId: task.projectId } },
      );
    }
    // 任务原本挂在哪些会话上，那些会话就是这次升格的来源上下文
    const conversationIds = await this.conversations.linkedConversations('task', task.id);
    return { conversationIds, task };
  }

  /** 校验 Leader 存在并返回它的 id；给 null 表示"没有 Leader"，合法。 */
  private async resolveLeader(leaderRef: string | null): Promise<string | null> {
    if (leaderRef === null) return null;
    const agent = await this.options.agents.get(leaderRef);
    return agent.id;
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
    project: ProjectRecord,
    trigger: ProjectTrigger,
    options: { actor: string; note?: string | null },
  ): Promise<ProjectRecord> {
    const to: ProjectStatus = assertProjectTransition(project.status, trigger);
    const updated = await this.projects.transition(project.id, project.status, to);
    if (updated === null) {
      const fresh = await this.projects.require(project.id);
      throw new CoagentError(
        'conflict',
        `项目 ${project.id} 的状态刚刚被改成了 ${fresh.status}，本次 ${trigger} 已放弃。请重新读取项目再试。`,
        { details: { projectId: project.id, expected: project.status, actual: fresh.status, trigger } },
      );
    }

    await this.options.eventLog.append({
      type: PROJECT_EVENT_TYPES.statusChanged,
      actor: options.actor,
      projectId: project.id,
      payload: {
        from: project.status,
        to,
        trigger,
        label: projectTransitionLabel(trigger),
        note: options.note ?? null,
      },
    });

    // 项目空间的死活跟着项目走（24 号票）：不再接活（paused / completed / archived）
    // 就冻结，恢复就解冻。判据复用**现成的** isProjectOpenForWork，不新建谓词——
    // 两个各写一半的谓词迟早会给出不同答案（21 号票设计推演 §4.6）。
    //
    // 同步失败不回滚状态迁移：项目确实已经暂停了。但要如实记错，否则会出现
    // "项目暂停了、空间还活着"，让 21 号票的可达性判定给出过期答案。
    await this.options.spaces
      .syncSubjectStatus({
        subjectType: 'project',
        subjectId: project.id,
        desired: isProjectOpenForWork(to) ? 'active' : 'frozen',
        actor: ACTOR_KERNEL,
        note: `项目${projectTransitionLabel(trigger)}`,
      })
      .catch((error) => this.options.onError?.(error));
    return updated;
  }

  private transitionOf(
    scope: string,
    request: ProjectTransitionRequest,
    pickTrigger: (status: ProjectStatus) => ProjectTrigger,
  ): Promise<ProjectRecord> {
    const actor = request.actor ?? ACTOR_HUMAN;
    return this.withProjectLock(request.projectId, () =>
      this.idempotent(
        scope,
        { callerId: actor, subjectId: request.projectId, key: request.idempotencyKey ?? null },
        async () => {
          const project = await this.projects.require(request.projectId);
          return this.applyTransition(project, pickTrigger(project.status), {
            actor,
            note: request.note ?? null,
          });
        },
      ),
    );
  }

  /**
   * 让项目跑起来：`draft → active`（启动）或 `paused → active`（恢复）。
   *
   * 对外只有一个动词（CLI 的 `project resume`、REST 的 `/resume`），因为对人来说
   * 这就是同一件事；但事件里必须分得清是启动还是恢复，否则项目活动流上
   * "启动了一个新项目"与"把停了三天的项目捡回来"长得一模一样。
   * 挑不到合适触发器的状态（如 completed）会由状态机报 invalid_transition 并
   * 列出当前能做什么。
   */
  activate(request: ProjectTransitionRequest): Promise<ProjectRecord> {
    return this.transitionOf('activate_project', request, (status) =>
      status === 'paused' ? 'resume' : 'activate',
    );
  }

  /** 暂停（SPEC §7 的人类介入原语）。暂停后不再接新任务，见 TaskService 的派单校验。 */
  pause(request: ProjectTransitionRequest): Promise<ProjectRecord> {
    return this.transitionOf('pause_project', request, () => 'pause');
  }

  /**
   * 收工（MCP 的 `close_project`）。
   *
   * 项目里还有没完的任务时**当场报 conflict**，不是发一条通知：收件箱条目要靠
   * 某个动作把它 resolve 掉，而本票没有"处理项目通知"的动作，发了只会永久堆积。
   * 确实要连着未完成任务一起收工的，显式给 `force`——那是人的越权门（SPEC §5）。
   *
   * 闸门数字走 SQL 聚合（{@link ProjectTaskPort.countOpenTasks}）而不是拉列表再数：
   * 列表必然带 limit，任务多起来之后"还剩几个"会静静地停住，而闸门失灵没有任何
   * 症状——只会有一个明明还在跑活的项目被标成"已完成"。
   *
   * 检查与迁移都在**项目串行链内**完成，所以 `close_project` 与 `pause` 之类的
   * 项目操作之间没有窗口。仍有一条窄缝：另一个并发的 `delegate_task` 可能在
   * 计数之后、状态落库之前挤进来。它挤不进第二次——迁移一落库项目就不再
   * `isProjectOpenForWork`，后续派单一律被拒。这条缝要彻底关掉得让派单也去抢项目锁，
   * 代价是每次派单多一次跨域串行，与它防的这一格代价不成比例。
   */
  complete(request: ProjectTransitionRequest & { force?: boolean }): Promise<ProjectRecord> {
    const actor = request.actor ?? ACTOR_HUMAN;
    return this.withProjectLock(request.projectId, () =>
      this.idempotent(
        'close_project',
        { callerId: actor, subjectId: request.projectId, key: request.idempotencyKey ?? null },
        async () => {
          const project = await this.projects.require(request.projectId);
          if (request.force !== true) await this.assertNoOpenTasks(project);
          return this.applyTransition(project, 'complete', {
            actor,
            note: request.note ?? null,
          });
        },
      ),
    );
  }

  /** 项目下还有没收尾的任务就拦下来，并把是哪几个说清楚。 */
  private async assertNoOpenTasks(project: ProjectRecord): Promise<void> {
    const openCount = await this.options.tasks.countOpenTasks(project.id);
    if (openCount === 0) return;
    // 只有在确实要报错时才去拉列表：它只用来把错误信息写具体，不参与判定
    const sample = (await this.options.tasks.list({ projectId: project.id, limit: 200 }))
      .filter((task) => !isTaskSettled(task.status))
      .slice(0, 5);
    throw new CoagentError(
      'conflict',
      `项目「${project.name}」下还有 ${openCount} 个没收尾的任务` +
        `（${sample.map((t) => `${t.id}:${t.status}`).join('、')}${openCount > sample.length ? '…' : ''}），` +
        '不能收工。先把它们验收或撤单；确实要连着一起收工的，由人显式 force。',
      { details: { projectId: project.id, openCount, sampleTaskIds: sample.map((t) => t.id) } },
    );
  }

  /** 归档（终态）。任何未归档状态都能进，理由见 state-machine.ts。 */
  archive(request: ProjectTransitionRequest): Promise<ProjectRecord> {
    return this.transitionOf('archive_project', request, () => 'archive');
  }

  // -------------------------------------------------------------------------
  // 属性
  // -------------------------------------------------------------------------

  /**
   * 换 / 删 Leader（SPEC §4：**换/删 Leader 项目仍在**）。
   *
   * 给 null 就是把 Leader 摘掉，项目状态一动不动——这条性质是规格点名的，
   * 所以它是一次纯属性变更，压根不经过状态机。
   */
  setLeader(input: {
    projectId: string;
    leaderAgentId: string | null;
    actor?: string;
  }): Promise<ProjectRecord> {
    const actor = input.actor ?? ACTOR_HUMAN;
    return this.withProjectLock(input.projectId, async () => {
      const project = await this.projects.require(input.projectId);
      const leaderAgentId = await this.resolveLeader(input.leaderAgentId);
      const updated = await this.projects.updateAttributes(project.id, { leaderAgentId });
      if (updated === null) {
        throw new CoagentError('project_not_found', `找不到项目 "${project.id}"`, {
          details: { projectId: project.id },
        });
      }
      await this.options.eventLog.append({
        type: PROJECT_EVENT_TYPES.leaderChanged,
        actor,
        projectId: project.id,
        ...(leaderAgentId !== null ? { agentId: leaderAgentId } : {}),
        payload: { from: project.leaderAgentId, to: leaderAgentId },
      });
      // 新 Leader 进项目空间。**旧 Leader 不移除**：成员身份只是可见性与通信能力，
      // 换掉 Leader 不等于把它从项目里赶出去（SPEC §4：换/删 Leader 项目仍在）。
      // 真要清人是一次独立的、有审计的动作（`coagent space remove`）。
      if (leaderAgentId !== null) {
        await this.options.spaces
          .addMemberByKernel({
            subjectType: 'project',
            subjectId: project.id,
            member: { type: 'agent', id: leaderAgentId },
            reason: '被指定为项目 Leader',
          })
          .catch((error) => this.options.onError?.(error));
      }
      return updated;
    });
  }

  /**
   * 改属性：goal / strict / plan.md 路径。
   *
   * 没传的字段一律不动（不是"清空"）：把"没传"当成"清空"会让一次改 goal 的调用
   * 顺手把 plan.md 路径抹掉，而那不会有任何报错。要清空请显式传 null。
   */
  update(input: {
    projectId: string;
    goal?: string | null;
    strict?: boolean;
    planPath?: string | null;
    actor?: string;
  }): Promise<ProjectRecord> {
    const actor = input.actor ?? ACTOR_HUMAN;
    // 两个写入点同一条判据（create 那边同款调用）：只堵一处，另一处就是那条
    // 静默失效的路——而 PATCH 恰恰是非 CLI 客户端唯一的挂 plan.md 的入口。
    ProjectService.assertAbsolutePlanPath(input.planPath);
    return this.withProjectLock(input.projectId, async () => {
      const project = await this.projects.require(input.projectId);
      const patch = {
        ...(input.goal !== undefined ? { goal: input.goal } : {}),
        ...(input.strict !== undefined ? { strict: input.strict } : {}),
        ...(input.planPath !== undefined ? { planPath: input.planPath } : {}),
      };
      const changed = Object.keys(patch);
      if (changed.length === 0) return project;

      const updated = await this.projects.updateAttributes(project.id, patch);
      if (updated === null) {
        throw new CoagentError('project_not_found', `找不到项目 "${project.id}"`, {
          details: { projectId: project.id },
        });
      }
      await this.options.eventLog.append({
        type: PROJECT_EVENT_TYPES.updated,
        actor,
        projectId: project.id,
        payload: {
          changed,
          goal: updated.goal,
          strict: updated.strict,
          planPath: updated.planPath,
        },
      });
      return updated;
    });
  }
}

