import { CoagentError } from '../../shared/errors.js';
import { ID_PREFIX, newId, parseTargetRef } from '../../shared/ids.js';
import { ConversationStore, type ConversationRecord } from '../conversations/store.js';
import type { Queryable } from '../db/queryable.js';
import type { EventLog } from '../events/event-log.js';
import {
  fingerprint,
  IdempotencyGuard,
  SerialChains,
  type IdempotencyScope,
} from '../events/idempotency.js';
import { ACTOR_HUMAN, ACTOR_KERNEL, agentIdOfActor, isHumanActor } from '../events/types.js';
// 会话事件类型现居 tasks/events.ts（历史原因：Conversation 的物化链条由任务域实现）。
// 只取常量、无运行时依赖，不构成循环。
import { CONVERSATION_EVENT_TYPES } from '../tasks/events.js';
import { SPACE_EVENT_TYPES } from './events.js';
import { decideReachability, type Reachability } from './reachability.js';
import { SpaceStore } from './store.js';
import {
  actorToMember,
  assertSpaceTransition,
  formatMemberRef,
  isSpaceDeliverable,
  memberEditPolicy,
  spaceStatusPolicy,
  spaceTransitionLabel,
  subjectTypeOfKind,
  type SpaceKind,
  type SpaceMemberRef,
  type SpaceOrigin,
  type SpaceStatus,
  type SpaceSubjectType,
  type SpaceTrigger,
} from './state-machine.js';
import type {
  ListMembersPage,
  ListSpacesFilter,
  MemberCursor,
  SpaceAgentLookup,
  SpaceMemberRecord,
  SpaceRecord,
} from './types.js';
import type { TeamAssetLookup } from '../teams/types.js';

/**
 * 协作空间领域服务（24 号票；SPEC §4、§5、§7）。
 *
 * ## 它是成员关系的唯一权威写入口
 *
 * 人的编排面（CLI / REST）、Agent 的编排面（MCP 工具）、内核自动维护的空间
 * （任务线程、项目空间、人机频道）——**三条路写的是同一张成员表**，
 * 由本服务统一向下同步到派生投影。这正是用户定案第 7 条那个分层的用处。
 *
 * ## 单向同步，严禁反向
 *
 * 产品层成员关系是权威；`conversations.participants`（底层 allowlist）与
 * `conversations.agent_session_ids`（运行时会话）是它的**派生投影**。
 * 所以 {@link ConversationStore} 里已经没有"设置 participants"这个公开入口了——
 * 唯一的写者是 {@link CollaborationSpaceService.syncProjections}。
 *
 * 反向入口会立刻造出第二个权威，而那正是 AgentTeams 漂移的根因：一条推导规则
 * （peerMentions 自动加同队 Worker）与一张配置名单（groupAllowFrom）并存，
 * 文档描述其中一个、代码执行另一个，且不报错。
 *
 * ## 空间 = 一条线程 + 一张成员表，所以两者只能一起诞生
 *
 * {@link CollaborationSpaceService.createConversationSpace} 同时建 conversation 行
 * 与 space 行。做成两个调用的话，"建了会话忘了建空间"就是一种可能状态，
 * 而它的症状是那条会话上谁都收不到消息——与"对面还没回"长得一模一样。
 *
 * ## 事件顺序
 *
 * 每个空间一条串行链（{@link withSpaceLock}），与任务域的 per-任务链、项目域的
 * per-项目链、Agent 域的 per-Agent 链刻意分开。合成一条全局链会让一个慢空间把
 * 整个 Workspace 堵住；不串行化则成员变动的 seq 顺序会与真实顺序不符。
 */

export interface SpaceServiceOptions {
  db: Queryable;
  eventLog: EventLog;
  /** 只用来确认成员 Agent 存在；空间域碰不到 Agent 的任何状态 */
  agents: SpaceAgentLookup;
  /**
   * 只用来确认 `team:<name>` 这个团队真的存在（05 号票把 team 成员档接活）。
   *
   * **必填**，与 agents 同款理由：可选的话，忘了注入就得在"收下一个没校验的
   * 团队成员"和"继续报尚未实现"之间选一个，两条都是静默的错。
   */
  teams: TeamAssetLookup;
  onLog?: (message: string) => void;
  onError?: (error: unknown) => void;
}

/** 空间详情：给 `coagent space show`、GUI 的空间视图（16-18 号票）用。 */
export interface SpaceDetail {
  space: SpaceRecord;
  /** 第一页成员（keyset）。走完要靠 nextCursor 继续问，不是"这就是全部" */
  members: SpaceMemberRecord[];
  nextCursor: MemberCursor | null;
  /** **SQL 聚合**得来的真数，不是 members.length */
  memberCount: number;
}

export interface CreateSpaceRequest {
  title: string;
  /** human / agent:<id> */
  createdBy?: string;
  /**
   * 谁开的。不给则按 createdBy 推定（人 → human，Agent → agent）。
   * 内核自动开的空间必须显式传 `kernel`——推定成 human 会让审计说谎。
   */
  origin?: SpaceOrigin;
  /**
   * 初始成员。不给则只有创建者自己。
   *
   * 创建者恒为成员：一个自己都不在里面的空间没法用它说话，而"建完发现自己进不去"
   * 是纯粹的摩擦。
   */
  members?: readonly SpaceMemberRef[];
  /**
   * 客户端幂等键（SPEC §10：全员幂等）。
   *
   * 空间名不唯一（两个"后端小队"合法），所以重试一次超时的 create_space 会
   * 建出第二个一模一样的空间——**而且没有任何报错**。这正是幂等键要防的那类失败。
   */
  idempotencyKey?: string | null;
}

export class CollaborationSpaceService {
  private readonly spaces: SpaceStore;
  private readonly conversations: ConversationStore;
  private readonly chains = new SerialChains();
  private readonly idempotency: IdempotencyGuard;

  constructor(private readonly options: SpaceServiceOptions) {
    this.spaces = new SpaceStore(options.db);
    this.conversations = new ConversationStore(options.db);
    this.idempotency = new IdempotencyGuard(options.eventLog);
  }

  private withSpaceLock<T>(spaceId: string, fn: () => Promise<T>): Promise<T> {
    return this.chains.run(`space:${spaceId}`, fn);
  }

  // -------------------------------------------------------------------------
  // 查询
  // -------------------------------------------------------------------------

  get(spaceId: string): Promise<SpaceRecord> {
    return this.spaces.require(spaceId);
  }

  /**
   * 按引用解析：空间 id（`spc_…` / `space:spc_…`），或它锚定的对象
   * （`conversation:cnv_…` / `task:tsk_…` / `project:prj_…`）。
   *
   * 收 subject 形态是刚需：人手上最可能有的是刚 `coagent do` 打出来的会话 id，
   * 而 Agent 手上最可能有的是任务 id。逼调用方先查一次空间 id 只是纯摩擦。
   */
  async resolve(ref: string): Promise<SpaceRecord> {
    const trimmed = ref.trim();
    if (trimmed === '') {
      throw new CoagentError('invalid_request', '协作空间引用不能为空。');
    }
    if (trimmed.startsWith(`${ID_PREFIX.space}_`)) return this.spaces.require(trimmed);
    if (!trimmed.includes(':')) {
      throw new CoagentError(
        'invalid_request',
        `认不出协作空间引用 "${ref}"。可用形态：spc_…、space:spc_…、` +
          'conversation:cnv_…、task:tsk_…、project:prj_…。',
        { details: { ref } },
      );
    }
    const target = parseTargetRef(trimmed);
    if (target.type === 'space') return this.spaces.require(target.id);
    if (target.type === 'conversation' || target.type === 'task' || target.type === 'project') {
      return this.spaces.requireBySubject(target.type as SpaceSubjectType, target.id);
    }
    throw new CoagentError(
      'invalid_request',
      `${target.type} 类型的对象没有协作空间。空间锚定在会话、项目、任务上。`,
      { details: { ref, type: target.type } },
    );
  }

  /** subject 的空间。subject 存在而空间不存在是数据不一致，会吵闹地失败。 */
  requireForSubject(subjectType: SpaceSubjectType, subjectId: string): Promise<SpaceRecord> {
    return this.spaces.requireBySubject(subjectType, subjectId);
  }

  async list(filter: ListSpacesFilter = {}): Promise<SpaceRecord[]> {
    const { member, ...rest } = filter;
    return this.spaces.list({
      ...rest,
      ...(member !== undefined ? { members: await this.identitiesOf(member) } : {}),
    });
  }

