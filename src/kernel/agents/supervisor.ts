import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { CoagentError } from '../../shared/errors.js';
import type { Queryable } from '../db/queryable.js';
import type { EventLog } from '../events/event-log.js';
import { ACTOR_KERNEL } from '../events/types.js';
import type { AdapterRegistry } from '../adapters/registry.js';
import type {
  AgentSession,
  AgentSpawnSpec,
  NormalizedEvent,
  PermissionPolicy,
  SessionExit,
} from '../adapters/types.js';
import { composeSystemPrompt } from '../prompts/protocol.js';
import { AgentStore } from './store.js';
import { AGENT_EVENT_TYPES, NOTIFICATION_EVENT_TYPES, toInjectedMessageEvent, toKernelEventInput } from './events.js';
import type { AgentRecord, CreateAgentInput, ListAgentsFilter } from './types.js';

/**
 * Agent 进程监督者（SPEC §6）。
 *
 * 职责就三件：
 *   1. 把 Agent 的当前态（活/睡/停用/异常、会话 id、工作目录）维护在 DB 里；
 *   2. 把适配器吐出来的归一化事件挂上关联字段写进事件日志；
 *   3. 进程意外退出时**有限次 resume 重试**，耗尽则标异常并通知人。
 *
 * 它对三家 CLI 一视同仁——所有厂商差异都在 adapters 层被吸收掉了，
 * 这里只认 {@link AgentSession} 与 {@link NormalizedEvent}。因此 12/14 号票
 * 接入 Codex/Kimi 时**不需要动这个文件**。
 */

export interface SupervisorSettings {
  /** 意外退出后最多自动 resume 几次。0 = 不重试。 */
  maxResumeRetries: number;
  /** 重试退避基数（毫秒），第 n 次退避 n × 该值。 */
  resumeBackoffMs: number;
  /** 默认审批策略。逐操作审批（approvalTool）由 15 号票接入。 */
  defaultPermission?: PermissionPolicy;
  /**
   * per-厂商的默认模型。Agent 自己没指定 model 时用它。
   *
   * 存在的理由：用户想说"我的 Claude Agent 一律用某个模型"时，不该逐个 Agent 去设。
   * 没有这一层的话 config 里那个 model 就是个读了却没人用的死配置——
   * 而"设了没生效且不报错"正是本项目明令禁止的失败形态。
   */
  defaultModelByVendor?: Partial<Record<string, string | null>>;
  /**
   * 每个 Agent 在自己 cwd 之外还必须能读写的目录（SPEC §8.1：内容落盘，Agent 直接读写）。
   *
   * 实际内容是任务目录根 `~/.coagenthub/tasks/`。为什么给的是**根**而不是
   * "当前这个任务的目录"：Claude Code 的可访问目录只能在拉进程时定死，
   * 而进程是常驻的、先于任何派单存在（SPEC §6）。逐任务收窄就得每次派单都重启
   * Agent，既毁掉常驻形态也毁掉会话上下文。
   *
   * 越权访问别的任务目录由 SPEC §8.2 那条"约定 + 观察者警告"负责，
   * 与 spec.md 的所有权执法是同一套机制——这里不是执法点。
   */
  additionalDirectories?: string[];
}

export interface AgentSupervisorOptions {
  db: Queryable;
  eventLog: EventLog;
  registry: AdapterRegistry;
  settings: SupervisorSettings;
  /**
   * 构造注入给该 Agent 的 MCP 配置（SPEC §10：内核工具面）。
   *
   * 做成回调而不是构造参数，是因为端点地址要等 API 真的 listen 之后才知道
   * （端口可以是 0 = 系统分配）。返回 undefined 表示这个 Agent 不接工具面——
   * 那意味着它做完活也没法 submit_task，所以只有在内核工具面尚未就绪时才该发生。
   *
   * 允许异步：凭据在数据库里，而拉进程本来就是异步路径，没必要为它维护一份
   * 会与 DB 不同步的进程内缓存。
   */
  mcpConfigFor?: (agent: AgentRecord) => Promise<Record<string, unknown> | undefined>;
  onLog?: (message: string) => void;
  onError?: (error: unknown) => void;
}