  /**
   * 一个参与者在成员表里可能以哪些身份出现（05 号票）。
   *
   * - `human` / `team` → 就它自己一种。
   * - **`agent` → 它自己 + 它所属团队**。人可以把整个团队拉进一个空间
   *   （用户定案原文：「随时添加、移除 Agent 或 Team」），那一行写的是 `team:<name>`，
   *   而投递时问的是某个具体 Agent 可不可达。不展开的话，"把整个团队拉进来"
   *   就成了一个加得进去、却对投递毫无作用的动作——本项目明令禁止的
   *   "设了没生效且不报错"。
   *
   * 展开放在服务层而不是 store：只有这一层认识 Agent 的团队归属。
   */
  private async identitiesOf(member: SpaceMemberRef): Promise<SpaceMemberRef[]> {
    const canonical = await this.resolveMemberForQuery(member);
    if (canonical.type !== 'agent') return [canonical];
    const agent = await this.options.agents.get(canonical.id);
    const teamId = agent.teamId?.trim();
    return teamId ? [canonical, { type: 'team', id: teamId }] : [canonical];
  }

  /**
   * 查询侧的规范身份集合。线程历史门禁也必须复用这一条规则，否则一个 Agent
   * 通过 `team:<name>` 进入空间时能收消息，team 成员行移除后却会被历史拒之门外。
   *
   * 团队历史的 v1 口径是 Agent 记录上的 `teamId`：实例化后的 Agent 归属稳定，
   * 团队模板文件后来增删成员不会追溯改写既有 Agent 记录。
   */
  identitiesForMember(member: SpaceMemberRef): Promise<SpaceMemberRef[]> {
    return this.identitiesOf(member);
  }

  /** 成员枚举，keyset 分页。**没有"取全部"的对外接口**——理由见 SpaceStore 类注释。 */
  listMembers(
    spaceId: string,
    options: { after?: MemberCursor; limit?: number } = {},
  ): Promise<ListMembersPage> {
    return this.spaces.listMembers(spaceId, options);
  }

  countMembers(spaceId: string): Promise<number> {
    return this.spaces.countMembers(spaceId);
  }

  async detail(ref: string, memberLimit = 200): Promise<SpaceDetail> {
    const space = await this.resolve(ref);
    const page = await this.spaces.listMembers(space.id, { limit: memberLimit });
    // 计数走 SQL 聚合，**不是**数上面那一页：成员超过一页之后，"这个空间有几个人"
    // 会静静地停在页大小上不动，而且看不出它在说谎（提交 b432014 的纪律）。
    const memberCount = await this.spaces.countMembers(space.id);
    return { space, members: page.members, nextCursor: page.nextCursor, memberCount };
  }

  async summary(): Promise<{ total: number; byStatus: Record<string, number> }> {
    const byStatus = await this.spaces.countByStatus();
    const total = Object.values(byStatus).reduce((sum, count) => sum + count, 0);
    return { total, byStatus };
  }

  /**
   * 这个成员在哪些空间里。Agent 的 `list_spaces`、GUI 的空间视图、
   * 以及动态层提示词的"你所在的频道"都用它。
   *
   * 一个 Agent 因为**所属团队**被整个拉进来而在里面的空间同样会列出来
   * （见 {@link identitiesOf}）。
   */
  spacesForMember(
    member: SpaceMemberRef,
    options: { status?: SpaceStatus; limit?: number; afterId?: string } = {},
  ): Promise<SpaceRecord[]> {
    return this.list({ member, ...options });
  }

  // -------------------------------------------------------------------------
  // 可达性（21 号票的入口）
  // -------------------------------------------------------------------------

  /**
   * 发件人与收件人是否共处同一个未冻结的空间。
   *
   * 这是 21 号票**唯一**该问的可达性问题：它不再自己判"任务两端点 + 同活动项目"，
   * 那三段推导正是"三套互不一致的成员模型"的产物。
   *
   * 判定本身是纯函数（{@link decideReachability}），本方法只负责把事实查出来——
   * 于是 21 号票的 TTL / 预算 / 熔断三段可以对着纯函数写单测，不必连着数据库。
   */
  async reachabilityBetween(input: {
    from: SpaceMemberRef;
    to: SpaceMemberRef;
  }): Promise<Reachability> {
    // 先把引用收敛成规范 id（名称也收，SPEC §13）。不收敛的话，`agent:alice` 会拿
    // 名字去查一张存 id 的成员表——查不到，然后**答一句错的**"你们不共处任何空间"。
    // 运行时观察抓到过这条：比报错更糟的是静默的错误答案。
    // 收敛失败（Agent 不存在）就抛 agent_not_found：问一个不存在的人可不可达，
    // 正确的回答是"没这个人"，不是"不可达"。
    const from = await this.resolveMemberForQuery(input.from);
    const to = await this.resolveMemberForQuery(input.to);
    // 两边都展开成身份集合：一个 Agent 可能是因为整个团队被拉进来才在这个空间里
    const sharedSpaces = await this.spaces.sharedSpaces(
      await this.identitiesOf(from),
      await this.identitiesOf(to),
    );
    return decideReachability({ from, to, sharedSpaces });
  }

  /** actor 形态的便利重载：`agent:agt_1` / `human`。 */
  reachabilityBetweenActors(fromActor: string, toActor: string): Promise<Reachability> {
    return this.reachabilityBetween({
      from: actorToMember(fromActor),
      to: actorToMember(toActor),
    });
  }

  /**
   * 这个空间此刻的**收件人 Agent 全集**（05 号票）。
   *
   * 成员表里的 `agent:<id>` 直接算，`team:<name>` **展开成它此刻的成员 Agent**。
   * 投递路径（人机频道、任务线程）问的就是它。
   *
   * ## 为什么在投递那一刻展开，而不是加成员时固化
   *
   * 固化的话，一个后来才被实例化进这个团队的 Agent 会安静地收不到这个空间的
   * 任何消息——而人明明看到"整个团队都在里面"。这正是本项目要根除的那类漂移：
   * 派生态与权威不一致，且不报错。
   *
   * 成员枚举走 {@link SpaceStore.allMembers}（keyset 走到底，**没有截断**）：
   * 拿一页当全部会让超出一页的成员安静地收不到消息（提交 b432014 的纪律）。
   */
  async agentMembersOf(spaceId: string): Promise<string[]> {
    const members = await this.spaces.allMembers(spaceId);
    const ids = new Set<string>();
    for (const member of members) {
      if (member.type === 'agent') ids.add(member.id);
    }
    for (const member of members) {
      if (member.type !== 'team') continue;
      // **不吞异常**：这里查的是 agents 表（团队归属是列上的值），不读团队目录，
      // 所以"团队目录被人删了"根本走不到这条路——它只会返回零行。
      // 真会抛的是数据库故障，而把它吞成"这个团队此刻没人"的后果是：
      // 消息一条都投不出去、没有任何报错、`syncProjections` 紧接着还会把这些
      // Agent 的会话存档指针一起剪掉。宁可吵闹地失败。
      const agents = await this.options.agents.list({ teamId: member.id });
      for (const agent of agents) ids.add(agent.id);
    }
    return [...ids];
  }

  /** 这个空间此刻能不能投递。冻结后不可投递、历史可读（票上第 10 条）。 */
  async assertDeliverable(space: SpaceRecord): Promise<void> {
    if (isSpaceDeliverable(space.status)) return;
    throw new CoagentError(
      'conflict',
      `协作空间「${space.title}」（${space.id}）已冻结，不再投递消息。` +
        (space.kind === 'task_thread'
          ? '任务已收尾——要继续这件事请新派一个任务。'
          : space.kind === 'project'
            ? '项目已暂停或收工——先 `coagent project resume` 让它跑起来。'
            : '要继续沟通请先 `coagent space unfreeze` 解冻，或另开一个空间。'),
      { details: { spaceId: space.id, kind: space.kind, status: space.status } },
    );
  }

  // -------------------------------------------------------------------------
  // 创建：三种来源，一个实现
  // -------------------------------------------------------------------------

  /**
   * 建一个会话空间：**同时**建 conversation 行与 space 行。
   *
   * 人的 `coagent space create`、Agent 的 MCP `create_space`、内核为 `coagent do`
   * 开的人机频道，走的都是这一个方法——区别只在 `origin` 与初始成员。
   * 三面各写一套的话，"建会话要不要同时开空间""创建者算不算成员"这类细节
   * 会在三处慢慢分叉（SPEC §4 明写 GUI/CLI/MCP 不得各自维护创建逻辑）。
   *
   * 失败**不留半个东西**：space 那一步失败就把 conversation 行删掉。补偿式回滚而
   * 不是数据库事务——事件日志的追加不受调用方事务保护（与 delegate / createProject 同款）。
   */
  createConversationSpace(
    request: CreateSpaceRequest,
  ): Promise<{ conversation: ConversationRecord; space: SpaceRecord }> {
    if (!request.idempotencyKey) return this.doCreateConversationSpace(request);

    // 幂等作用域的"主体"：标题 + 成员名单的内容指纹。空间还不存在，主体只能取
    // 内容；光取标题不够——同一个调用方用同一个键建两个不同的小队时，第二个会被
    // 静默回放成第一个（与 delegate / create_project 的作用域设计同一个理由）。
    const createdBy = request.createdBy ?? ACTOR_HUMAN;
    const scope: IdempotencyScope = {
      callerId: createdBy,
      subjectId: fingerprint(
        request.title,
        ...(request.members ?? []).map((m) => formatMemberRef(m)).sort(),
      ),
      key: request.idempotencyKey,
    };
    // 串行化理由同 delegate：idempotent 是"先查再做再记"，两个并发的同键调用
    // 会双双查不到既有记录，各建一个空间。
    return this.chains.run(`create-space:${scope.callerId}:${scope.subjectId}:${scope.key}`, () =>
      this.idempotency.run('create_space', scope, () => this.doCreateConversationSpace(request)),
    );
  }

  private async doCreateConversationSpace(
    request: CreateSpaceRequest,
  ): Promise<{ conversation: ConversationRecord; space: SpaceRecord }> {
    const createdBy = request.createdBy ?? ACTOR_HUMAN;
    const title = request.title.trim();
    if (title === '') {
      throw new CoagentError('invalid_request', '协作空间的名字不能为空。');
    }
    const members = await this.resolveInitialMembers(createdBy, request.members);

    const conversation = await this.conversations.createForSpaceService({
      id: newId('conversation'),
      title,
      createdBy,
    });
    try {
      await this.options.eventLog.append({
        type: CONVERSATION_EVENT_TYPES.created,
        actor: createdBy,
        conversationId: conversation.id,
        payload: { title: conversation.title, participants: members.map(formatMemberRef) },
      });
      const space = await this.openSpaceForSubject({
        kind: 'conversation',
        subjectId: conversation.id,
        title,
        createdBy,
        origin: request.origin ?? originForActor(createdBy),
        status: 'active',
        members,
      });
      // participants 是派生投影，这一刻才被写出来。会话行刚建出来时它是空的——
      // 那是有意的：成员表还没写，投影就不该先有内容。
      return { conversation: await this.conversations.require(conversation.id), space };
    } catch (error) {
      // 一条建出来了却没有空间的会话，谁都收不到它的消息，而人只会看到
      // "Manager 没理我"。留下它比报错更难解释。
      await this.conversations
        .hardDeleteForRollback(conversation.id)
        .catch((cleanupError) => this.options.onError?.(cleanupError));
      throw error;
    }
  }

  /**
   * 项目空间（08 号票的项目域调它）。
   *
   * 成员 = 建项目的人/Agent + Leader（如果指定了）。
   *
   * **刻意不按 `agent.project_id` 反查**：那正是本票要根除的第三套推导规则。
   * 成员一律显式——这也正合用户定案的重点（「人可以把不同 agent 拉进来，自己组建
   * 一套 agent 团队」），归属项目与"能跟谁说话"本来就该解耦，否则人就没法跨项目组队。
   */
  openProjectSpace(input: {
    projectId: string;
    title: string;
    createdBy: string;
    leaderAgentId?: string | null;
    /** 项目当前是否还接活（isProjectOpenForWork）；false 则空间直接落在 frozen */
    openForWork?: boolean;
  }): Promise<SpaceRecord> {
    const members: SpaceMemberRef[] = [];
    const creator = memberOfActorOrNull(input.createdBy);
    if (creator !== null) members.push(creator);
    if (input.leaderAgentId) members.push({ type: 'agent', id: input.leaderAgentId });
    return this.openSpaceForSubject({
      kind: 'project',
      subjectId: input.projectId,
      title: input.title,
      createdBy: input.createdBy,
      origin: 'kernel',
      status: input.openForWork === false ? 'frozen' : 'active',
      members,
    });
  }

  /**
   * 任务线程空间（票上第 4 条：任务创建时自动开空间，成员 = 派单方 + 承接方，
   * **由内核写进成员表而非查询时现算**）。
   *
   * 写进表而不是现算是本票的核心：现算就意味着成员模型又多了一套，而"查询路径
   * 只有一条"这条性质一旦破了，可达性判定立刻退回三段特判。
   */
  openTaskThreadSpace(input: {
    taskId: string;
    title: string;
    delegatedBy: string;
    assigneeAgentId: string | null;
  }): Promise<SpaceRecord> {
    const members: SpaceMemberRef[] = [];
    const delegator = memberOfActorOrNull(input.delegatedBy);
    if (delegator !== null) members.push(delegator);
    if (input.assigneeAgentId) members.push({ type: 'agent', id: input.assigneeAgentId });
    return this.openSpaceForSubject({
      kind: 'task_thread',
      subjectId: input.taskId,
      title: input.title,
      createdBy: input.delegatedBy,
      origin: 'kernel',
      status: 'active',
      members,
    });
  }

  /** 三种来源共用的建表 + 写成员 + 记事件 + 同步投影。 */
  private async openSpaceForSubject(input: {
    kind: SpaceKind;
    subjectId: string;
    title: string;
    createdBy: string;
    origin: SpaceOrigin;
    status: SpaceStatus;
    members: readonly SpaceMemberRef[];
  }): Promise<SpaceRecord> {
    const space = await this.spaces.create({
      id: newId('space'),
      title: input.title,
      kind: input.kind,
      origin: input.origin,
      status: input.status,
      createdBy: input.createdBy,
      subjectType: subjectTypeOfKind(input.kind),
      subjectId: input.subjectId,
    });
    try {
      for (const member of input.members) {
        // 建空间那一刻的成员由内核写入（addedBy = 发起者），此后才走分权校验。
        // 创建入参已经过 resolveInitialMembers / 调用方校验，这里不再重复判权——
        // 重复判会让"人建一个自己不在里面的空间"这种合法用法被自己的规则挡住。
        await this.spaces.addMember(space.id, member, input.createdBy);
      }
      await this.options.eventLog.append({
        type: SPACE_EVENT_TYPES.created,
        actor: input.createdBy,
        ...this.correlationOf(space),
        payload: {
          spaceId: space.id,
          title: space.title,
          kind: space.kind,
          origin: space.origin,
          status: space.status,
          subjectType: space.subjectType,
          subjectId: space.subjectId,
          members: input.members.map(formatMemberRef),
        },
      });
      await this.syncProjections(space, input.createdBy);
      this.options.onLog?.(
        `协作空间 ${space.id}（${space.title}）已开，成员 ${input.members.length} 位`,
      );
      return space;
    } catch (error) {
      await this.spaces
        .hardDeleteForRollback(space.id)
        .catch((cleanupError) => this.options.onError?.(cleanupError));
      throw error;
    }
  }

  /**
   * 物理删除一个空间。**仅供别的域的创建链条失败时回滚**。
   *
   * 正常业务里空间只冻结、不消失（事件日志是永久的，可见范围也该可追溯）。
   * 起这个刺眼的名字并放在服务层而不是让调用方直接摸 store，是为了让"谁会删空间"
   * 在代码搜索里一眼可见——目前只有 `TaskService.doDelegate` 的补偿栈。
   */
  hardDeleteSpaceForRollback(spaceId: string): Promise<void> {
    return this.spaces.hardDeleteForRollback(spaceId);
  }

  /**
   * 按 subject 回滚空间。**仅供项目域的创建链条失败时补偿**：项目行被删掉时，
   * 它的空间若留下来就是一个锚定在空气上的孤儿——requireBySubject 会把它当成
   * 数据不一致炸出来，而那个报错指向的是错误的根因。
   * subject 没有空间时是空操作（空间那一步可能还没走到）。
   */
  async hardDeleteSpaceForSubjectRollback(
    subjectType: SpaceSubjectType,
    subjectId: string,
  ): Promise<void> {
    const space = await this.spaces.findBySubject(subjectType, subjectId);
    if (space !== null) await this.spaces.hardDeleteForRollback(space.id);
  }