/** 一个在跑的 Agent 进程。 */
interface RunningAgent {
  session: AgentSession;
  /** true 表示这次退出是我们自己要求的，不该触发 resume 重试 */
  stopping: boolean;
}

const DEFAULT_PERMISSION: PermissionPolicy = { mode: 'accept-edits' };

export class AgentSupervisor {
  private readonly store: AgentStore;
  private readonly running = new Map<string, RunningAgent>();
  /**
   * per-Agent 的串行化锁。
   *
   * 启动/停止/重试会并发地撞在同一个 Agent 上（一条消息正在唤醒它、
   * 同时监督者检测到上一个进程退出要重试）。没有这把锁就会同时起两个
   * CLI 进程接同一个会话——两个进程抢同一份会话存档，上下文必然错乱，
   * 而且额度是双倍烧的。
   */
  private readonly locks = new Map<string, Promise<unknown>>();
  /**
   * 在途的异步后处理（事件落库、退出处置）。
   *
   * 进程的 stdout 事件与退出回调是**不被任何人 await 的**——它们由子进程驱动，
   * 随时可能在写数据库。停机时若不等它们跑完就去关连接池，轻则丢掉最后几条事件、
   * 重则在连接关闭中途发查询导致停机流程整个挂住。所以这里统一登记，
   * stopAll 收口时一并 await。
   */
  private readonly pending = new Set<Promise<unknown>>();
  /**
   * per-Agent 的事件处理串行链。
   *
   * 适配器的 sink 是按 CLI 输出顺序**同步**调用的，但每条事件的后处理是异步的
   * （要读 agents 表，session 事件还要写）。不串行化的话，处理得快的那条会先落库，
   * 事件日志里就会出现"会话就绪"排在 Agent 回复之后这种前后颠倒。
   * seq 是 GUI 时间流与断线补收的排序依据，一乱就没法信了。
   *
   * 刻意与 {@link locks} 分开：起停进程会持有 locks 并等待适配器，
   * 若共用一把锁，进程启动期间到达的事件会把锁死锁住。
   */
  private readonly eventChains = new Map<string, Promise<unknown>>();
  private shuttingDown = false;

  constructor(private readonly options: AgentSupervisorOptions) {
    this.store = new AgentStore(options.db);
  }

  private get settings(): SupervisorSettings {
    return this.options.settings;
  }

  /** 登记一个在途的后处理，供停机时收口。 */
  private track(promise: Promise<unknown>): void {
    const wrapped = promise.catch((error) => this.options.onError?.(error));
    this.pending.add(wrapped);
    void wrapped.finally(() => this.pending.delete(wrapped));
  }

  /** 把一条事件的后处理排进该 Agent 的串行链，保证落库顺序等于 CLI 输出顺序。 */
  private enqueueEvent(agentId: string, fn: () => Promise<void>): void {
    const previous = this.eventChains.get(agentId) ?? Promise.resolve();
    const next = previous.then(fn, fn);
    this.eventChains.set(
      agentId,
      next.catch(() => undefined),
    );
    this.track(next);
  }

  /** 等所有在途后处理跑完（可能在等待期间又产生新的，故循环）。 */
  private async drain(): Promise<void> {
    for (let i = 0; i < 20 && this.pending.size > 0; i++) {
      await Promise.all([...this.pending]);
    }
  }

  /** 把同一个 Agent 上的操作排成队，避免并发起进程。 */
  private withLock<T>(agentId: string, fn: () => Promise<T>): Promise<T> {
    const previous = this.locks.get(agentId) ?? Promise.resolve();
    const next = previous.then(fn, fn);
    this.locks.set(
      agentId,
      next.catch(() => undefined),
    );
    return next;
  }

  // -------------------------------------------------------------------------
  // 查询
  // -------------------------------------------------------------------------

  /** 按 id 或名称取 Agent；找不到抛 agent_not_found。 */
  get(idOrName: string): Promise<AgentRecord> {
    return this.store.resolve(idOrName);
  }

  list(filter: ListAgentsFilter = {}): Promise<AgentRecord[]> {
    return this.store.list(filter);
  }

  /** 当前子进程 pid；没跑就是 null。测试与 `/api/status` 用。 */
  processIdOf(agentId: string): number | null {
    return this.running.get(agentId)?.session.pid ?? null;
  }

  /** 供 /api/status 汇报：在跑的 Agent 数与 pid。 */
  status(): { running: number; agents: Array<{ agentId: string; pid: number | null }> } {
    const agents = [...this.running.entries()].map(([agentId, entry]) => ({
      agentId,
      pid: entry.session.pid,
    }));
    return { running: agents.length, agents };
  }

  // -------------------------------------------------------------------------
  // 创建 / 休眠 / 唤醒
  // -------------------------------------------------------------------------

  async create(input: CreateAgentInput): Promise<AgentRecord> {
    const cwd = path.resolve(input.cwd);
    if (!fs.existsSync(cwd)) {
      throw new CoagentError(
        'precondition_failed',
        `工作目录不存在：${cwd}。CLI 会话按项目目录作用域（SPEC §2 约束 4），目录必须先存在。`,
        { details: { cwd } },
      );
    }
    // 把"这家用不了"的判断全部挡在建记录之前。
    //
    // 顺序很重要：先建记录再拉进程的话，CLI 没装/没登录时就会剩下一条"看着是休眠、
    // 实际永远起不来"的 Agent，之后每条定向消息都会去唤醒它、失败、重试，
    // 噪声一路放大而根因（没装）早就被埋掉了。
    const adapter = this.options.registry.get(input.vendor);
    if (input.autoStart !== false) {
      // probe 只跑 --version，不发起模型调用（SPEC §2 约束 2：不拿额度做探测）
      const probe = await adapter.probe();
      if (!probe.available) {
        throw new CoagentError(
          'precondition_failed',
          probe.reason ?? `CLI 厂商 ${input.vendor} 当前不可用。`,
          { details: { vendor: input.vendor } },
        );
      }
    }

    // 会话 id 先定死再拉进程：CLI 的 init 晚于首条消息才发，
    // 靠回报取 id 会在早期崩溃时永久丢掉续接能力（见 adapters/types.ts）。
    const agent = await this.store.create({ ...input, cwd, sessionId: randomUUID() });

    await this.options.eventLog.append({
      type: AGENT_EVENT_TYPES.created,
      actor: ACTOR_KERNEL,
      agentId: agent.id,
      teamId: agent.teamId,
      projectId: agent.projectId,
      payload: {
        name: agent.name,
        vendor: agent.vendor,
        role: agent.role,
        cwd: agent.cwd,
        model: agent.model,
      },
    });

    if (input.autoStart === false) return agent;

    try {
      return await this.withLock(agent.id, () => this.ensureRunning(agent));
    } catch (error) {
      // probe 过了却还是没起来（目录权限、CLI 刚被删…）。记录已经落库了，
      // 至少要把它标成异常而不是留在"休眠"——休眠意味着"来消息就能唤醒"，
      // 而这条记录并不是。
      const message = error instanceof Error ? error.message : String(error);
      await this.store
        .update(agent.id, { state: 'error', lastError: `创建时启动失败：${message}` })
        .catch(() => undefined);
      throw error;
    }
  }

  /** 优雅休眠（SPEC §6：无进程 + 会话存档，消息可唤醒）。 */
  async sleep(idOrName: string): Promise<AgentRecord> {
    const agent = await this.store.resolve(idOrName);
    return this.withLock(agent.id, async () => {
      await this.stopProcess(agent.id, 'sleep');
      return this.transition(agent.id, 'sleeping', '已休眠');
    });
  }

  /** 显式唤醒；异常态的 Agent 也从这里恢复（重试计数清零）。 */
  async wake(idOrName: string): Promise<AgentRecord> {
    const agent = await this.store.resolve(idOrName);
    if (agent.state === 'disabled') {
      throw new CoagentError(
        'precondition_failed',
        `Agent "${agent.name}" 已被显式停用，不会被消息唤醒。请先启用它。`,
        { details: { agentId: agent.id, state: agent.state } },
      );
    }
    return this.withLock(agent.id, async () => {
      const reset = await this.store.update(agent.id, { resumeAttempts: 0, lastError: null });
      return this.ensureRunning(reset);
    });
  }

  // -------------------------------------------------------------------------
  // 消息注入
  // -------------------------------------------------------------------------