  // -------------------------------------------------------------------------
  // 成员增删（人与 Agent 两套编排入口写同一张表）
  // -------------------------------------------------------------------------

  /**
   * 加一个成员。
   *
   * 分权规则见 {@link memberEditPolicy} 与 {@link assertMayEditMembers}：
   * - 任务线程的成员是推导的，**任何手工修改都报错**；
   * - 人机频道与人建的空间只有人能改；
   * - Agent 自己建的空间与项目空间，成员 Agent 也能改，但**只能拉它已经能达到的人**。
   *
   * **成员身份不授予派活能力**：加进来只意味着能通信。派活是 `delegate_task` 的事，
   * 而 `delegate_task` 压根不检查空间成员（见 test/integration/space-service.test.ts
   * 里锁死这一条的用例）。
   */
  addMember(input: {
    spaceRef: string;
    member: SpaceMemberRef;
    actor: string;
    /** 附注，进事件流 */
    note?: string | null;
    /**
     * 客户端幂等键（SPEC §10：全员幂等）。
     *
     * "加一个本来就在里面的成员"本身无害，但重试不是永远无害：第一次成功后
     * 成员可能已被别人移走，裸重试会把它**又加回来**——工具报成功、事件流里
     * 却凭空多了一条 memberAdded。幂等键让"重试同一次调用"回放首次结果，
     * 副作用一次都不会重做。
     */
    idempotencyKey?: string | null;
  }): Promise<{ space: SpaceRecord; member: SpaceMemberRef; added: boolean; memberCount: number }> {
    if (!input.idempotencyKey) return this.doAddMember(input);

    // 幂等作用域的"主体"：空间引用 + 成员的内容指纹（与 create_space / delegate
    // 同一个理由——同键重试仍命中，"同键但拉了另一个人"不会被静默回放成上一次）。
    const scope: IdempotencyScope = {
      callerId: input.actor,
      subjectId: fingerprint(input.spaceRef, input.member.type, input.member.id),
      key: input.idempotencyKey,
    };
    // 串行化理由同 delegate：idempotent 是"先查再做再记"，两个并发的同键调用
    // 会双双查不到既有记录，各加一次成员、各记一条事件。
    return this.chains.run(`add-space-member:${scope.callerId}:${scope.subjectId}:${scope.key}`, () =>
      this.idempotency.run('add_space_member', scope, () => this.doAddMember(input)),
    );
  }

  private async doAddMember(input: {
    spaceRef: string;
    member: SpaceMemberRef;
    actor: string;
    note?: string | null;
  }): Promise<{ space: SpaceRecord; member: SpaceMemberRef; added: boolean; memberCount: number }> {
    const space = await this.resolve(input.spaceRef);
    return this.withSpaceLock(space.id, async () => {
      const fresh = await this.spaces.require(space.id);
      await this.assertMayEditMembers(fresh, input.actor, '增删成员');
      const member = await this.validateMember(input.member);
      const callerAgentId = agentIdOfActor(input.actor);
      if (callerAgentId !== null) await this.assertAgentMayPullIn(callerAgentId, member);

      const added = await this.spaces.addMember(fresh.id, member, input.actor);
      const memberCount = await this.spaces.countMembers(fresh.id);
      if (!added) return { space: fresh, member, added: false, memberCount };

      await this.options.eventLog.append({
        type: SPACE_EVENT_TYPES.memberAdded,
        actor: input.actor,
        ...this.correlationOf(fresh),
        ...(member.type === 'agent' ? { agentId: member.id } : {}),
        payload: {
          spaceId: fresh.id,
          spaceTitle: fresh.title,
          member: formatMemberRef(member),
          memberType: member.type,
          // 审计：人加的与 Agent 加的在事后排查时意义完全不同（票上第 11 条）
          addedBy: input.actor,
          note: input.note ?? null,
          memberCount,
        },
      });
      await this.syncProjections(fresh, input.actor);
      return { space: fresh, member, added: true, memberCount };
    });
  }

  /**
   * 内核驱动的加成员：**权威事实的同步，不是"某人在编辑成员"**。
   *
   * 目前唯一的调用方是项目域换 Leader（08 号票）——新 Leader 理应看得见它要带的项目。
   * 它跳过两道闸门，各有理由：
   * - **分权**：发起者是内核，不是人也不是 Agent，`memberEditPolicy` 那张表管不到它；
   * - **冻结**：一个暂停中的项目照样可以换 Leader（SPEC §4：换/删 Leader 项目仍在），
   *   而"因为空间冻结了所以新 Leader 没进成员表"是典型的静默失效。
   *
   * 唯一不跳的是 `derived`：任务线程的成员只由 {@link openTaskThreadSpace} 写一次，
   * 别处再动就意味着又有了第二个写者。
   */
  async addMemberByKernel(input: {
    subjectType: SpaceSubjectType;
    subjectId: string;
    member: SpaceMemberRef;
    reason: string;
  }): Promise<boolean> {
    const space = await this.spaces.requireBySubject(input.subjectType, input.subjectId);
    if (memberEditPolicy(space) === 'derived') {
      throw new CoagentError(
        'conflict',
        `协作空间「${space.title}」的成员由创建时一次性写入（${space.kind}），不接受后续同步写入。`,
        { details: { spaceId: space.id, kind: space.kind } },
      );
    }
    return this.withSpaceLock(space.id, async () => {
      const member = await this.validateMember(input.member);
      const added = await this.spaces.addMember(space.id, member, ACTOR_KERNEL);
      if (!added) return false;
      const memberCount = await this.spaces.countMembers(space.id);
      await this.options.eventLog.append({
        type: SPACE_EVENT_TYPES.memberAdded,
        actor: ACTOR_KERNEL,
        ...this.correlationOf(space),
        ...(member.type === 'agent' ? { agentId: member.id } : {}),
        payload: {
          spaceId: space.id,
          spaceTitle: space.title,
          member: formatMemberRef(member),
          memberType: member.type,
          addedBy: ACTOR_KERNEL,
          note: input.reason,
          memberCount,
        },
      });
      await this.syncProjections(space, ACTOR_KERNEL);
      return true;
    });
  }

  /**
   * 任务从 unassigned 首次进入 assigned 时，把执行者写入 derived task_thread。
   * 返回 false 表示该 Agent 已因派单方身份在成员表里，调用方回滚时不得误删它。
   */
  async attachTaskAssignee(input: {
    taskId: string;
    agentId: string;
    reason: string;
  }): Promise<boolean> {
    const space = await this.spaces.requireBySubject('task', input.taskId);
    if (space.kind !== 'task_thread') {
      throw new CoagentError('conflict', `任务 ${input.taskId} 的协作空间不是 task_thread`, {
        details: { taskId: input.taskId, spaceId: space.id, kind: space.kind },
      });
    }
    return this.withSpaceLock(space.id, async () => {
      const member = await this.validateMember({ type: 'agent', id: input.agentId });
      const added = await this.spaces.addMember(space.id, member, ACTOR_KERNEL);
      if (!added) return false;
      try {
        const memberCount = await this.spaces.countMembers(space.id);
        await this.options.eventLog.append({
          type: SPACE_EVENT_TYPES.memberAdded,
          actor: ACTOR_KERNEL,
          ...this.correlationOf(space),
          agentId: member.id,
          payload: {
            spaceId: space.id,
            spaceTitle: space.title,
            member: formatMemberRef(member),
            memberType: member.type,
            addedBy: ACTOR_KERNEL,
            note: input.reason,
            memberCount,
          },
        });
        await this.syncProjections(space, ACTOR_KERNEL);
        return true;
      } catch (error) {
        try {
          await this.spaces.removeMember(space.id, member);
        } catch (rollbackError) {
          let memberStillPresent: boolean | null = null;
          let verificationError: unknown = null;
          try {
            memberStillPresent = (await this.spaces.findMember(space.id, member)) !== null;
          } catch (verifyError) {
            verificationError = verifyError;
          }
          const primary = error instanceof Error ? error.message : String(error);
          const compensation =
            rollbackError instanceof Error ? rollbackError.message : String(rollbackError);
          throw new CoagentError(
            'internal',
            `任务 ${input.taskId} 的执行者成员同步失败，且新成员清理也失败：` +
              `${primary}；补偿：${compensation}` +
              (verificationError === null
                ? ''
                : `；成员现状复核也失败：${
                    verificationError instanceof Error
                      ? verificationError.message
                      : String(verificationError)
                  }`),
            {
              details: {
                taskId: input.taskId,
                spaceId: space.id,
                agentId: member.id,
                primaryError: primary,
                compensationError: compensation,
                memberState:
                  memberStillPresent === null
                    ? 'unknown'
                    : memberStillPresent
                      ? 'present'
                      : 'absent',
                ...(memberStillPresent !== false
                  ? { retainedAssigneeAgentId: member.id }
                  : {}),
                ...(verificationError === null
                  ? {}
                  : {
                      verificationError:
                        verificationError instanceof Error
                          ? verificationError.message
                          : String(verificationError),
                    }),
              },
              cause: rollbackError,
            },
          );
        }
        throw error;
      }
    });
  }