  /**
   * 给 Agent 注入一条消息；休眠中的会先被唤醒并 resume 原会话（SPEC §7）。
   *
   * 异常态与停用态**不**自动唤醒：前者会把一个反复崩溃的 Agent 变成额度黑洞，
   * 后者是用户显式表达的意愿。两者都报清晰的前置依赖错误。
   */
  async send(
    idOrName: string,
    message: {
      text: string;
      interrupt?: boolean;
      actor?: string;
      idempotencyKey?: string | null;
      /** 关联字段：让这条消息同时出现在任务线程/会话线程里（SPEC §7） */
      taskId?: string | null;
      conversationId?: string | null;
    },
  ): Promise<AgentRecord> {
    const agent = await this.store.resolve(idOrName);

    if (agent.state === 'disabled') {
      throw new CoagentError(
        'precondition_failed',
        `Agent "${agent.name}" 已被停用，消息不会唤醒它。`,
        { details: { agentId: agent.id, state: agent.state } },
      );
    }
    if (agent.state === 'error') {
      throw new CoagentError(
        'precondition_failed',
        `Agent "${agent.name}" 处于异常态（${agent.lastError ?? '连续启动失败'}），已停止自动重启。` +
          `排查后用 \`coagent agent wake ${agent.name}\` 恢复。`,
        { details: { agentId: agent.id, state: agent.state, lastError: agent.lastError } },
      );
    }

    return this.withLock(agent.id, async () => {
      const live = await this.ensureRunning(agent);
      const entry = this.running.get(agent.id);
      if (entry === undefined) {
        throw new CoagentError('internal', `Agent ${agent.id} 的进程未能就绪`);
      }

      await this.options.eventLog.append(
        toInjectedMessageEvent(live, message.text, {
          ...(message.actor !== undefined ? { actor: message.actor } : {}),
          ...(message.interrupt !== undefined ? { interrupt: message.interrupt } : {}),
          ...(message.idempotencyKey !== undefined ? { idempotencyKey: message.idempotencyKey } : {}),
          ...(message.taskId !== undefined ? { taskId: message.taskId } : {}),
          ...(message.conversationId !== undefined
            ? { conversationId: message.conversationId }
            : {}),
        }),
      );

      const capabilities = this.options.registry.get(live.vendor).capabilities;
      if (message.interrupt && !capabilities.interrupt) {
        // 能力不支持就明说，绝不静默降级成"排队"——用户以为打断了，实际没有
        throw new CoagentError(
          'invalid_request',
          `CLI 厂商 ${live.vendor} 不支持回合中途打断，无法执行 --interrupt。`,
          { details: { vendor: live.vendor } },
        );
      }

      await entry.session.send({
        text: message.text,
        ...(message.interrupt !== undefined ? { interrupt: message.interrupt } : {}),
      });
      return live;
    });
  }

  // -------------------------------------------------------------------------
  // 进程管理
  // -------------------------------------------------------------------------

  /** 已在跑就原样返回；否则拉起。调用方必须持有该 Agent 的锁。 */
  private async ensureRunning(agent: AgentRecord): Promise<AgentRecord> {
    if (this.running.has(agent.id)) return agent;
    // 之前睡着 = 这次是唤醒；从没起来过 = 首次启动。两者在时间流上要能分辨。
    return this.startProcess(agent, agent.sessionEstablished ? 'wake' : 'start');
  }