  /** 仅供 TaskService 的 assign 补偿路径使用；普通调用方仍不能编辑 derived 成员。 */
  async detachTaskAssigneeForRollback(input: {
    taskId: string;
    agentId: string;
    reason: string;
  }): Promise<void> {
    const space = await this.spaces.requireBySubject('task', input.taskId);
    if (space.kind !== 'task_thread') {
      throw new CoagentError('conflict', `任务 ${input.taskId} 的协作空间不是 task_thread`, {
        details: { taskId: input.taskId, spaceId: space.id, kind: space.kind },
      });
    }
    await this.withSpaceLock(space.id, async () => {
      const member: SpaceMemberRef = { type: 'agent', id: input.agentId };
      const removed = await this.spaces.removeMember(space.id, member);
      if (!removed) return;
      try {
        const memberCount = await this.spaces.countMembers(space.id);
        await this.options.eventLog.append({
          type: SPACE_EVENT_TYPES.memberRemoved,
          actor: ACTOR_KERNEL,
          ...this.correlationOf(space),
          agentId: member.id,
          payload: {
            spaceId: space.id,
            spaceTitle: space.title,
            member: formatMemberRef(member),
            memberType: member.type,
            removedBy: ACTOR_KERNEL,
            note: input.reason,
            memberCount,
          },
        });
        await this.syncProjections(space, ACTOR_KERNEL);
      } catch (error) {
        try {
          await this.spaces.addMember(space.id, member, ACTOR_KERNEL);
          await this.syncProjections(space, ACTOR_KERNEL);
        } catch (rollbackError) {
          throw new CoagentError(
            'internal',
            `任务 ${input.taskId} 的执行者移除失败，且成员恢复也失败：` +
              `${error instanceof Error ? error.message : String(error)}；` +
              `补偿：${rollbackError instanceof Error ? rollbackError.message : String(rollbackError)}`,
            {
              details: {
                taskId: input.taskId,
                spaceId: space.id,
                agentId: member.id,
                cause: error instanceof Error ? error.message : String(error),
                rollbackError:
                  rollbackError instanceof Error ? rollbackError.message : String(rollbackError),
              },
              cause: rollbackError,
            },
          );
        }
        throw error;
      }
    });
  }

  /**
   * 任务域改派时替换 task_thread 的承接方。
   *
   * 这是 derived 成员表唯一允许的后续写入口，刻意不复用通用 add/remove：
   * 外部调用方仍然不能手工编辑任务线程；只有任务状态与 assignee 已受控迁移后，
   * TaskService 才会调用这条窄 seam 同步权威事实。
   */
  async replaceTaskAssignee(input: {
    taskId: string;
    previousAgentId: string;
    nextAgentId: string;
    reason: string;
  }): Promise<SpaceRecord> {
    const space = await this.spaces.requireBySubject('task', input.taskId);
    if (space.kind !== 'task_thread') {
      throw new CoagentError('conflict', `任务 ${input.taskId} 的协作空间不是 task_thread`, {
        details: { taskId: input.taskId, spaceId: space.id, kind: space.kind },
      });
    }

    return this.withSpaceLock(space.id, async () => {
      const previous: SpaceMemberRef = { type: 'agent', id: input.previousAgentId };
      const next = await this.validateMember({ type: 'agent', id: input.nextAgentId });
      const existingPrevious = await this.spaces.findMember(space.id, previous);
      if (existingPrevious === null) {
        throw new CoagentError(
          'conflict',
          `任务 ${input.taskId} 的线程成员里没有旧执行者 ${input.previousAgentId}，无法安全改派。`,
          { details: { taskId: input.taskId, spaceId: space.id, previousAgentId: input.previousAgentId } },
        );
      }

      // 先加后删：进程若在两步之间退出，最多暂时两人可见，不会让任务线程无人可见。
      const added = await this.spaces.addMember(space.id, next, ACTOR_KERNEL);
      const removed = await this.spaces.removeMember(space.id, previous);
      if (!removed) {
        const primary = new CoagentError(
          'conflict',
          `任务 ${input.taskId} 的旧执行者成员刚被并发移除，改派已放弃。`,
          {
            details: {
              taskId: input.taskId,
              spaceId: space.id,
              previousAgentId: input.previousAgentId,
            },
          },
        );
        if (added) {
          try {
            await this.spaces.removeMember(space.id, next);
          } catch (rollbackError) {
            let previousStillPresent: boolean | null = null;
            let nextStillPresent: boolean | null = null;
            let verificationErrors: string[] = [];
            const verifyMembers = async (): Promise<void> => {
              previousStillPresent = null;
              nextStillPresent = null;
              verificationErrors = [];
              try {
                previousStillPresent =
                  (await this.spaces.findMember(space.id, previous)) !== null;
              } catch (verifyError) {
                verificationErrors.push(
                  `旧成员复核：${verifyError instanceof Error ? verifyError.message : String(verifyError)}`,
                );
              }
              try {
                nextStillPresent = (await this.spaces.findMember(space.id, next)) !== null;
              } catch (verifyError) {
                verificationErrors.push(
                  `新成员复核：${verifyError instanceof Error ? verifyError.message : String(verifyError)}`,
                );
              }
            };
            await verifyMembers();

            const convergenceErrors: string[] = [];
            // DELETE 可能已经提交、只是驱动在回 ACK 时抛错。若复核确认旧、新都不在，
            // 此刻上层绝不能直接把 task 快照退回旧执行者；先恢复旧成员，才有资格回旧。
            if (previousStillPresent === false && nextStillPresent === false) {
              try {
                await this.spaces.addMember(space.id, previous, ACTOR_KERNEL);
              } catch (restoreError) {
                convergenceErrors.push(
                  `旧成员恢复：${restoreError instanceof Error ? restoreError.message : String(restoreError)}`,
                );
              }
              await verifyMembers();
            }

            // 旧成员未能确认存在而新成员确认不在时，尽力把当前 task 快照指向的 next
            // 补回。包括 old=unknown/new=absent：unknown 绝不能被伪装成“已安全回旧”。
            if (previousStillPresent !== true && nextStillPresent === false) {
              try {
                await this.spaces.addMember(space.id, next, ACTOR_KERNEL);
              } catch (restoreError) {
                convergenceErrors.push(
                  `新成员兜底恢复：${restoreError instanceof Error ? restoreError.message : String(restoreError)}`,
                );
              }
              await verifyMembers();
            }

            // 两人都在也不是“已回滚”：next 是本次 add 的额外权限。再做一次幂等删除；
            // 若仍失败，保留当前 next task 权威，并把 both-present 明写进错误详情。
            if (previousStillPresent === true && nextStillPresent === true) {
              try {
                await this.spaces.removeMember(space.id, next);
              } catch (retryError) {
                convergenceErrors.push(
                  `新成员再次撤销：${retryError instanceof Error ? retryError.message : String(retryError)}`,
                );
              }
              await verifyMembers();
            }

            const compensation =
              rollbackError instanceof Error ? rollbackError.message : String(rollbackError);
            const mayRollbackTaskToPrevious =
              previousStillPresent === true && nextStillPresent === false;
            throw new CoagentError(
              'internal',
              `${primary.message}且新执行者成员撤销也失败：${compensation}` +
                (convergenceErrors.length === 0
                  ? ''
                  : `；成员权威收敛异常：${convergenceErrors.join('；')}`) +
                (verificationErrors.length === 0
                  ? ''
                  : `；成员现状复核异常：${verificationErrors.join('；')}`),
              {
                details: {
                  taskId: input.taskId,
                  spaceId: space.id,
                  previousAgentId: previous.id,
                  nextAgentId: next.id,
                  primaryError: primary.message,
                  compensationError: compensation,
                  previousMemberState:
                    previousStillPresent === null
                      ? 'unknown'
                      : previousStillPresent
                        ? 'present'
                        : 'absent',
                  nextMemberState:
                    nextStillPresent === null
                      ? 'unknown'
                      : nextStillPresent
                      ? 'present'
                      : 'absent',
                  ...(!mayRollbackTaskToPrevious
                    ? { retainedAssigneeAgentId: next.id }
                    : {}),
                  authorityState: mayRollbackTaskToPrevious
                    ? 'previous_restored'
                    : nextStillPresent === true
                      ? previousStillPresent === true
                        ? 'next_retained_with_extra_previous'
                        : 'next_retained'
                      : 'unreconciled',
                  ...(convergenceErrors.length === 0
                    ? {}
                    : { convergenceErrors }),
                  ...(verificationErrors.length === 0
                    ? {}
                    : { verificationErrors }),
                },
                cause: rollbackError,
              },
            );
          }
        }
        try {
          // remove=false 只说明本次 DELETE 没删到，并不推翻锁内稍早已经
          // 读到旧成员的事实；它可能恰好被另一写者移走。既然本次改派
          // 被拒绝，就必须把旧成员补回，才能让上层安全恢复旧 task 快照。
          await this.spaces.addMember(space.id, previous, ACTOR_KERNEL);
        } catch (rollbackError) {
          const compensation =
            rollbackError instanceof Error ? rollbackError.message : String(rollbackError);
          throw new CoagentError(
            'internal',
            `${primary.message}且旧执行者成员恢复也失败：${compensation}`,
            {
              details: {
                taskId: input.taskId,
                spaceId: space.id,
                previousAgentId: previous.id,
                nextAgentId: next.id,
                primaryError: primary.message,
                compensationError: compensation,
              },
              cause: rollbackError,
            },
          );
        }
        throw primary;
      }

      try {
        const memberCount = await this.spaces.countMembers(space.id);
        await this.options.eventLog.append({
          type: SPACE_EVENT_TYPES.memberRemoved,
          actor: ACTOR_KERNEL,
          ...this.correlationOf(space),
          agentId: previous.id,
          payload: {
            spaceId: space.id,
            spaceTitle: space.title,
            member: formatMemberRef(previous),
            memberType: previous.type,
            removedBy: ACTOR_KERNEL,
            note: input.reason,
            memberCount,
          },
        });
        if (added) {
          await this.options.eventLog.append({
            type: SPACE_EVENT_TYPES.memberAdded,
            actor: ACTOR_KERNEL,
            ...this.correlationOf(space),
            agentId: next.id,
            payload: {
              spaceId: space.id,
              spaceTitle: space.title,
              member: formatMemberRef(next),
              memberType: next.type,
              addedBy: ACTOR_KERNEL,
              note: input.reason,
              memberCount,
            },
          });
        }
        await this.syncProjections(space, ACTOR_KERNEL);
        return space;
      } catch (error) {
        // 成员替换是本方法自己的小事务；不能让上层猜 add/remove 做到了哪一步。
        try {
          await this.spaces.addMember(space.id, previous, ACTOR_KERNEL);
          if (added) await this.spaces.removeMember(space.id, next);
          await this.syncProjections(space, ACTOR_KERNEL);
        } catch (rollbackError) {
          let previousStillPresent: boolean | null = null;
          let nextStillPresent: boolean | null = null;
          const verificationErrors: string[] = [];
          try {
            previousStillPresent = (await this.spaces.findMember(space.id, previous)) !== null;
          } catch (verifyError) {
            verificationErrors.push(
              `旧成员复核：${verifyError instanceof Error ? verifyError.message : String(verifyError)}`,
            );
          }
          try {
            nextStillPresent = (await this.spaces.findMember(space.id, next)) !== null;
          } catch (verifyError) {
            verificationErrors.push(
              `新成员复核：${verifyError instanceof Error ? verifyError.message : String(verifyError)}`,
            );
          }
          const primary = error instanceof Error ? error.message : String(error);
          const compensation =
            rollbackError instanceof Error ? rollbackError.message : String(rollbackError);
          const safelyRestored = previousStillPresent === true && nextStillPresent === false;
          throw new CoagentError(
            'internal',
            `任务 ${input.taskId} 改派失败，且协作空间成员补偿也失败：` +
              `${primary}；补偿：${compensation}` +
              (verificationErrors.length === 0
                ? ''
                : `；成员现状复核异常：${verificationErrors.join('；')}`),
            {
              details: {
                taskId: input.taskId,
                spaceId: space.id,
                previousAgentId: previous.id,
                nextAgentId: next.id,
                primaryError: primary,
                compensationError: compensation,
                previousMemberState:
                  previousStillPresent === null
                    ? 'unknown'
                    : previousStillPresent
                      ? 'present'
                      : 'absent',
                nextMemberState:
                  nextStillPresent === null
                    ? 'unknown'
                    : nextStillPresent
                      ? 'present'
                      : 'absent',
                ...(!safelyRestored ? { retainedAssigneeAgentId: next.id } : {}),
                ...(verificationErrors.length === 0 ? {} : { verificationErrors }),
              },
              cause: rollbackError,
            },
          );
        }
        await this.options.eventLog
          .append({
            type: SPACE_EVENT_TYPES.memberReplacementRolledBack,
            actor: ACTOR_KERNEL,
            ...this.correlationOf(space),
            payload: {
              spaceId: space.id,
              taskId: input.taskId,
              previousAgentId: previous.id,
              nextAgentId: next.id,
              reason: error instanceof Error ? error.message : String(error),
            },
          })
          .catch((auditError) => this.options.onError?.(auditError));
        throw error;
      }
    });
  }

  /** 移除一个成员。分权与 {@link addMember} 完全一致。 */
  removeMember(input: {
    spaceRef: string;
    member: SpaceMemberRef;
    actor: string;
    note?: string | null;
    /**
     * 客户端幂等键（SPEC §10：全员幂等）。
     *
     * "移除一个本来就不在里面的成员"是空操作，但空操作**会说谎**：第一次成功
     * 移除后，成员可能又被加回来了，裸重试会把它**再删一次**。幂等键让重试
     * 回放首次结果，而不是对当下状态再来一刀。
     */
    idempotencyKey?: string | null;
  }): Promise<{
    space: SpaceRecord;
    member: SpaceMemberRef;
    removed: boolean;
    memberCount: number;
  }> {
    if (!input.idempotencyKey) return this.doRemoveMember(input);

    // 作用域设计同 addMember：空间引用 + 成员的内容指纹
    const scope: IdempotencyScope = {
      callerId: input.actor,
      subjectId: fingerprint(input.spaceRef, input.member.type, input.member.id),
      key: input.idempotencyKey,
    };
    return this.chains.run(
      `remove-space-member:${scope.callerId}:${scope.subjectId}:${scope.key}`,
      () => this.idempotency.run('remove_space_member', scope, () => this.doRemoveMember(input)),
    );
  }

  private async doRemoveMember(input: {
    spaceRef: string;
    member: SpaceMemberRef;
    actor: string;
    note?: string | null;
  }): Promise<{
    space: SpaceRecord;
    member: SpaceMemberRef;
    removed: boolean;
    memberCount: number;
  }> {
    const space = await this.resolve(input.spaceRef);
    return this.withSpaceLock(space.id, async () => {
      const fresh = await this.spaces.require(space.id);
      await this.assertMayEditMembers(fresh, input.actor, '增删成员');
      // 移除也要收敛名称 → 规范 id：`remove … agent:alice` 若拿名字去删一张存 id 的表，
      // 会静默变成"本来就不在里面"的空操作（运行时观察抓到过）。
      const member = await this.resolveMemberForQuery(input.member);

      const removed = await this.spaces.removeMember(fresh.id, member);
      const memberCount = await this.spaces.countMembers(fresh.id);
      if (!removed) return { space: fresh, member, removed: false, memberCount };

      await this.options.eventLog.append({
        type: SPACE_EVENT_TYPES.memberRemoved,
        actor: input.actor,
        ...this.correlationOf(fresh),
        ...(member.type === 'agent' ? { agentId: member.id } : {}),
        payload: {
          spaceId: fresh.id,
          spaceTitle: fresh.title,
          member: formatMemberRef(member),
          memberType: member.type,
          removedBy: input.actor,
          note: input.note ?? null,
          memberCount,
        },
      });
      await this.syncProjections(fresh, input.actor);
      return { space: fresh, member, removed: true, memberCount };
    });
  }