  /**
   * 拉起进程。
   *
   * `reason`（为什么启动）与 `resumedSession`（CLI 会话有没有续上）是**两件正交的事**，
   * 都要如实记进事件：
   *   - 进程在 CLI 建会话之前就崩掉时，重试并没有会话可续，但它仍然是一次重试；
   *   - 唤醒一个聊过天的 Agent 时并没有发生崩溃，但会话确实续上了。
   * 早先只记一个、另一个靠反推，结果是"起来就崩"的 Agent 一条重试事件都不产生，
   * 而唤醒续接又被渲染成"首次启动"。两处都是看着正常、实则说谎的日志。
   */
  private async startProcess(
    agent: AgentRecord,
    reason: 'start' | 'wake' | 'retry',
  ): Promise<AgentRecord> {
    const adapter = this.options.registry.get(agent.vendor);
    const sessionId = agent.sessionId ?? randomUUID();

    // Agent 自己指定的模型优先，其次是该厂商的默认模型，最后交给 CLI 自己决定
    const model = agent.model ?? this.settings.defaultModelByVendor?.[agent.vendor] ?? null;

    // SPEC §2 约束 4：resume 必须回原 cwd。cwd 一律取 DB 里那一份，
    // 绝不用内核进程的当前目录——那是这条约束最容易被破坏的方式。
    // SPEC §9.2 三层裁剪：平台协议层（内核出厂内置）+ 身份层（模板作者写的）。
    // 协议层由内核无条件注入，模板作者删不掉——所有权约定、状态机纪律、
    // 工具边界都在里面，缺了它 Worker 就不知道该 ack、该写 result.md、该 submit。
    const systemPrompt = composeSystemPrompt(agent.role, agent.systemPrompt);
    // 内核工具面（SPEC §10）。适配器按 capabilities.mcpInjection 决定怎么送进去，
    // 并在 CLI 报告"没连上"时产生错误事件——否则症状会是"Worker 干完活但从不 submit"。
    const mcpConfig = await this.options.mcpConfigFor?.(agent);

    const spec: AgentSpawnSpec = {
      agentId: agent.id,
      cwd: agent.cwd,
      session: agent.sessionEstablished
        ? { mode: 'resume', sessionId }
        : { mode: 'new', sessionId },
      permission: this.settings.defaultPermission ?? DEFAULT_PERMISSION,
      // 任务目录不在 cwd 这棵树下，不显式放行的话 Worker 连 spec.md 都读不到
      // （CLI 报的是安全阻断，不是缺参数，极难从症状反推）。
      ...(this.settings.additionalDirectories?.length
        ? { additionalDirectories: this.settings.additionalDirectories }
        : {}),
      ...(systemPrompt !== null ? { appendSystemPrompt: systemPrompt } : {}),
      ...(mcpConfig !== undefined ? { mcpConfig } : {}),
      ...(model !== null && model !== undefined ? { model } : {}),
    };

    const session = await adapter.start(spec, (event) => {
      this.enqueueEvent(agent.id, () => this.handleNormalizedEvent(agent.id, event));
    });

    this.running.set(agent.id, { session, stopping: false });

    const updated = await this.store.update(agent.id, {
      state: 'active',
      sessionId: session.sessionId ?? sessionId,
    });

    await this.options.eventLog.append({
      type: reason === 'retry' ? AGENT_EVENT_TYPES.processResumed : AGENT_EVENT_TYPES.processStarted,
      actor: ACTOR_KERNEL,
      agentId: agent.id,
      teamId: agent.teamId,
      projectId: agent.projectId,
      payload: {
        vendor: agent.vendor,
        pid: session.pid,
        // SPEC §2 约束 4：把实际使用的 cwd 写进事件，"resume 回没回原目录"可事后审计
        cwd: agent.cwd,
        sessionId: session.sessionId ?? sessionId,
        reason,
        // 是否真的续上了 CLI 侧的会话（崩在建会话之前时为 false）
        resumedSession: agent.sessionEstablished,
        attempt: agent.resumeAttempts,
      },
    });

    // 退出监听不 await（进程可能活很久），但要登记，停机时才等得到它跑完
    this.track(session.exited.then((exit) => this.handleExit(agent.id, session, exit)));

    return updated;
  }

  /** 主动停进程。reason 只影响日志措辞，退出一律标 intentional。 */
  private async stopProcess(agentId: string, reason: 'sleep' | 'shutdown'): Promise<void> {
    const entry = this.running.get(agentId);
    if (entry === undefined) return;
    entry.stopping = true;
    this.options.onLog?.(`正在${reason === 'sleep' ? '休眠' : '停止'} Agent ${agentId} 的进程…`);
    await entry.session.stop().catch((error) => this.options.onError?.(error));
    this.running.delete(agentId);
  }

  private async transition(agentId: string, state: AgentRecord['state'], note: string): Promise<AgentRecord> {
    const updated = await this.store.update(agentId, { state });
    await this.options.eventLog.append({
      type: AGENT_EVENT_TYPES.stateChanged,
      actor: ACTOR_KERNEL,
      agentId,
      teamId: updated.teamId,
      projectId: updated.projectId,
      payload: { state, note },
    });
    return updated;
  }