  // -------------------------------------------------------------------------
  // 状态迁移
  // -------------------------------------------------------------------------

  /**
   * 人（或建它的 Agent）显式冻结 / 解冻。
   *
   * **任务线程与项目空间拒绝这条路**：它们的状态跟着 subject 走，手工冻结会造出
   * "空间说冻结了、任务还在跑"的两个权威。错误信息指向正确入口。
   */
  freeze(input: { spaceRef: string; actor: string; note?: string | null }): Promise<SpaceRecord> {
    return this.manualTransition(input, 'freeze');
  }

  unfreeze(input: { spaceRef: string; actor: string; note?: string | null }): Promise<SpaceRecord> {
    return this.manualTransition(input, 'unfreeze');
  }

  private async manualTransition(
    input: { spaceRef: string; actor: string; note?: string | null },
    trigger: SpaceTrigger,
  ): Promise<SpaceRecord> {
    const space = await this.resolve(input.spaceRef);
    return this.withSpaceLock(space.id, async () => {
      const fresh = await this.spaces.require(space.id);
      if (spaceStatusPolicy(fresh.kind) === 'kernel') {
        throw new CoagentError(
          'conflict',
          `协作空间「${fresh.title}」（${fresh.kind}）的状态由它锚定的对象决定，不能手工${
            trigger === 'freeze' ? '冻结' : '解冻'
          }。` +
            (fresh.kind === 'task_thread'
              ? '任务收尾时内核会自动冻结它；要停掉这件事请用 `coagent task cancel`。'
              : '项目暂停/收工时内核会自动冻结它；用 `coagent project pause|resume` 控制。'),
          { details: { spaceId: fresh.id, kind: fresh.kind, trigger } },
        );
      }
      await this.assertMayEditMembers(fresh, input.actor, trigger === 'freeze' ? '冻结' : '解冻', {
        allowFrozen: true,
      });
      return this.applyTransition(fresh, trigger, {
        actor: input.actor,
        note: input.note ?? null,
        driver: 'manual',
      });
    });
  }

  /**
   * 内核跟着 subject 同步空间状态（任务收尾、项目暂停/恢复/收工/归档）。
   *
   * **已经是目标状态时是空操作**，不报错：它在每一次任务状态迁移上都会被调到，
   * 而绝大多数迁移不改变空间的死活。做成必须报错的话，每一次 ack_task 都会炸。
   */
  async syncSubjectStatus(input: {
    subjectType: SpaceSubjectType;
    subjectId: string;
    desired: SpaceStatus;
    actor?: string;
    note?: string | null;
  }): Promise<SpaceRecord> {
    const space = await this.spaces.requireBySubject(input.subjectType, input.subjectId);
    if (space.status === input.desired) return space;
    return this.withSpaceLock(space.id, async () => {
      const fresh = await this.spaces.require(space.id);
      if (fresh.status === input.desired) return fresh;
      return this.applyTransition(fresh, input.desired === 'frozen' ? 'freeze' : 'unfreeze', {
        actor: input.actor ?? ACTOR_KERNEL,
        note: input.note ?? null,
        driver: 'subject',
      });
    });
  }

  /**
   * 迁移的唯一实现。顺序是：状态机判定 → 条件更新 → 记事件。
   *
   * 条件更新返回 0 行意味着"读到判定之间状态被别人改了"，报 conflict 而不是
   * 把它当成迁移成功。
   */
  private async applyTransition(
    space: SpaceRecord,
    trigger: SpaceTrigger,
    options: { actor: string; note: string | null; driver: 'subject' | 'manual' },
  ): Promise<SpaceRecord> {
    const to = assertSpaceTransition(space.status, trigger);
    const updated = await this.spaces.transition(space.id, space.status, to);
    if (updated === null) {
      const current = await this.spaces.require(space.id);
      throw new CoagentError(
        'conflict',
        `协作空间 ${space.id} 的状态刚刚被改成了 ${current.status}，本次 ${trigger} 已放弃。`,
        { details: { spaceId: space.id, expected: space.status, actual: current.status, trigger } },
      );
    }
    try {
      await this.options.eventLog.append({
        type: SPACE_EVENT_TYPES.statusChanged,
        actor: options.actor,
        ...this.correlationOf(updated),
        payload: {
          spaceId: updated.id,
          spaceTitle: updated.title,
          from: space.status,
          to,
          trigger,
          label: spaceTransitionLabel(trigger),
          note: options.note,
          // 是"因为任务做完了"还是"有人手工冻的"，事后一定会被问到
          driver: options.driver,
        },
      });
    } catch (eventError) {
      try {
        const restored = await this.spaces.restoreTransition(space, updated);
        if (restored === null) throw new Error('空间行已被再次修改，条件恢复未命中');
      } catch (compensationError) {
        const eventReason = eventError instanceof Error ? eventError.message : String(eventError);
        const compensationReason =
          compensationError instanceof Error ? compensationError.message : String(compensationError);
        throw new CoagentError(
          'internal',
          `协作空间 ${space.id} 的 ${trigger} 状态事件写入失败，且旧状态补偿也失败：` +
            `${eventReason}；补偿：${compensationReason}`,
          {
            details: {
              spaceId: space.id,
              trigger,
              eventError: eventReason,
              compensationError: compensationReason,
              // 上层任务 saga 据此保留新任务状态，避免两个权威各退一半。
              spaceCompensationFailed: true,
              retainedSpaceStatus: updated.status,
            },
            cause: compensationError,
          },
        );
      }
      throw eventError;
    }
    return updated;
  }

  // -------------------------------------------------------------------------
  // 分权
  // -------------------------------------------------------------------------

  /**
   * 谁能改这个空间。
   *
   * 分权在 MCP 工具面靠"没注册"实现（Worker 的工具列表里压根没有编排工具），
   * 这里是第二道：REST / CLI 也能带 actor 进来，而人的入口本来就该允许人做一切。
   */
  private async assertMayEditMembers(
    space: SpaceRecord,
    actor: string,
    action: string,
    options: { allowFrozen?: boolean } = {},
  ): Promise<void> {
    const policy = memberEditPolicy(space);
    if (policy === 'derived') {
      throw new CoagentError(
        'conflict',
        `协作空间「${space.title}」的成员由内核维护（${space.kind}：成员 = 派单方 + 承接方），` +
          `不能手工${action}。改了也会被下一次同步覆盖——所以这里报错，而不是接受之后静默失效。` +
          '要改变谁在这条线程上，请改变任务本身（改派 / 撤单 / 新派一个任务）。',
        { details: { spaceId: space.id, kind: space.kind, policy } },
      );
    }
    if (space.status === 'frozen' && options.allowFrozen !== true) {
      throw new CoagentError(
        'conflict',
        `协作空间「${space.title}」已冻结，不能再${action}。先解冻：\`coagent space unfreeze ${space.id}\`。`,
        { details: { spaceId: space.id, status: space.status } },
      );
    }
    // 内核自己（同步链）与人一律放行：人是最高协调者（SPEC §5）
    if (actor === ACTOR_KERNEL || isHumanActor(actor)) return;

    const callerAgentId = agentIdOfActor(actor);
    if (callerAgentId === null) {
      throw new CoagentError('invalid_request', `认不出调用方 "${actor}"。`, { details: { actor } });
    }
    if (policy === 'human_only') {
      throw new CoagentError(
        'conflict',
        `协作空间「${space.title}」是${space.origin === 'human' ? '人建的' : '人机频道'}，只有人能${action}。` +
          '要拉人进来请用 request_human 把理由说给人听，或建一个你自己的空间（create_space）。',
        { details: { spaceId: space.id, origin: space.origin, policy } },
      );
    }
    const membership = await this.spaces.findMember(space.id, {
      type: 'agent',
      id: callerAgentId,
    });
    if (membership === null) {
      throw new CoagentError(
        'conflict',
        `你不在协作空间「${space.title}」里，不能${action}。`,
        { details: { spaceId: space.id, callerAgentId } },
      );
    }
  }

  /**
   * Agent 编排的边界：**它只能拉它已经能达到的人**。
   *
   * 判据是"共处过任何一个空间（含已冻结的）"。冻结的也算，是因为一条收尾的任务
   * 线程恰恰是"我派过它的活"的证据——那就是票上说的"它已有的职权"。
   * 于是不存在"Agent 自行无限扩大可达范围"：它能拉进来的只是它本来就能达到的人。
   *
   * 人不受这条约束（人无边界，可跨项目、跨团队拉任何 Agent，这是项目初衷）。
   *
   * **公开**是因为建空间那一刻的初始成员也要过这道闸门（见 mcp/space-tools.ts）：
   * 不过的话，`create_space` 就成了绕开 `add_space_member` 的后门。
   */
  async assertAgentMayPullIn(callerAgentId: string, requested: SpaceMemberRef): Promise<void> {
    // 先把引用收敛成规范 id（`agent:<名称>` 也收，SPEC §13：名称仅作便利别名）。
    // 不收敛的话，用名称拉一个**确实可达**的 Agent 会被判成不可达——症状是
    // 一条与真实原因毫无关系的"你们没有共处空间"。
    const member = await this.validateMember(requested);
    // 人始终可达：它是最高协调者，把人拉进来只是让人看得见，不会扩大 Agent 的权限
    if (member.type === 'human') return;
    if (member.type === 'agent' && member.id === callerAgentId) return;
    // 两边都展开身份集合：调用方与被拉的人任一方可能是因为所属团队在里面
    const shared = await this.spaces.sharedSpaces(
      await this.identitiesOf({ type: 'agent', id: callerAgentId }),
      await this.identitiesOf(member),
    );
    if (shared.length > 0) return;
    throw new CoagentError(
      'conflict',
      `你与 ${formatMemberRef(member)} 此刻没有任何共处的协作空间，不能把它拉进来。` +
        'Agent 的编排边界就是它已有的职权与可达范围：先给它派一个任务（delegate_task，' +
        '任务线程本身就是一个空间），或用 request_human 请人把你们拉到一起。',
      { details: { callerAgentId, member: formatMemberRef(member) } },
    );
  }

  // -------------------------------------------------------------------------
  // 派生投影：单向同步链
  // -------------------------------------------------------------------------

  /**
   * 把权威成员表同步到派生投影（票上第 5 条）。
   *
   * | subject | 派生投影 |
   * |---|---|
   * | conversation | `conversations.participants`（底层 allowlist）+ `agent_session_ids`（运行时会话） |
   * | project / task | **没有**——projects / tasks 表里压根没有成员列 |
   *
   * 后两档是空操作，这不是漏了：它们的成员关系只有一份，就在成员表里。
   * 把这件事写在这儿而不是留白，是因为"同步链在某一档什么都不做"必须是一个
   * 被记录下来的事实，否则下一个人会以为它坏了。
   *
   * **反向不存在**：`conversations.participants` 没有任何别的写者
   * （ConversationStore 里已经没有那个入口了）。
   */
  private async syncProjections(space: SpaceRecord, actor: string): Promise<void> {
    if (space.subjectType !== 'conversation') return;
    // 取**全部**成员，不是一页——投影写半份名单等于静默地把人踢出去
    const members = await this.spaces.allMembers(space.id);
    // 投影顺序刻意定死：human 在前、然后 agent、最后 team（各按 id）。
    // participants 此前的事实顺序是"创建者（人）在前"，既有测试与渲染都见过它；
    // 让派生投影的顺序跟着成员表主键走，等于把一处无语义的实现细节当成了行为变更。
    const rank: Record<string, number> = { human: 0, agent: 1, team: 2 };
    const ordered = [...members].sort(
      (a, b) => (rank[a.type] ?? 9) - (rank[b.type] ?? 9) || a.id.localeCompare(b.id),
    );
    const participants = ordered.map(formatMemberRef);
    // 会话存档指针要按**展开后**的收件人剪：team 成员里的 Agent 聊过之后也有
    // 会话存档，只算 agent 档的话，它们的指针会在下一次同步时被误剪掉。
    const agentIds = await this.agentMembersOf(space.id);
    await this.conversations.replaceParticipants(space.subjectId, participants);
    // 运行时会话同样是派生的：一个已经不在空间里的 Agent 还留着"这条线程用哪个
    // 会话存档"的指针，就是派生态与权威不一致——正是要根除的那类漂移。
    const pruned = await this.conversations.pruneAgentSessions(space.subjectId, agentIds);
    await this.options.eventLog.append({
      type: SPACE_EVENT_TYPES.projectionSynced,
      actor,
      ...this.correlationOf(space),
      payload: {
        spaceId: space.id,
        projection: 'conversation.participants+agent_session_ids',
        participants,
        prunedAgentSessionIds: pruned,
      },
    });
  }

  // -------------------------------------------------------------------------
  // 杂项
  // -------------------------------------------------------------------------

  /** 空间事件挂在它 subject 的关联字段上（SPEC §7：消息只存一份，各视图过滤投影）。 */
  private correlationOf(space: SpaceRecord): {
    conversationId?: string;
    projectId?: string;
    taskId?: string;
  } {
    switch (space.subjectType) {
      case 'conversation':
        return { conversationId: space.subjectId };
      case 'project':
        return { projectId: space.subjectId };
      case 'task':
        return { taskId: space.subjectId };
    }
  }

  /**
   * 校验成员真的存在。
   *
   * 存一个指向不存在 Agent 的成员行，症状是"人明明把它拉进来了、消息却投不到"，
   * 而那与"对面还没回"长得一模一样（与 TaskService 校验 projectId 同款理由）。
   * 顺带把名称收敛成规范 id：存名字进去的话，Agent 改名当天成员关系就静默失灵。
   */
  private async validateMember(member: SpaceMemberRef): Promise<SpaceMemberRef> {
    if (member.type === 'human') return { type: 'human', id: ACTOR_HUMAN };
    if (member.type === 'team') {
      // 团队标识就是 teams 目录名（SPEC §9.1：团队是可携带的文件资产）。
      // 存一个指向不存在团队的成员行，症状与存一个不存在的 Agent 完全一样：
      // 人以为拉进来了、消息投不到，而那与"对面还没回"长得一模一样。
      const name = await this.options.teams.requireTeamName(member.id);
      return { type: 'team', id: name };
    }
    const agent = await this.options.agents.get(member.id);
    return { type: 'agent', id: agent.id };
  }

  /**
   * 查询/移除路径的引用收敛：agent 名称 → 规范 id；human 收敛成规范值。
   *
   * 与 {@link validateMember} 的差别只有 team 档：这里**不拒绝** team——
   * 查询侧刻意**不校验团队还在不在**：团队目录被删之后，那条 team 成员行仍然
   * 必须查得到、删得掉（写入侧才校验）。
   * 拒绝会让那种成员一旦存在就既查不了也删不掉。写入侧（addMember）仍然走
   * validateMember，team 在那里被显式声明为"尚未实现"。
   */
  private async resolveMemberForQuery(member: SpaceMemberRef): Promise<SpaceMemberRef> {
    if (member.type === 'team') return member;
    return this.validateMember(member);
  }

  /** 初始成员：创建者恒在其中，逐个校验，去重。 */
  private async resolveInitialMembers(
    createdBy: string,
    requested: readonly SpaceMemberRef[] | undefined,
  ): Promise<SpaceMemberRef[]> {
    const creator = memberOfActorOrNull(createdBy);
    const wanted = [...(creator === null ? [] : [creator]), ...(requested ?? [])];
    const seen = new Set<string>();
    const members: SpaceMemberRef[] = [];
    for (const candidate of wanted) {
      const member = await this.validateMember(candidate);
      const key = formatMemberRef(member);
      if (seen.has(key)) continue;
      seen.add(key);
      members.push(member);
    }
    return members;
  }
}

/** actor → 成员；内核不是成员，所以它返回 null 而不是抛错。 */
function memberOfActorOrNull(actor: string): SpaceMemberRef | null {
  if (actor === ACTOR_KERNEL) return null;
  return actorToMember(actor);
}

/** 没显式给 origin 时按创建者推定。内核创建的空间必须显式传 kernel。 */
function originForActor(actor: string): SpaceOrigin {
  return agentIdOfActor(actor) !== null ? 'agent' : 'human';
}