  // -------------------------------------------------------------------------
  // 事件与退出处理
  // -------------------------------------------------------------------------

  /**
   * 核对 CLI 自报的工作目录与我们记下的是否一致（SPEC §2 约束 4 的**运行时执法点**）。
   *
   * 光把 cwd 写进事件只做到了"事后可审计"。约束 4 一旦被破坏，症状是
   * "resume 了但上下文是空的"——Claude Code 按目录找会话，目录错了就当新会话开，
   * 不报任何错。等人察觉时已经白烧了一堆额度。所以这里当场比对并报错误事件。
   *
   * 只告警不阻断：CLI 报的路径可能因符号链接/短路径而与我们记的形式不同，
   * 贸然中止会把一个"可能只是写法不同"的情况升级成停机。
   */
  private assertRunningInRecordedCwd(agent: AgentRecord, reportedCwd: string | null): void {
    if (reportedCwd === null) return;
    const normalize = (value: string): string => {
      // Windows 上盘符大小写与分隔符写法都可能不同，比对前先归一
      let resolved = path.resolve(value);
      try {
        resolved = fs.realpathSync.native(resolved);
      } catch {
        /* 目录刚被删之类，退回未解析的形式比较 */
      }
      return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
    };
    if (normalize(reportedCwd) === normalize(agent.cwd)) return;

    this.track(
      this.options.eventLog.append({
        type: AGENT_EVENT_TYPES.error,
        actor: ACTOR_KERNEL,
        agentId: agent.id,
        teamId: agent.teamId,
        projectId: agent.projectId,
        payload: {
          vendor: agent.vendor,
          message:
            `CLI 报告它跑在 ${reportedCwd}，而该 Agent 记录的工作目录是 ${agent.cwd}。` +
            `会话按项目目录作用域（SPEC §2 约束 4），目录不符会导致 resume 静默开成新会话、上下文丢失。`,
          detail: 'cwd_mismatch',
          reportedCwd,
          recordedCwd: agent.cwd,
        },
      }),
    );
  }

  private async handleNormalizedEvent(agentId: string, event: NormalizedEvent): Promise<void> {
    try {
      const agent = await this.store.findById(agentId);
      if (agent === null) return;

      // 会话真的建起来了：此后重启一律走 resume（SPEC §2 约束 4）
      if (event.kind === 'session') {
        if (!agent.sessionEstablished || agent.sessionId !== event.sessionId) {
          await this.store.update(agentId, {
            sessionId: event.sessionId,
            sessionEstablished: true,
          });
        }
        this.assertRunningInRecordedCwd(agent, event.cwd);
      }
      // 一个回合正常结束就把重试计数清零：重试上限是防"起不来"，
      // 不该把一个跑了半天、偶尔崩一次的 Agent 累计到上限。
      if (event.kind === 'turn_end' && event.ok && agent.resumeAttempts > 0) {
        await this.store.update(agentId, { resumeAttempts: 0, lastError: null });
      }

      await this.options.eventLog.append(toKernelEventInput(agent, event));
    } catch (error) {
      this.options.onError?.(error);
    }
  }

  /**
   * 进程退出的处置（SPEC §6：有限次 resume 重试 → 仍失败则标异常 + 通知人）。
   */
  private async handleExit(
    agentId: string,
    session: AgentSession | null,
    exit: SessionExit,
  ): Promise<void> {
    const entry = this.running.get(agentId);
    const intentional = exit.intentional || entry?.stopping === true;
    // 只在登记的还是**这一个**会话时才摘除：一次迟到的退出回调若无脑 delete，
    // 会把刚刚重试拉起来的新进程从台账上抹掉，之后既停不掉也监督不到。
    if (entry !== undefined && (session === null || entry.session === session)) {
      this.running.delete(agentId);
    }

    try {
      const agent = await this.store.findById(agentId);
      if (agent === null) return;

      await this.options.eventLog.append({
        type: AGENT_EVENT_TYPES.processExited,
        actor: ACTOR_KERNEL,
        agentId,
        teamId: agent.teamId,
        projectId: agent.projectId,
        payload: {
          vendor: agent.vendor,
          code: exit.code,
          signal: exit.signal,
          intentional,
          stderrTail: exit.stderrTail.slice(-2000),
        },
      });

      if (intentional || this.shuttingDown) return;

      await this.withLock(agentId, () => this.retryAfterCrash(agentId, exit));
    } catch (error) {
      this.options.onError?.(error);
    }
  }

  private async retryAfterCrash(
    agentId: string,
    exit: Pick<SessionExit, 'code' | 'signal' | 'stderrTail'>,
  ): Promise<void> {
    const agent = await this.store.findById(agentId);
    if (agent === null || agent.state === 'disabled' || agent.state === 'error') return;
    if (this.running.has(agentId)) return; // 别的路径已经把它拉起来了

    const attempt = agent.resumeAttempts + 1;
    const describeExit = exit.signal
      ? `被信号 ${exit.signal} 终止`
      : `退出码 ${exit.code}`;

    if (attempt > this.settings.maxResumeRetries) {
      const message =
        `Agent "${agent.name}" 连续 ${this.settings.maxResumeRetries} 次 resume 重试后仍无法运行` +
        `（最后一次${describeExit}），已标为异常并停止自动重启。`;
      await this.store.update(agentId, { state: 'error', lastError: message });

      await this.options.eventLog.append({
        type: AGENT_EVENT_TYPES.processFailed,
        actor: ACTOR_KERNEL,
        agentId,
        teamId: agent.teamId,
        projectId: agent.projectId,
        payload: {
          vendor: agent.vendor,
          attempts: this.settings.maxResumeRetries,
          code: exit.code,
          signal: exit.signal,
          stderrTail: exit.stderrTail.slice(-2000),
        },
      });
      // Inbox 是对 notification.* 的投影（SPEC §4），所以通知走独立事件类型
      await this.options.eventLog.append({
        type: NOTIFICATION_EVENT_TYPES.agentFailed,
        actor: ACTOR_KERNEL,
        agentId,
        teamId: agent.teamId,
        projectId: agent.projectId,
        payload: {
          needsHuman: true,
          severity: 'error',
          agentName: agent.name,
          vendor: agent.vendor,
          message,
          hint: `排查后执行 \`coagent agent wake ${agent.name}\` 恢复。`,
        },
      });
      this.options.onLog?.(message);
      return;
    }

    await this.store.update(agentId, {
      resumeAttempts: attempt,
      lastError: `第 ${attempt} 次重试：上次${describeExit}`,
    });

    // 线性退避：连续崩溃时别把 CPU 和额度都烧在疯狂重启上
    await new Promise((resolve) => setTimeout(resolve, this.settings.resumeBackoffMs * attempt));
    if (this.shuttingDown) return;

    const fresh = await this.store.findById(agentId);
    if (fresh === null || fresh.state === 'disabled' || fresh.state === 'error') return;

    this.options.onLog?.(`Agent ${fresh.name} 意外退出（${describeExit}），第 ${attempt} 次 resume 重试…`);
    try {
      await this.startProcess(fresh, 'retry');
    } catch (error) {
      this.options.onError?.(error);
      // 拉不起来（比如 CLI 被卸载了）也要走完重试计数，否则会在这里静默卡死
      this.track(
        this.handleExit(agentId, null, {
          code: null,
          signal: null,
          intentional: false,
          stderrTail: error instanceof Error ? error.message : String(error),
        }),
      );
    }
  }

  // -------------------------------------------------------------------------
  // 停机
  // -------------------------------------------------------------------------

  /**
   * 停掉全部子进程。
   *
   * 内核停机必须走这里：留下的 CLI 进程会变成孤儿，继续占内存、
   * 而且下次启动时会有两个进程抢同一份会话存档。
   */
  async stopAll(): Promise<void> {
    this.shuttingDown = true;
    const ids = [...this.running.keys()];
    await Promise.all(ids.map((id) => this.stopProcess(id, 'shutdown')));
    // 必须等在途的事件落库与退出处置跑完再返回：调用方紧接着就会关数据库连接池，
    // 半路发查询会让停机流程整个挂住（本条曾在测试里表现为"stopAll 之后 close 永不返回"）。
    await this.drain();
  }
}
