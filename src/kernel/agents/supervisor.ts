import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { CoagentError } from '../../shared/errors.js';
import { newId } from '../../shared/ids.js';
import type { DataPaths } from '../../shared/paths.js';
import type { Queryable } from '../db/queryable.js';
import type { EventLog } from '../events/event-log.js';
import { ACTOR_HUMAN, ACTOR_KERNEL, isHumanActor, type KernelEvent } from '../events/types.js';
import type { AdapterRegistry } from '../adapters/registry.js';
import type {
  AgentSession,
  AgentSpawnSpec,
  NormalizedEvent,
  PermissionPolicy,
  SessionExit,
  VendorId,
} from '../adapters/types.js';
import { approvalRefusalError } from '../adapters/approval.js';
import type { ApprovalGate } from '../approvals/gate.js';
import { fingerprint, IdempotencyGuard, SerialChains } from '../events/idempotency.js';
import type { VendorPoolGate } from '../quota/pool.js';
import { composeSystemPrompt } from '../prompts/protocol.js';
import { renderDynamicLayer, type DynamicContext } from '../prompts/dynamic.js';
import {
  renderMessagePacket,
  renderTeamChannelMessage,
  type InjectionReason,
  type PendingMessage,
} from '../prompts/injection.js';
import { TEAM_EVENT_TYPES } from '../teams/events.js';
import { AGENT_HOME_NOTE_FILES, renderAgentHomeNotes } from '../prompts/agent-home.js';
import { AgentStore } from './store.js';
import { AGENT_EVENT_TYPES, NOTIFICATION_EVENT_TYPES, toInjectedMessageEvent, toKernelEventInput } from './events.js';
import { wakesOnMessage, type AgentRecord, type AgentState, type CreateAgentInput, type ListAgentsFilter } from './types.js';

/**
 * Agent 进程监督者（SPEC §6）。
 *
 * 职责就三件：
 *   1. 把 Agent 的当前态（活/睡/停用/异常、会话 id、工作目录）维护在 DB 里；
 *   2. 把适配器吐出来的归一化事件挂上关联字段写进事件日志；
 *   3. 进程意外退出时**有限次 resume 重试**，耗尽则标异常并通知人。
 *
 * 外加一道厂商池闸门（11 号票）：每个新回合起之前先问 {@link VendorPoolGate}
 * 拿并发位，池满或冻结就排队等位——额度按厂商账号共享（SPEC §2 约束 2），
 * "同时在跑几个回合"必须有单一执法点。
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
  /**
   * 默认**静态**审批策略（SPEC §2 约束 5 的最小公约数）。
   *
   * 逐操作审批不在这里配：它按厂商能力分支，由 {@link AgentSupervisorOptions.approvals}
   * 那个网关逐次决定，见 startProcess。混进这里的话，一份 `defaultPermission`
   * 会同时表达"文件编辑要不要我点头"与"危险操作要不要**人**点头"两件不同的事。
   */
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
   * 每个 Agent 在自己 cwd 之外还必须能读写的目录，原样传给适配器
   * （为什么非有不可见 {@link AgentSpawnSpec.additionalDirectories}）。
   *
   * 实际内容是任务目录**根** `~/.coagenthub/tasks/` 与 worktrees **根**
   * `~/.coagenthub/worktrees/`（07 号票路线 C），而不是"当前这个任务的目录"：
   * 可访问目录只能在拉进程时定死，而进程是常驻的、先于任何派单存在（SPEC §6）。
   * 逐任务收窄就得每次派单都重启 Agent，既毁掉常驻形态也丢掉会话上下文。
   *
   * 代价要说清楚：一个 Worker 因此能读到别的任务的目录、别的任务的 worktree。
   * SPEC §8.2 把这一层定为"约定 + 观察者警告"（提示词里写规矩、内核 watch 目录
   * 发警告），而那个观察者是 09 号票的事，**目前尚未落地**——也就是说眼下这里
   * 只有约定。worktree 侧另有结构性隔离：不同工作目录、独立 index、独立 HEAD、
   * 分支互斥（设计 07 §八）。
   */
  additionalDirectories?: string[];
  /**
   * 空闲多久自动优雅休眠（SPEC §6），0 = 关闭。由 {@link AgentSupervisor.sleepIdleAgents}
   * 消费，而调用它的是内核周期监控器（见 agents/monitor.ts）——监督者自己不持有定时器，
   * 定时器全部集中在监控器里，停机时只有一处要收。
   */
  idleTimeoutMs?: number;
  /**
   * 一个回合最多允许**完全没有任何输出**多久，超了就当它已经结束并把队列冲出去。
   *
   * 量的是"静默时长"而不是"回合总时长"：这个 Agent 只要还在出声（文本、思考、
   * 工具调用……任意一条归一化事件），时钟就往后推。写成总时长的话，一个跑了半小时、
   * 一路都在调工具的真实编码回合会被误判成"挂住了"，排队的消息被塞进一个仍在跑的
   * 回合——正是排队语义要防的串台。
   *
   * 兜的是"CLI 不发终结事件"这类故障（钩子挂住、某家 CLI 的流不完整、归一化器
   * 没认出新版本的终结行）。没有它的话，症状是这个 Agent 从此再也收不到任何消息
   * ——所有后来的消息都排在一个永不结束的回合后面，而平台一声不吭。0 = 关闭。
   */
  turnWatchdogMs?: number;
}

/**
 * 回合边界观察者（09 号票）。由 {@link TaskDirOwnershipObserver} 与
 * {@link ProjectDagObserver} 组合而成，见 daemon.ts 的装配。
 *
 * **两个钩子都不许抛、不许阻塞回合**：观察者是旁观者，它出问题不该让 Agent
 * 停工。调用方用 track() 排后台任务，异常进 onError。
 */
export interface TurnBoundaryObserver {
  onTurnStart(agentId: string): Promise<void>;
  onTurnEnd(agentId: string): Promise<void>;
  /**
   * 丢掉这个 Agent 的回合基线，不做对比。
   *
   * 只在看门狗回收卡死回合时调（{@link AgentSupervisor.releaseStuckTurns}）：
   * 那种回合没有可信的结束时刻。可选，缺了只是多留一份基线。
   */
  forgetTurn?(agentId: string): void;
}

export interface AgentSupervisorOptions {
  db: Queryable;
  eventLog: EventLog;
  registry: AdapterRegistry;
  settings: SupervisorSettings;
  /**
   * 回合边界观察者（09 号票；SPEC §8.2 的目录所有权观察、§8.5 的 DAG 观察）。
   *
   * 可选：观察者纯旁观，缺了的后果是没有警告，而不是行为出错。做成必填会逼着
   * 每个只验回合机制的测试都装配一套文件系统观察者，而它们与所有权毫无关系。
   */
  turnObserver?: TurnBoundaryObserver;
  /**
   * 厂商分池闸门（11 号票阶段二；SPEC §2 约束 2、§6）。
   *
   * 回合级门控的唯一判据：{@link flushPending} 在"将要为某 Agent 起新回合"的点
   * 先 `tryAcquireTurn(vendor)`，拿不到（池满或冻结）就回合不启、消息保持排队；
   * 回合结束/看门狗/进程退出时 `releaseTurn` 并冲该 vendor 的等位者。
   *
   * **必填**（红线"必填优于可选"）：做成可选的话，忘了装配的症状是"并发上限与
   * 冻结全部不生效且不报错"——恰好是 11 号票要堵的失败形态。测试里传
   * test/helpers/quota-gate.ts 的 FakeVendorPoolGate（默认全放行）即可。
   */
  pools: VendorPoolGate;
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
  /**
   * 收集动态层的事实（SPEC §9.2 三层裁剪的第三层：团队拓扑、频道、成员名单、
   * 当前任务上下文）。
   *
   * 与 mcpConfigFor 同款做成回调，理由不同：这些事实分布在**三个领域服务**里
   * （团队资产、协作空间、任务），而监督者刻意不认识它们——那条依赖一旦建立，
   * Agent 生命周期就与任务状态机绑死了（见 monitor.ts 顶部的说明）。
   * 由 daemon.ts 那一层组装，本文件只负责"每次拉进程都重新问一次"。
   *
   * 返回 undefined = 这个 Agent 没有可说的处境（独立 Worker、还没进任何空间、
   * 手上没活），此时**不注入这一层**而不是注入一段"（无）"。
   *
   * **失败不阻断拉起**：收集事实要查库，查库会失败，而"因为查不到队友名单所以
   * 起不来"是荒谬的权衡。失败时记一条错误事件并按无动态层继续（见 startProcess）。
   */
  dynamicContextFor?: (agent: AgentRecord) => Promise<DynamicContext | undefined>;
  /**
   * 逐操作审批网关（15 号票；SPEC §2 约束 5）。
   *
   * 不给 = 平台没有逐操作审批这回事（等价于 `approvalMode: 'off'`）。
   * 给了之后，每次拉进程都问它一次——问的是**这一次**（这家 CLI、这次有没有
   * 注入成 MCP），而不是一个启动时算好的全局布尔值。见 startProcess 的说明。
   */
  approvals?: ApprovalGate;
  /**
   * 用户数据目录布局（07 号票路线 C 的 per-Agent 家目录要用 `agents` 根，
   * 写进家目录的指令文件要引用 `tasks` / `worktrees` 根）。
   *
   * 生产装配（daemon.ts）必填。**缺了不拦构造、拦使用**：只在创建 Agent 且调用方
   * 省略 cwd 时抛 `internal`——显式给 cwd 的路径（Manager、测试）不依赖它，
   * 不让一个只有默认家目录才用得上的依赖卡住所有既有装配。
   */
  paths?: DataPaths;
  onLog?: (message: string) => void;
  onError?: (error: unknown) => void;
}

/** 一个在跑的 Agent 进程。 */
interface RunningAgent {
  session: AgentSession;
  /** 这家 Agent 的厂商——回合位的占与释都按它记到对应厂商池上（11 号票）。 */
  vendor: VendorId;
  /** true 表示这次退出是我们自己要求的，不该触发 resume 重试 */
  stopping: boolean;
  /**
   * 这个 Agent 正在跑一个回合。
   *
   * 它是"打断 vs 排队"的判据（SPEC §6）：回合中到达的消息一律排队，回合结束
   * （`turn_end` 归一化事件）后统一按"历史区 + 当前消息"注入。
   * 刻意用**归一化事件**判定而不是"进程在不在"——一次性形态的进程在回合间隙
   * 本来就不在，用进程判会把每条消息都当成"空闲时到达"，排队语义直接失效。
   */
  turnInFlight: boolean;
  /** 当前回合的开始时刻（epoch ms）；回合看门狗据此判定"这个回合是不是挂住了"。 */
  turnStartedAt: number;
  /**
   * 当前真正交给 CLI 执行的那条消息。
   *
   * 不能从消费游标反推：游标在 `session.send` 兑现后就前移，而此时回合仍在执行；
   * 也不能取队列最后一条：B 在 A 回合中排队时，A 发起的审批仍必须归到 A 的会话。
   */
  turnCorrelation: AgentTurnCorrelation | null;
  /**
   * `--interrupt` 已经写进 CLI、但前一回合尚未发 turn_end 的后继关联。
   * 不能立刻覆盖 turnCorrelation：旧回合的迟到审批仍属于旧会话。
   */
  pendingInterruptCorrelations: AgentTurnCorrelation[];
}

/** 一次 Agent 回合与触发消息之间的稳定关联。 */
export interface AgentTurnCorrelation {
  messageSeq: number;
  taskId: string | null;
  conversationId: string | null;
}

/** {@link AgentSupervisor.sleepIdleAgents} 的结果，供监控器写日志。 */
export interface IdleSweepResult {
  slept: string[];
}

const DEFAULT_PERMISSION: PermissionPolicy = { mode: 'accept-edits' };

/**
 * 一次补投/排队冲洗最多带多少条历史。
 *
 * 有上限是必须的：一个休眠了一整天的 Agent 可能积了上百条消息，全塞进一次注入
 * 会把上下文撑爆，而"上下文撑爆"的症状是模型开始胡乱回答，比丢消息更难查。
 * 超出的部分留在游标后面，下一个回合结束时继续投。
 */
const MAX_PACKET_MESSAGES = 50;

interface PendingRead {
  messages: PendingMessage[];
  /** 已逐条检查过（已投递或有持久取消标记）的最高 message.user seq。 */
  observedSeq: number;
}

function emergencyMessageCancellationKey(agentId: string, messageSeq: number): string {
  return `agent-message-emergency-cancel:${agentId}:${messageSeq}`;
}

/** 谁有权打断一个正在跑的回合（SPEC §6：**Agent 间永不互相打断**）。 */
function mayInterrupt(actor: string): boolean {
  return isHumanActor(actor) || actor === ACTOR_KERNEL;
}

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
  /** 急停代际使已经排队的旧操作失效；计数器覆盖并发急停。 */
  private readonly emergencyEpoch = new Map<string, number>();
  private readonly emergencyFences = new Map<string, number>();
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
  /**
   * per-Agent 的回合边界串行链（见 {@link notifyTurnBoundary}）。
   *
   * 与 {@link eventChains} 分开：观察者的钩子会读一整棵任务目录，排进事件链
   * 就等于让每条 CLI 输出的后处理都排在一次全目录扫描后面。
   */
  private readonly turnBoundaryChains = new Map<string, Promise<unknown>>();
  private shuttingDown = false;
  /** 客户端幂等（SPEC §10：全员幂等）。实现见 kernel/events/idempotency.ts。 */
  private readonly idempotency: IdempotencyGuard;
  /**
   * create 的 per-名字串行链（11 号票评审）：Agent 还没建出来，per-Agent 锁
   * 无处可挂，而并发同键 create 不能靠名称唯一约束兜底（见 create 的说明）。
   */
  private readonly createChains = new SerialChains();
  /**
   * 被厂商池闸门拦下、正在等位的 Agent（agentId → vendor）。
   *
   * 等位期间它同时被记进池的 pending 计数（`adjustPending(+1)`，见
   * {@link markPoolWaiting}）——台账管"位空出来时冲谁"，计数管"快照与冻结通知
   * 里压着几单"，两者必须同生同灭，不然快照会撒谎。
   */
  private readonly poolWaiters = new Map<string, VendorId>();
  /** quota.unfrozen 事件订阅的退订函数（解冻后要冲该 vendor 的等位者）。 */
  private detachQuotaUnfrozen: (() => void) | null = null;

  constructor(private readonly options: AgentSupervisorOptions) {
    // 运行时再拦一道（红线"必填或缺了 throw"）：JS 调用方绕过类型时，
    // 缺了闸门等于"并发上限与冻结全部不生效且不报错"，必须在这里就炸。
    if (options.pools === undefined || options.pools === null) {
      throw new CoagentError(
        'internal',
        'AgentSupervisor 缺必填依赖 pools（VendorPoolGate）：没有它，厂商并发上限与' +
          '额度冻结对回合调度全部不生效且不报错——这正是 11 号票要堵的失败形态。',
      );
    }
    this.store = new AgentStore(options.db);
    this.idempotency = new IdempotencyGuard(options.eventLog);
    // 解冻（到期 releaseExpired 或人工 forceUnfreeze）的唯一信号是这条通知事件——
    // 池不认识监督者，监督者也不该轮询池。订上它，"解冻后压着单的 Agent 永远不被冲"
    // 这个坑就不存在。到期解冻走 monitor.sweep → 池 → 这条事件 → 这里，同一条路。
    this.detachQuotaUnfrozen = options.eventLog.subscribe((event) => {
      if (event.type !== NOTIFICATION_EVENT_TYPES.quotaUnfrozen) return;
      const vendor = event.payload.vendor;
      if (typeof vendor !== 'string') return;
      this.drainPoolWaiters(vendor as VendorId);
    });
  }

  private get settings(): SupervisorSettings {
    return this.options.settings;
  }

  /** 登记一个在途的后处理，供停机时收口。 */
  /**
   * 把回合边界通知排成后台任务。
   *
   * 刻意不 await、不进 per-Agent 锁：观察者要读文件系统、查数据库，而这两个钩子
   * 分别挂在"消息刚写向 CLI"与"事件链处理 turn_end"两条热路径上。同步等它的话，
   * 一个慢磁盘就能拖慢每一个回合；进锁的话，onTurnEnded 那段注释里说的死锁会回来。
   *
   * **但同一个 Agent 的边界通知必须串起来。** onTurnStart 要跑两条 DB 查询加一串
   * readdirSync/statSync；回合极短时（CLI 立刻报错退出、假 CLI 秒回、人当场打断）
   * onTurnEnd 会先跑完：它 `opened.get(agentId)` 拿到 undefined，直接返回空清单——
   * 这一回合的越权写一条都不查，随后迟到的 onTurnStart 再把基线写进表里，留到下一个
   * 回合去误伤。串行化不改变"不阻塞回合"这一点：链本身仍然是后台任务。
   */
  private notifyTurnBoundary(phase: 'start' | 'end' | 'forget', agentId: string): void {
    const observer = this.options.turnObserver;
    if (observer === undefined) return;
    const previous = this.turnBoundaryChains.get(agentId) ?? Promise.resolve();
    const next = previous.then(async () => {
      if (phase === 'start') return observer.onTurnStart(agentId);
      if (phase === 'end') {
        await observer.onTurnEnd(agentId);
        return;
      }
      observer.forgetTurn?.(agentId);
    });
    // 链上一环失败不能截断后面的：吞掉异常的是这条"接着排"的引用，
    // track() 那份仍然会把它报进 onError。
    this.turnBoundaryChains.set(
      agentId,
      next.catch(() => undefined),
    );
    this.track(next);
  }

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

  private beginEmergency(agentId: string): void {
    this.emergencyEpoch.set(agentId, (this.emergencyEpoch.get(agentId) ?? 0) + 1);
    this.emergencyFences.set(agentId, (this.emergencyFences.get(agentId) ?? 0) + 1);
  }

  private endEmergency(agentId: string): void {
    this.emergencyEpoch.set(agentId, (this.emergencyEpoch.get(agentId) ?? 0) + 1);
    const remaining = (this.emergencyFences.get(agentId) ?? 1) - 1;
    if (remaining <= 0) this.emergencyFences.delete(agentId);
    else this.emergencyFences.set(agentId, remaining);
  }

  private assertEmergencyNotActive(agentId: string): number {
    if ((this.emergencyFences.get(agentId) ?? 0) > 0) {
      throw new CoagentError(
        'conflict',
        `Agent ${agentId} 正在急停；本次消息不会在急停期间重新唤醒它。`,
        { details: { agentId, emergency: true } },
      );
    }
    return this.emergencyEpoch.get(agentId) ?? 0;
  }

  private async assertEmergencyEpoch(agentId: string, expected: number): Promise<void> {
    if (
      (this.emergencyFences.get(agentId) ?? 0) === 0 &&
      (this.emergencyEpoch.get(agentId) ?? 0) === expected
    ) {
      return;
    }
    // 旧操作若已经在 fence 建立前拉起了新会话，必须自己把它收掉再失败。
    await this.stopProcess(agentId, 'emergency');
    await this.transition(
      agentId,
      ['active'],
      'sleeping',
      '并发急停取消了旧操作；保持休眠，等待显式恢复',
    );
    throw new CoagentError(
      'conflict',
      `Agent ${agentId} 的旧操作被并发急停取消；稍后显式重试可重新唤醒。`,
      { details: { agentId, emergency: true } },
    );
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

  /**
   * 这个团队里活着的 Leader（SPEC §5：一个团队一个 Leader；06 号票）。
   *
   * 透传到 store，因为"什么算活着"的判据必须与迁移 009 那条唯一索引同源
   * （见 {@link AgentStore.liveLeadersOf}）。团队域经 `TeamAgentPort` 用它做
   * 友好前置检查，真正的执法者是那条索引。
   */
  liveLeaders(teamId: string): Promise<AgentRecord[]> {
    return this.store.liveLeadersOf(teamId);
  }

  /** 当前子进程 pid；没跑就是 null。测试与 `/api/status` 用。 */
  processIdOf(agentId: string): number | null {
    return this.running.get(agentId)?.session.pid ?? null;
  }

  /**
   * 当前回合的触发消息；没有在执行回合就返回 null。
   *
   * 这是审批桥唯一需要的只读缝。返回副本，避免 HTTP/MCP 层意外改写监督者状态。
   */
  currentTurnCorrelation(agentId: string): AgentTurnCorrelation | null {
    const correlation = this.running.get(agentId)?.turnCorrelation ?? null;
    return correlation === null ? null : { ...correlation };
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

  /**
   * 创建 Agent。`options.idempotencyKey` 给了就是一次幂等调用（SPEC §10）：
   * 同键重放直接返回第一次建出来的那条记录，**不会**再建一个同名 Agent——
   * Manager 的 `spawn_worker` 重放不重复起人就靠它。主体取 Agent 名（名字唯一），
   * 于是"同键同名"命中、"同键但换了名字"不会被静默回放成上一个。
   *
   * 幂等判定排在 per-名字的串行链里（11 号票评审）：IdempotencyGuard 是
   * "先查再做再记"，两个并发的同键 create 会双双查不到记录、各跑一遍 doCreate，
   * 第二个撞名称唯一约束报 conflict 而不是回放第一个的结果——与 sleep/wake 的
   * 锁内幂等 guard 不一致。名字唯一，按名字串行化之后重放走的就是正常命中路径。
   */
  async create(
    input: CreateAgentInput,
    options: { actor?: string; idempotencyKey?: string | null } = {},
  ): Promise<AgentRecord> {
    return this.createChains.run(`agent_create:${input.name}`, () =>
      this.idempotency.run(
        'agent_create',
        {
          callerId: options.actor ?? ACTOR_HUMAN,
          subjectId: input.name,
          key: options.idempotencyKey ?? null,
        },
        () => this.doCreate(input),
      ),
    );
  }

  private async doCreate(input: CreateAgentInput): Promise<AgentRecord> {
    // 07 号票路线 C：省略 cwd 时分配 per-Agent 平台家目录（<agents>/<agentId>/），
    // 恒定不变、永不在任务收尾时删除。家目录按 agentId 命名，所以 id 要在这里先定死，
    // 并一路传进 store.create（K1：cwd 落库后没有任何更新通道，不能先建记录再补）。
    let id: string | undefined;
    let cwd: string;
    let homeToEnsure: string | null = null;
    if (input.cwd === undefined) {
      if (this.options.paths === undefined) {
        throw new CoagentError(
          'internal',
          '监督者未装配数据目录布局（paths），无法分配 per-Agent 家目录；' +
            '请显式给 cwd，或在装配处注入 config.paths。',
          { details: { name: input.name } },
        );
      }
      id = newId('agent');
      cwd = path.join(this.options.paths.agents, id);
      // 只记账，先不落盘：家目录要等 probe 通过之后才建（见下方），
      // 否则"CLI 没装/没登录"的拒绝路径会留下一个没人用的孤儿家目录。
      homeToEnsure = cwd;
    } else {
      cwd = path.resolve(input.cwd);
      // 硬检查保留：显式 cwd 必须事先存在（省略 cwd 的家目录由 ensureAgentHome 建）。
      if (!fs.existsSync(cwd)) {
        throw new CoagentError(
          'precondition_failed',
          `工作目录不存在：${cwd}。CLI 会话按项目目录作用域（SPEC §2 约束 4），目录必须先存在。`,
          { details: { cwd } },
        );
      }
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

    // probe 通过、家目录落盘：建家目录挪在 probe 之后、store.create 之前——
    // 早于此，probe 失败会留孤儿家目录；晚于此，记录落库了但三件套没写，
    // 是个"看着正常、其实没生效"的家。
    if (homeToEnsure !== null) {
      this.ensureAgentHome(id!, input, homeToEnsure);
    }

    // 会话 id 先定死再拉进程：CLI 的 init 晚于首条消息才发，
    // 靠回报取 id 会在早期崩溃时永久丢掉续接能力（见 adapters/types.ts）。
    const agent = await this.store.create({
      ...input,
      ...(id !== undefined ? { id } : {}),
      cwd,
      sessionId: randomUUID(),
    });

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
      // 经 transition 而不是直接写 store：不发状态事件的话，`coagent agent logs`
      // 上只看得到一条 created 然后戛然而止，那句 lastError 只活在 agents 表里。
      await this.transition(
        agent.id,
        ['sleeping', 'active'],
        'error',
        `创建时启动失败：${message}`,
      ).catch(() => undefined);
      await this.store
        .update(agent.id, { lastError: `创建时启动失败：${message}` })
        .catch(() => undefined);
      throw error;
    }
  }

  /**
   * 建好 per-Agent 平台家目录并写入三家指令文件（07 号票路线 C，§十五 C1 平台层）。
   *
   * 只在"调用方省略 cwd"这条路上调用：显式 cwd（Manager 的家、人指定的目录）
   * 不是平台自管的家目录，往里写文件是越界。内容出自 prompts 层且只有陈述句——
   * 措辞纪律见 prompts/agent-home.ts 顶部。
   *
   * 失败（权限、盘满）直接往上抛：create 会把 Agent 标成 error 并把原因写进
   * lastError，而不是落一个"看着正常、其实三件套没写"的家目录——写了没生效
   * 且不报错是红线。
   */
  private ensureAgentHome(agentId: string, input: CreateAgentInput, homeDir: string): void {
    const paths = this.options.paths;
    if (paths === undefined) {
      throw new CoagentError('internal', 'ensureAgentHome 调用前必须先装配 paths', {
        details: { agentId },
      });
    }
    fs.mkdirSync(homeDir, { recursive: true });
    const notes = renderAgentHomeNotes({
      agentName: input.name,
      role: input.role ?? 'worker',
      homeDir,
      tasksRoot: paths.tasks,
      worktreesRoot: paths.worktrees,
    });
    for (const relative of AGENT_HOME_NOTE_FILES) {
      const target = path.join(homeDir, relative);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, notes, 'utf8');
    }
  }

  /**
   * 优雅休眠（SPEC §6：无进程 + 会话存档，消息可唤醒）。
   *
   * `reason` 会进状态迁移事件。它不是装饰：Manager 的 `sleep_agent` 工具描述里
   * 写着"会进事件日志"，不接的话那句话就是在对模型撒谎（"设了没生效"）。
   */
  async sleep(
    idOrName: string,
    reason?: string | null,
    options: { actor?: string; idempotencyKey?: string | null } = {},
  ): Promise<AgentRecord> {
    const agent = await this.store.resolve(idOrName);
    if (agent.state === 'disabled') {
      throw new CoagentError(
        'conflict',
        `Agent "${agent.name}" 已被停用（disabled），它本来就没有进程，不需要休眠。` +
          `要让它重新可用请执行 \`coagent agent enable ${agent.name}\`。`,
        { details: { agentId: agent.id, state: agent.state } },
      );
    }
    return this.withLock(agent.id, async () =>
      this.idempotency.run(
        'sleep_agent',
        { callerId: options.actor ?? ACTOR_HUMAN, subjectId: agent.id, key: options.idempotencyKey ?? null },
        async () => {
          await this.stopProcess(agent.id, 'sleep');
          // 从 error 也允许睡：一个异常态的 Agent 被人手动"关掉"是合理动作，
          // 且 sleeping 与 error 都没有进程，这一步只是把它挪出"需人工处理"的队列。
          return this.transition(
            agent.id,
            ['active', 'sleeping', 'error'],
            'sleeping',
            reason ? `已休眠：${reason}` : '已休眠',
          );
        },
      ),
    );
  }

  /**
   * Immediately stop a set of Agent sessions without disabling them permanently.
   *
   * Authorization happens before resolving even an empty target set. That keeps
   * {@link mayInterrupt} as the single gate for every operation that can abort a
   * running turn. Targets are resolved before any process is stopped, avoiding a
   * partially-applied batch when one id is stale.
   */
  async emergencyStopMany(
    agentIds: readonly string[],
    options: { actor: string; reason?: string | null },
  ): Promise<AgentRecord[]> {
    if (!mayInterrupt(options.actor)) {
      throw new CoagentError(
        'invalid_request',
        `只有人和内核可以急停 Agent；调用方 ${options.actor} 没有打断权限。`,
        { details: { actor: options.actor } },
      );
    }

    const uniqueIds = [...new Set(agentIds)];
    const agents = await Promise.all(uniqueIds.map((agentId) => this.store.require(agentId)));
    for (const agent of agents) this.beginEmergency(agent.id);
    try {
      const results = await Promise.allSettled(
        agents.map(async (agent) => {
          // 不排在普通 FIFO 锁后：急停必须能打断一个卡在 session.send 的操作。
          await this.stopProcess(agent.id, 'emergency');
          await this.cancelPendingAtEmergency(agent.id);
          return this.transition(
            agent.id,
            ['active'],
            'sleeping',
            options.reason
              ? `已急停（${options.actor}）：${options.reason}`
              : `已急停（${options.actor}）`,
          );
        }),
      );
      const failed = results.find(
        (result): result is PromiseRejectedResult => result.status === 'rejected',
      );
      if (failed !== undefined) throw failed.reason;
      return results.map((result) => (result as PromiseFulfilledResult<AgentRecord>).value);
    } finally {
      for (const agent of agents) this.endEmergency(agent.id);
    }
  }

  /** 显式唤醒；异常态的 Agent 也从这里恢复（重试计数清零）。 */
  async wake(
    idOrName: string,
    options: { actor?: string; idempotencyKey?: string | null } = {},
  ): Promise<AgentRecord> {
    const agent = await this.store.resolve(idOrName);
    const emergencyEpoch = this.assertEmergencyNotActive(agent.id);
    if (agent.state === 'disabled') {
      throw new CoagentError(
        'conflict',
        `Agent "${agent.name}" 已被显式停用，不会被消息唤醒。` +
          `请先启用它：\`coagent agent enable ${agent.name}\`。`,
        { details: { agentId: agent.id, state: agent.state } },
      );
    }
    return this.withLock(agent.id, async () =>
      this.idempotency.run(
        'wake_agent',
        { callerId: options.actor ?? ACTOR_HUMAN, subjectId: agent.id, key: options.idempotencyKey ?? null },
        async () => {
          await this.assertEmergencyEpoch(agent.id, emergencyEpoch);
          // 重试计数与最近错误一起清零：wake 的语义就是"我处理过了，重新来过"。
          // 不清的话，一个从 error 恢复的 Agent 第一次崩溃就会立刻又被判耗尽。
          await this.store.update(agent.id, { resumeAttempts: 0, lastError: null, touchActive: true });
          const fresh = await this.store.require(agent.id);
          const live = await this.ensureRunning(fresh);
          await this.assertEmergencyEpoch(agent.id, emergencyEpoch);
          // 唤醒之后把欠着的消息补投出去（SPEC §7 断线补收）。没有这一步的话，
          // `coagent agent wake` 只是"把进程拉起来"，而它崩溃前没收到的那些派单
          // 会一直躺在事件日志里，任务永远停在 assigned。
          await this.flushPending(live.id, null, 'redelivered');
          return this.store.require(live.id);
        },
      ),
    );
  }

  /**
   * 显式停用（SPEC §6 的 Disabled 态：**消息不唤醒**，须人工启用）。
   *
   * 与 sleep 的区别是唯一且关键的：sleeping 会被下一条定向消息唤醒，disabled 不会。
   * 没有这条路径的话 SPEC §6 的三态就少一态——人想让某个 Agent 彻底别动
   * （在改它的 cwd、在排查它、或者纯粹不想让它烧额度）时只能删掉它。
   */
  async disable(idOrName: string, reason?: string | null): Promise<AgentRecord> {
    const agent = await this.store.resolve(idOrName);
    return this.withLock(agent.id, async () => {
      await this.stopProcess(agent.id, 'sleep');
      return this.transition(
        agent.id,
        ['active', 'sleeping', 'error', 'disabled'],
        'disabled',
        reason ? `已停用：${reason}` : '已停用，消息不会唤醒它',
      );
    });
  }

  /**
   * 解除停用。
   *
   * **默认不拉起进程**（`start: true` 才拉）：启用一个 Agent 与"让它现在就开始烧额度"
   * 是两件事。落到 sleeping 之后，下一条定向消息会自然唤醒它。
   */
  async enable(idOrName: string, options: { start?: boolean } = {}): Promise<AgentRecord> {
    const agent = await this.store.resolve(idOrName);
    if (agent.state !== 'disabled') {
      throw new CoagentError(
        'conflict',
        `Agent "${agent.name}" 当前是 ${agent.state}，不是停用态，无需启用。`,
        { details: { agentId: agent.id, state: agent.state } },
      );
    }
    return this.withLock(agent.id, async () => {
      const enabled = await this.transition(
        agent.id,
        ['disabled'],
        'sleeping',
        '已启用（休眠中，来消息会自动唤醒）',
      );
      if (options.start !== true) return enabled;
      const live = await this.ensureRunning(enabled);
      await this.flushPending(live.id, null, 'redelivered');
      return this.store.require(live.id);
    });
  }

  /**
   * Agent 请求人介入（SPEC §10 `request_human`）。
   *
   * 只做一件事：往事件日志写一条 `notification.*`，于是它出现在人的收件箱里
   * （SPEC §4：Inbox 是对 notification.* 的投影）。**不改任何状态**——
   * "暂停/急停/改派"那些真正的介入原语是 15 号票的事，这里不越界替它定语义。
   */
  async requestHuman(input: {
    agentId: string;
    question: string;
    context?: string | null;
    urgency?: 'info' | 'warn' | 'blocker';
    taskId?: string | null;
    conversationId?: string | null;
    idempotencyKey?: string | null;
  }): Promise<void> {
    const agent = await this.store.require(input.agentId);
    // 幂等（SPEC §10）：同键重放不再往人的收件箱里塞第二条一模一样的待办。
    // 主体取关联任务/会话 + **内容指纹**（照 tasks delegate 先例）：同一个问题上
    // 同键重试命中；同键同主体但换了个问题不会被静默回放吞掉（那会是一条人
    // 永远看不到的请求）。
    // 幂等判定排在 per-Agent 锁里（11 号票评审）：IdempotencyGuard 是"先查再做
    // 再记"，两个并发的同键调用会双双查不到记录，各往收件箱塞一条——双待办。
    await this.withLock(agent.id, () =>
      this.idempotency.run(
        'request_human',
        {
          callerId: input.agentId,
          subjectId: `${input.taskId ?? input.conversationId ?? '-'}:${fingerprint(
            input.question,
            input.context ?? '',
            input.urgency ?? '',
          )}`,
          key: input.idempotencyKey ?? null,
        },
        async () => {
          await this.options.eventLog.append({
            type: NOTIFICATION_EVENT_TYPES.humanRequested,
            actor: ACTOR_KERNEL,
            agentId: agent.id,
            teamId: agent.teamId,
            projectId: agent.projectId,
            ...(input.taskId ? { taskId: input.taskId } : {}),
            ...(input.conversationId ? { conversationId: input.conversationId } : {}),
            payload: {
              needsHuman: true,
              severity: input.urgency ?? 'info',
              agentName: agent.name,
              title: `${agent.name} 需要你决定：${input.question.slice(0, 80)}`,
              detail: input.context ? `${input.question}\n\n${input.context}` : input.question,
              hint: `回它一句：coagent say agent:${agent.name} "…"`,
            },
          });
          return { notified: true };
        },
      ),
    );
  }

  // -------------------------------------------------------------------------
  // 消息注入
  // -------------------------------------------------------------------------

  /**
   * 给 Agent 注入一条消息；休眠中的会先被唤醒并 resume 原会话（SPEC §7）。
   *
   * ## 三条投递语义，全部在这里执法（SPEC §6）
   *
   * 1. **默认排队**：Agent 正在跑一个回合时，消息不打断它，而是记进事件日志、
   *    等回合结束再按"历史区 + 当前消息"注入（见 {@link flushPending}）。
   * 2. **Agent 间永不互相打断**：`interrupt` 只有人与内核能用。一个 Agent 想打断
   *    另一个的话，这里直接报错——静默降级成排队会让调用方以为打断生效了。
   * 3. **异常态与停用态不自动唤醒**：前者会把一个反复崩溃的 Agent 变成额度黑洞
   *    （见 types.ts 关于 `error` 的裁决），后者是用户显式表达的意愿。
   *
   * ## 事件先落库，再投递
   *
   * 顺序不能反。先落库的话，投递失败/进程中途没了时那条消息仍然在日志里，
   * per-Agent 消费游标会在下次唤醒时把它补投出去；反过来则是彻底丢失。
   * 12 号票在 Codex 一次性形态上报的"回合中途崩溃 = 消息丢失"，修的就是这一条。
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
      /**
       * 已经落库的团队频道事件。提供时只复用本方法的唤醒/排队/补投链，
       * 不再复制一条 `agent.message.user`；调用方仍须提供 text 供端口替身记录。
       */
      sourceEvent?: KernelEvent;
    },
  ): Promise<AgentRecord> {
    const agent = await this.store.resolve(idOrName);
    const actor = message.actor ?? ACTOR_HUMAN;
    const emergencyEpoch = this.assertEmergencyNotActive(agent.id);

    // 用 `conflict`（409 / 退出码 4）而不是 `precondition_failed`（412 / 7），22 号票裁决：
    // 本项目里 precondition_failed 一路都指"环境前置依赖没满足"——Docker 没起、CLI 没装、
    // cwd 不存在，共同点是要人去环境里动手。而"这个 Agent 你自己停用了"是**对象当前状态
    // 与本次操作冲突**，跟环境毫无关系。混在同一个退出码里，脚本就没法区分"等 Docker 起来
    // 再重试"和"这个 Agent 被关了，重试一万次也没用"。SPEC §13 点名要求"冲突"有稳定退出码，
    // 这里正是那个冲突。同理适用于 sleep/wake/enable 的状态闸门。
    if (!wakesOnMessage(agent.state)) {
      throw new CoagentError(
        'conflict',
        agent.state === 'disabled'
          ? `Agent "${agent.name}" 已被停用（disabled），消息不会唤醒它。` +
            `要让它重新可用：\`coagent agent enable ${agent.name}\`。`
          : `Agent "${agent.name}" 处于异常态（${agent.lastError ?? '连续启动失败'}），已停止自动重启。` +
            `排查后用 \`coagent agent wake ${agent.name}\` 恢复。`,
        { details: { agentId: agent.id, state: agent.state, lastError: agent.lastError } },
      );
    }

    if (message.interrupt === true) {
      // SPEC §6：Agent 间永不互相打断。这是那条规矩的**唯一执法点**。
      if (!mayInterrupt(actor)) {
        throw new CoagentError(
          'invalid_request',
          `只有人和内核可以打断一个正在跑的回合（SPEC §6：Agent 间永不互相打断）。` +
            `调用方 ${actor} 的消息会照常排队，在对方这一回合结束后送达。`,
          { details: { agentId: agent.id, actor } },
        );
      }
      const capabilities = this.options.registry.get(agent.vendor).capabilities;
      if (!capabilities.interrupt) {
        // 能力不支持就明说，绝不静默降级成"排队"——用户以为打断了，实际没有
        throw new CoagentError(
          'invalid_request',
          `CLI 厂商 ${agent.vendor} 不支持回合中途打断，无法执行 --interrupt。`,
          { details: { vendor: agent.vendor, agentId: agent.id } },
        );
      }
    }

    if (message.sourceEvent !== undefined) {
      const recipient = String(message.sourceEvent.payload.recipient ?? '');
      if (
        message.sourceEvent.type !== TEAM_EVENT_TYPES.channelMessage ||
        message.sourceEvent.teamId !== agent.teamId ||
        recipient !== agent.id
      ) {
        throw new CoagentError(
          'invalid_request',
          'sourceEvent 必须是已解析给当前 Agent 的 team.channel.message。',
          {
            details: {
              agentId: agent.id,
              eventId: message.sourceEvent.id,
              eventType: message.sourceEvent.type,
              eventTeamId: message.sourceEvent.teamId,
              recipient,
            },
          },
        );
      }
    }

    // 先落库：频道入口已经持久化了唯一真相，普通 send 才在这里新建消息事件。
    const messageEvent =
      message.sourceEvent ??
      (await this.options.eventLog.append(
        toInjectedMessageEvent(agent, message.text, {
          actor,
          ...(message.interrupt !== undefined ? { interrupt: message.interrupt } : {}),
          ...(message.idempotencyKey !== undefined ? { idempotencyKey: message.idempotencyKey } : {}),
          ...(message.taskId !== undefined ? { taskId: message.taskId } : {}),
          ...(message.conversationId !== undefined ? { conversationId: message.conversationId } : {}),
        }),
      ));

    return this.withLock(agent.id, async () => {
      try {
        await this.assertEmergencyEpoch(agent.id, emergencyEpoch);
        const fresh = await this.store.require(agent.id);
        const busy = this.running.get(agent.id)?.turnInFlight === true;

        // 排队：不打断，也不为此拉进程。回合结束时 handleNormalizedEvent 会冲队列。
        if (busy && message.interrupt !== true) {
          // 频道事件本身已表达“谁在频道说了什么”；再写 queued 会让 team 投影
          // 为同一次人侧发言多出第二条记录。它仍会被 readPending 按 seq 补投。
          if (message.sourceEvent === undefined) {
            await this.options.eventLog.append({
              type: AGENT_EVENT_TYPES.messageQueued,
              actor: ACTOR_KERNEL,
              agentId: fresh.id,
              teamId: fresh.teamId,
              projectId: fresh.projectId,
              ...(message.taskId ? { taskId: message.taskId } : {}),
              ...(message.conversationId ? { conversationId: message.conversationId } : {}),
              payload: {
                from: actor,
                reason: 'turn_in_flight',
                note: '对方正在跑一个回合；本条消息会在回合结束后按「历史区 + 当前消息」注入',
              },
            });
          }
          return fresh;
        }

        // 它此刻有没有进程，决定了消息包该说"你刚才在忙"还是"你不在线"。
        // 判在 ensureRunning **之前**：之后就一律有进程了，措辞会永远是前者，
        // 而一个刚被唤醒的 Agent 收到"你正在跑上一个回合时…"是句假话。
        const wasRunning = this.running.has(fresh.id);
        await this.ensureRunning(fresh);
        await this.assertEmergencyEpoch(agent.id, emergencyEpoch);
        await this.flushPending(
          fresh.id,
          message.interrupt === true ? { interrupt: true } : null,
          wasRunning ? 'queued' : 'redelivered',
        );
        await this.assertEmergencyEpoch(agent.id, emergencyEpoch);
        return this.store.require(fresh.id);
      } catch (error) {
        if (this.isEmergencyConflict(error)) {
          await this.options.eventLog.append({
            type: AGENT_EVENT_TYPES.messageCancelled,
            actor: ACTOR_KERNEL,
            agentId: agent.id,
            teamId: agent.teamId,
            projectId: agent.projectId,
            ...(messageEvent.taskId ? { taskId: messageEvent.taskId } : {}),
            ...(messageEvent.conversationId ? { conversationId: messageEvent.conversationId } : {}),
            payload: {
              messageSeq: messageEvent.seq,
              messageEventId: messageEvent.id,
              reason: 'emergency_epoch_changed',
            },
            idempotencyKey: emergencyMessageCancellationKey(agent.id, messageEvent.seq),
          });
        }
        throw error;
      }
    });
  }

  // -------------------------------------------------------------------------
  // 消费游标与消息包注入（SPEC §6 排队注入 + §7 断线补收）
  // -------------------------------------------------------------------------

  /**
   * 把游标之后还没送到的消息一次性注入。**调用方必须持有该 Agent 的锁。**
   *
   * ## 一条代码路径同时解决三件事
   *
   * - 回合中排队的消息（SPEC §6）；
   * - 掉线/崩溃期间没送达的消息（SPEC §7 断线补收）；
   * - 一次性形态"回合中途崩溃"丢掉的那些（12 号票提出的归属问题）。
   *
   * 三者的共同形态都是"事件日志里有、CLI 那边没有"，判据只有一个：seq > deliveredSeq。
   * 做成三条路径的话，"到底哪些算没送到"会在三处慢慢分叉，而分叉的症状是消息偶尔重复
   * 或偶尔丢失——两种都极难复现。
   *
   * ## 补投是"至少一次"，不是"恰好一次"（10 号票裁决）
   *
   * 游标是在 `session.send` **兑现之后**才推进的。若内核恰好在 send 成功、游标未落库
   * 之间被杀，这条消息下次会被补投第二次。这是刻意选的方向：CLI 侧没有任何可用的
   * "这条我收过了"的应答，要做到恰好一次就得自己发明一套确认协议。而两种失败的代价
   * 不对称——重复一条派单，Worker 至多多回一句"这个我已经在做了"；丢一条派单，
   * 任务永远停在 assigned 且没有任何人知道。历史区的格式本身也在帮忙：重复的那条
   * 会带着原始时间戳出现在历史区里，模型看得出它是旧的。
   */
  private async flushPending(
    agentId: string,
    current: { interrupt: true } | null,
    reason: InjectionReason,
  ): Promise<void> {
    const entry = this.running.get(agentId);
    if (entry === undefined) {
      throw new CoagentError('internal', `Agent ${agentId} 的进程未能就绪`);
    }
    const agent = await this.store.require(agentId);
    const pendingRead = await this.readPending(agent);
    const pending = pendingRead.messages;
    if (pending.length === 0) {
      // 队列被别的路径清空了（急停作废等）：若它还在池的等位台账上，摘掉——
      // 不然 pending 计数会为一个永远不需要位的 Agent 继续撒谎。
      this.unmarkPoolWaiting(agent);
      if (pendingRead.observedSeq > agent.deliveredSeq) {
        await this.store.advanceDeliveredSeq(agentId, pendingRead.observedSeq);
      }
      return;
    }

    // 纯发布和发给其他成员的频道消息只是上下文：没有真正定向给自己的消息时，
    // 绝不能因此起一个回合，也不能推进游标（否则下一条真实指令来时上下文已丢）。
    const actionable = pending.filter((message) => message.contextOnly !== true);
    if (actionable.length === 0) {
      this.unmarkPoolWaiting(agent);
      return;
    }

    // 最新的可执行消息是“当前消息”；频道公告等其余内容都进历史区。
    const last = actionable[actionable.length - 1]!;
    const history = pending.filter((message) => message.seq !== last.seq);
    const text = renderMessagePacket(history, { text: last.text }, reason);

    const interruptsRunningTurn = current?.interrupt === true && entry.turnInFlight;

    // 厂商池闸门（11 号票阶段二；SPEC §2 约束 2、§6）：**将要起新回合**的点只有
    // 这里（所有路径——send / wake / 回合结束冲队列 / 崩溃补投 / 看门狗——都汇聚到
    // 这个函数）。拿不到位（池满或冻结）就回合不启、游标不动、消息保持排队，
    // 并把这个 Agent 记进等位台账；位空出来（releaseTurn）或解冻（quota.unfrozen
    // 事件）时 drainPoolWaiters 会重新走到这里。
    //
    // 打断一个**在跑**的回合不占新位：旧回合的位直接过继给后继（见
    // pendingInterruptCorrelations），onTurnEnded 的擢升分支也不放位——
    // 一放一收之间空出的窗口会让别家 Agent 抢进来，两家同时烧同一份额度。
    let acquiredPoolTurn = false;
    if (!interruptsRunningTurn) {
      if (!this.options.pools.tryAcquireTurn(agent.vendor)) {
        if (this.markPoolWaiting(agent)) {
          const snap = this.options.pools.poolSnapshot().find((s) => s.vendor === agent.vendor);
          await this.options.eventLog.append({
            type: AGENT_EVENT_TYPES.messageQueued,
            actor: ACTOR_KERNEL,
            agentId: agent.id,
            ...(last.source === 'team-channel' ? {} : { teamId: agent.teamId }),
            projectId: agent.projectId,
            payload: {
              from: last.actor,
              reason: snap?.frozen === true ? 'vendor_pool_frozen' : 'vendor_pool_full',
              vendor: agent.vendor,
              note:
                snap?.frozen === true
                  ? `厂商 ${agent.vendor} 的额度池处于冻结态；消息保持排队，解冻后自动起回合`
                  : `厂商 ${agent.vendor} 的并发池已满；消息保持排队，有回合结束空出位后自动起回合`,
            },
          });
        }
        return;
      }
      acquiredPoolTurn = true;
      this.unmarkPoolWaiting(agent);
    }

    // **回合标记必须在 send 之前立起来。** 放在 send 之后曾是一个真实的死锁：
    // 一个跑得飞快的 CLI 会在 send 兑现之前就把 turn_end 发出来，于是清标记的
    // onTurnEnded 先跑、立标记的这一行后跑——标记从此永远是 true，之后的每一条
    // 消息都排进一个永远不会结束的回合，这个 Agent 再也收不到任何东西。
    const nextCorrelation: AgentTurnCorrelation = {
      messageSeq: last.seq,
      taskId: last.taskId ?? null,
      conversationId: last.conversationId ?? null,
    };
    const previous = {
      turnInFlight: entry.turnInFlight,
      turnStartedAt: entry.turnStartedAt,
      turnCorrelation: entry.turnCorrelation,
      pendingInterruptCorrelations: [...entry.pendingInterruptCorrelations],
    };
    if (interruptsRunningTurn) {
      // B 已写向 CLI，但 A 还没发 turn_end：A 的迟到工具调用仍须关联 A。
      // 等 A 的终结事件到达时，onTurnEnded 再把关联原子交给 B。
      entry.pendingInterruptCorrelations.push(nextCorrelation);
    } else {
      entry.turnInFlight = true;
      entry.turnStartedAt = Date.now();
      entry.turnCorrelation = nextCorrelation;
      // 09 号票：回合开始，给这个 Agent 够得着的任务目录拍快照。排后台任务而不是
      // await——观察者读盘慢的话不能拖住投递，而快照晚拍几毫秒最多漏掉这几毫秒里
      // 的改动（那时 CLI 进程还没收到消息，不可能已经在写文件）。
      this.notifyTurnBoundary('start', agentId);
    }
    try {
      await entry.session.send({
        text,
        ...(current?.interrupt === true ? { interrupt: true } : {}),
      });
    } catch (error) {
      // 没送进去就不是一个回合。不回滚的话，一次投递失败会把这个 Agent 永久卡住。
      entry.turnInFlight = previous.turnInFlight;
      entry.turnStartedAt = previous.turnStartedAt;
      entry.turnCorrelation = previous.turnCorrelation;
      entry.pendingInterruptCorrelations = previous.pendingInterruptCorrelations;
      // 刚占的池位也要还：不还的话这次失败的投递会白占一个并发位，
      // 几次之后整池"看着满了其实没人跑"。
      if (acquiredPoolTurn) this.releasePoolTurn(agent.vendor);
      throw error;
    }

    // send 兑现 = 消息已被 CLI 受理（一次性形态是"已写进 stdin"）。现在才推游标——
    // 推早了，一次失败的投递会被记成"送到了"，那条消息从此没人会再投。
    //
    // 代价说清楚：CLI 快到在 send 兑现之前就跑完整个回合时，下面这条 delivered
    // 事件的 seq 会排在该回合的输出之后。它是一条记账事件（游标推到哪），
    // 人看的那条是先落库的 agent.message.user，所以时间流本身不会说谎。
    await this.store.advanceDeliveredSeq(agentId, pendingRead.observedSeq);
    await this.store.update(agentId, { touchActive: true });

    await this.options.eventLog.append({
      type:
        reason === 'redelivered'
          ? AGENT_EVENT_TYPES.messageRedelivered
          : AGENT_EVENT_TYPES.messageDelivered,
      actor: ACTOR_KERNEL,
      agentId,
      ...(last.source === 'team-channel' ? {} : { teamId: agent.teamId }),
      projectId: agent.projectId,
      payload: {
        count: pending.length,
        historyCount: history.length,
        fromSeq: pending[0]!.seq,
        toSeq: pendingRead.observedSeq,
        interrupt: current?.interrupt === true,
        reason,
      },
    });

    // 打断**真的执行了**才发这条（15 号票：介入动作要是结构化事件，GUI 靠它渲染）。
    //
    // 单独一条而不是只靠上面那个 `interrupt: true` 字段：GUI 的 A 型时间流要在
    // "人打断了它"这一刻画一条线，而按 payload 里的一个布尔值过滤事件，等于要求
    // 每个消费者都知道 messageDelivered 的 payload 形状。事件类型是给消费者看的
    // 索引，字段是细节——把一件独立的事藏在别人的字段里，最后一定有视图漏掉它。
    if (current?.interrupt === true) {
      await this.options.eventLog.append({
        type: AGENT_EVENT_TYPES.turnInterrupted,
        actor: ACTOR_KERNEL,
        agentId,
        teamId: agent.teamId,
        projectId: agent.projectId,
        payload: {
          vendor: agent.vendor,
          // 谁打断的：`mayInterrupt` 只放行人与内核，所以这里只可能是这两者之一
          by: last.actor,
          toSeq: last.seq,
          note: '当前回合已被打断，这条消息立即注入而不是排在回合之后',
        },
      });
    }
  }

  /**
   * 把这个 Agent 记进厂商池的等位台账，并把池的 pending 计数 +1。
   * 返回 true 表示**首次**记上（调用方只在这时落排队事件，重试撞闸不再重复落）。
   */
  private markPoolWaiting(agent: AgentRecord): boolean {
    if (this.poolWaiters.has(agent.id)) return false;
    this.poolWaiters.set(agent.id, agent.vendor);
    this.options.pools.adjustPending(agent.vendor, +1);
    return true;
  }

  /** 从等位台账摘掉（若在上面），池的 pending 计数同步 -1——两者同生同灭。 */
  private unmarkPoolWaiting(agent: AgentRecord): void {
    this.unmarkPoolWaitingById(agent.id);
  }

  /**
   * 按 id 摘：台账自己存着 vendor，Agent 记录已经没了（删除/异常/disabled
   * 早退分支）时也摘得了——台账与 pending 计数同生同灭的纪律不因此破例。
   */
  private unmarkPoolWaitingById(agentId: string): void {
    const vendor = this.poolWaiters.get(agentId);
    if (vendor === undefined) return;
    this.poolWaiters.delete(agentId);
    this.options.pools.adjustPending(vendor, -1);
  }

  /**
   * 释放一个回合位，并冲这家厂商的等位者。
   *
   * 冲的动作一律走后台任务（track + per-Agent 锁），与 onTurnEnded 冲队列同款
   * 理由：调用方可能正持着某个 Agent 的锁，同步重入会死锁。闸门在
   * {@link flushPending} 里会重新判一次，所以这里不需要知道"放出来的位够不够
   * 所有人"——够谁的就谁先起，剩下的继续等。
   */
  private releasePoolTurn(vendor: VendorId): void {
    this.options.pools.releaseTurn(vendor);
    this.drainPoolWaiters(vendor);
  }

  /** 冲一家厂商的全部等位者（位空出来时、解冻时）。 */
  private drainPoolWaiters(vendor: VendorId): void {
    for (const [agentId, waitingVendor] of [...this.poolWaiters.entries()]) {
      if (waitingVendor !== vendor) continue;
      this.track(this.retryPoolWaiter(agentId));
    }
  }

  /**
   * 重新尝试一个等位的 Agent。所有"局面可能变了"的分支都只是**返回**而不是
   * 报错：等位台账是易失的内存事实，任何一条保守路径（唤醒、下一条消息、
   * 下一次解冻）都会再次走到闸门。
   */
  private async retryPoolWaiter(agentId: string): Promise<void> {
    // stopAll 期间 stopProcess 还位 → drainPoolWaiters 会走到这里：ids 快照之后
    // 再拉起的是一个没人收尸的孤儿进程（与 retryAfterCrash 同款的停机早退）。
    if (this.shuttingDown) return;
    await this.withLock(agentId, async () => {
      if (this.shuttingDown) return; // 等锁期间停机了
      // 急停 fence 期间绝不替它拉进程——那是人对"别动"的显式表达
      if ((this.emergencyFences.get(agentId) ?? 0) > 0) return;
      const agent = await this.store.findById(agentId);
      // 记录没了/停用/异常：它不再需要位——台账与 pending 计数同生同灭，摘掉再走
      if (agent === null || agent.state === 'disabled' || agent.state === 'error') {
        this.unmarkPoolWaitingById(agentId);
        return;
      }
      const live = this.running.get(agentId);
      // 已经又起了回合：这个回合结束时会照常冲它自己的队列
      if (live !== undefined && live.turnInFlight) return;
      // 队列被别的路径清空了：只摘台账，不为空队列拉进程
      if ((await this.readPending(agent)).messages.length === 0) {
        this.unmarkPoolWaiting(agent);
        return;
      }
      // 先过闸再拉进程（11 号票评审）：池若重冻，ensureRunning 会白拉一个进程——
      // 拉起后 flushPending 撞闸照样起不了回合，进程空占内存。冻结不是"慢"是"停"：
      // 台账保留（解冻事件还会再冲它），只是现在别拉。这里只看不占
      // （tryAcquireTurn 是占不是看），占位的单点执法仍在 flushPending。
      const snap = this.options.pools.poolSnapshot().find((s) => s.vendor === agent.vendor);
      if (snap?.frozen === true) return;
      await this.ensureRunning(agent);
      await this.flushPending(agentId, null, 'queued');
    });
  }

  /**
   *
   * 判据与 {@link flushPending} 完全一致（seq > deliveredSeq），所以不会出现
   * "监控以为送到了、实际还压在队列里"这种两处判据分叉的情况。
   */
  async hasPendingMessages(agentId: string): Promise<boolean> {
    const agent = await this.store.findById(agentId);
    if (agent === null) return false;
    return (await this.readPending(agent)).messages.some(
      (message) => message.contextOnly !== true,
    );
  }

  /** 读游标之后尚未送达的定向消息与团队频道上下文，按 seq 升序。 */
  private async readPending(agent: AgentRecord): Promise<PendingRead> {
    const [directRead, channelEvents] = await Promise.all([
      this.readDirectPending(agent),
      agent.teamId === null
        ? Promise.resolve([] as KernelEvent[])
        : this.options.eventLog.query({
            teamId: agent.teamId,
            types: [TEAM_EVENT_TYPES.channelMessage],
            since: agent.deliveredSeq,
            order: 'desc',
            limit: MAX_PACKET_MESSAGES,
          }),
    ]);

    const channelCancellationMarkers = await Promise.all(
        channelEvents.map((event) =>
          this.options.eventLog.findByIdempotencyKey(
            emergencyMessageCancellationKey(agent.id, event.seq),
          ),
        ),
    );
    const channelMessages = channelEvents.flatMap((event, index): PendingMessage[] => {
      if (channelCancellationMarkers[index] !== null) return [];
      const recipient = String(event.payload.recipient ?? '');
      const targeted = recipient === agent.id;
      const mode =
        event.payload.coordinator === true
          ? 'coordinator'
          : event.payload.mention === null || event.payload.mention === undefined
            ? 'publish'
            : 'mention';
      return [
        {
          seq: event.seq,
          text: renderTeamChannelMessage({
            teamName: event.teamId ?? agent.teamId ?? 'unknown',
            actor: event.actor,
            text: String(event.payload.text ?? ''),
            mode,
            targeted,
          }),
          actor: event.actor,
          ts: event.ts,
          source: 'team-channel',
          contextOnly: !targeted,
        },
      ];
    });

    const bySeq = new Map<number, PendingMessage>();
    for (const message of [...directRead.messages, ...channelMessages]) bySeq.set(message.seq, message);
    const combined = [...bySeq.values()].sort((a, b) => a.seq - b.seq);
    const actionable = combined
      .filter((message) => message.contextOnly !== true)
      .slice(0, MAX_PACKET_MESSAGES);
    const contextSlots = MAX_PACKET_MESSAGES - actionable.length;
    const context =
      contextSlots === 0
        ? []
        : combined
            .filter((message) => message.contextOnly === true)
            .slice(-contextSlots);
    const messages = [...actionable, ...context].sort((a, b) => a.seq - b.seq);
    return {
      messages,
      observedSeq: Math.max(
        directRead.observedSeq,
        messages.at(-1)?.seq ?? agent.deliveredSeq,
      ),
    };
  }

  /** 保留既有 keyset 分页：一整页都被急停取消时，必须继续找到后面的有效消息。 */
  private async readDirectPending(agent: AgentRecord): Promise<PendingRead> {
    const messages: PendingMessage[] = [];
    let observedSeq = agent.deliveredSeq;
    let afterSeq = agent.deliveredSeq;

    for (;;) {
      const page = await this.options.eventLog.query({
        agentId: agent.id,
        types: [AGENT_EVENT_TYPES.messageUser],
        since: afterSeq,
        order: 'asc',
        limit: MAX_PACKET_MESSAGES,
      });
      if (page.length === 0) return { messages, observedSeq };

      const cancellationMarkers = await Promise.all(
        page.map((event) =>
          this.options.eventLog.findByIdempotencyKey(
            emergencyMessageCancellationKey(agent.id, event.seq),
          ),
        ),
      );
      for (let index = 0; index < page.length; index += 1) {
        const event = page[index]!;
        observedSeq = event.seq;
        if (cancellationMarkers[index] === null) {
          messages.push({
            seq: event.seq,
            text: String(event.payload.text ?? ''),
            actor: event.actor,
            ts: event.ts,
            taskId: event.taskId,
            conversationId: event.conversationId,
            source: 'direct',
          });
          if (messages.length === MAX_PACKET_MESSAGES) return { messages, observedSeq };
        }
      }

      const next = page.at(-1)!.seq;
      if (next <= afterSeq) {
        throw new CoagentError('internal', `Agent ${agent.id} 的消息 keyset 游标没有推进：${next}`);
      }
      afterSeq = next;
      if (page.length < MAX_PACKET_MESSAGES) return { messages, observedSeq };
    }
  }

  private isEmergencyConflict(error: unknown): boolean {
    return (
      error instanceof CoagentError &&
      error.code === 'conflict' &&
      error.details?.emergency === true
    );
  }

  /**
   * 急停 fence 建立后，把此刻已经入日志、但尚未投递的消息持久作废。
   * 游标在数据库中单调推进，所以 daemon 重启后也不会重新补投这些旧工作。
   */
  private async cancelPendingAtEmergency(agentId: string): Promise<void> {
    const agent = await this.store.findById(agentId);
    if (agent !== null) {
      const [latestDirect, latestChannel] = await Promise.all([
        this.options.eventLog.query({
          agentId,
          types: [AGENT_EVENT_TYPES.messageUser],
          order: 'desc',
          limit: 1,
        }),
        agent.teamId === null
          ? Promise.resolve([] as KernelEvent[])
          : this.options.eventLog.query({
              teamId: agent.teamId,
              types: [TEAM_EVENT_TYPES.channelMessage],
              order: 'desc',
              limit: 1,
            }),
      ]);
      const latestSeq = Math.max(
        agent.deliveredSeq,
        latestDirect[0]?.seq ?? 0,
        latestChannel[0]?.seq ?? 0,
      );
      if (latestSeq > agent.deliveredSeq) {
        await this.store.advanceDeliveredSeq(agentId, latestSeq);
      }
    }
    // 等位台账同步摘掉（pending 计数随之回落）：消息已全部作废，它不再需要位——
    // 台账与计数同生同灭（11 号票评审）。
    this.unmarkPoolWaitingById(agentId);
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
   * 动态层（SPEC §9.2 第三层）。
   *
   * **收集失败不阻断拉起**：这些事实要查三个域的库，而"因为查不到队友名单所以
   * 这个 Agent 起不来"是荒谬的权衡——它照样能接单、能提交，只是不知道队里有谁。
   * 但也绝不静默：失败落一条 `agent.error` 事件，`coagent agent logs` 看得见。
   */
  private async dynamicLayerFor(agent: AgentRecord): Promise<string | null> {
    if (this.options.dynamicContextFor === undefined) return null;
    try {
      const context = await this.options.dynamicContextFor(agent);
      return context === undefined ? null : renderDynamicLayer(context);
    } catch (error) {
      this.options.onError?.(error);
      await this.options.eventLog
        .append({
          type: AGENT_EVENT_TYPES.error,
          actor: ACTOR_KERNEL,
          agentId: agent.id,
          teamId: agent.teamId,
          projectId: agent.projectId,
          payload: {
            vendor: agent.vendor,
            message:
              '收集动态层提示词（团队拓扑/频道/成员名单/任务）时出错，本次按无动态层拉起。' +
              '该 Agent 照样能接单与提交，但它不知道队里有谁、在哪些频道里。',
            detail: error instanceof Error ? error.message : String(error),
          },
        })
        .catch(() => undefined);
      return null;
    }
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
    // SPEC §9.2 三层裁剪：平台协议层（内核出厂内置）+ 身份层（模板作者写的）
    // + 动态层（当下的团队拓扑/频道/成员名单/任务，每次拉进程重算）。
    // 协议层由内核无条件注入，模板作者删不掉——所有权约定、状态机纪律、
    // 工具边界都在里面，缺了它 Worker 就不知道该 ack、该写 result.md、该 submit。
    const systemPrompt = composeSystemPrompt(
      agent.role,
      agent.systemPrompt,
      await this.dynamicLayerFor(agent),
    );
    // 内核工具面（SPEC §10）。适配器按 capabilities.mcpInjection 决定怎么送进去，
    // 并在 CLI 报告"没连上"时产生错误事件——否则症状会是"Worker 干完活但从不 submit"。
    const mcpConfig = await this.options.mcpConfigFor?.(agent);

    // 能力分支：声明 `none` 的适配器**不能**收到这个字段。
    //
    // AdapterCapabilities 的第一原则是"能力可以声明为没有，上层照它分支"，而
    // additionalDirectories 的类型注释写得更死："`none` 不是随便反正忽略掉……
    // 上层必须据此改用别的落地方式，而不是照常派单再收获一串无解的权限错误。"
    // 在此之前没有任何代码读这个能力——照常传、适配器默默丢掉，正是本项目
    // 明令禁止的"设了没生效且不报错"。真实代价已经付过一次：任务目录没被放行时，
    // Worker 读不到 spec.md 也写不了 result.md，症状只是任务停在 assigned 直到超时，
    // 而那正是第一次真实端到端跑通前挡在路上的两个硬阻断之一。
    const wantedDirs = this.settings.additionalDirectories ?? [];
    const dirsSupported = adapter.capabilities.additionalDirectories === 'flag';
    if (wantedDirs.length > 0 && !dirsSupported) {
      // 不静默降级：这家 CLI 的 Worker 注定读不到任务目录，与其派单后收获
      // 一串无解的权限错误，不如在拉进程之前就说清楚是哪一家、缺哪个能力。
      throw new CoagentError(
        'internal',
        `厂商 ${agent.vendor} 的适配器声明不支持放行 cwd 之外的目录` +
          `（capabilities.additionalDirectories = "none"），` +
          `但内核需要放行任务目录 ${wantedDirs.join('、')}。` +
          `这家 CLI 的 Worker 将读不到 spec.md 也写不了 result.md。` +
          `请为该适配器接通对应旗标，或改用"把任务目录直接设成该 Agent 的 cwd"的落地方式。`,
        { details: { vendor: agent.vendor, additionalDirectories: wantedDirs } },
      );
    }

    // 逐操作审批（SPEC §2 约束 5；15 号票）。**每次拉进程现问一次**，不缓存：
    // 判据里有 `mcpInjected` 这一项，而工具面就绪与否是逐次变化的（内核刚起来
    // 那几秒 mcpBaseUrl 还是 null）。缓存成一个启动时算好的布尔值，就会出现
    // "传了 --permission-prompt-tool、而这次根本没有工具面"的组合——CLI 会在
    // 第一次要审批时让那步操作直接失败，且失败原因看起来与审批毫无关系。
    const staticPermission = this.settings.defaultPermission ?? DEFAULT_PERMISSION;
    const approval = this.options.approvals?.decide({
      vendor: agent.vendor,
      // 判据要看它：`--permission-prompt-tool` 只在 CLI 本来就要求授权时才回调，
      // 所以静态档位一旦把询问关掉（bypass），审批桥一次都不会被触发——
      // 而那正是"设了没生效且不报错"。见 adapters/approval.ts 的 approvalModeConflict。
      permissionMode: staticPermission.mode,
      mcpInjected: mcpConfig !== undefined,
    }) ?? { approvalTool: null, refusal: null, degradation: null };
    if (approval.refusal !== null) {
      // 与 codex 适配器那个执法点抛的是**同一个函数造的同一段话**（t23 的教训：
      // 同一动作的两个执法点不该给出两种说法）。
      throw approvalRefusalError(agent.vendor, approval.refusal);
    }
    if (approval.degradation !== null) {
      // 降级是用户在 `where-supported` 档里主动选的，所以它可以发生——
      // 但绝不能安静地发生。这条事件让 `coagent agent logs` 看得见
      // "这个 Agent 的危险操作其实没有人在把关"。
      await this.options.eventLog
        .append({
          type: AGENT_EVENT_TYPES.error,
          actor: ACTOR_KERNEL,
          agentId: agent.id,
          teamId: agent.teamId,
          projectId: agent.projectId,
          payload: {
            vendor: agent.vendor,
            detail: 'per_operation_approval_degraded',
            message: approval.degradation,
          },
        })
        .catch((error) => this.options.onError?.(error));
    }

    const spec: AgentSpawnSpec = {
      agentId: agent.id,
      cwd: agent.cwd,
      session: agent.sessionEstablished
        ? { mode: 'resume', sessionId }
        : { mode: 'new', sessionId },
      permission: {
        ...staticPermission,
        ...(approval.approvalTool !== null ? { approvalTool: approval.approvalTool } : {}),
      },
      ...(wantedDirs.length > 0 ? { additionalDirectories: wantedDirs } : {}),
      ...(systemPrompt !== null ? { appendSystemPrompt: systemPrompt } : {}),
      ...(mcpConfig !== undefined ? { mcpConfig } : {}),
      ...(model !== null && model !== undefined ? { model } : {}),
    };

    const session = await adapter.start(spec, (event) => {
      this.enqueueEvent(agent.id, () => this.handleNormalizedEvent(agent.id, event));
    });

    this.running.set(agent.id, {
      session,
      vendor: agent.vendor,
      stopping: false,
      // 拉起进程本身不是一个回合：一次性形态此刻根本没有进程，常驻形态也只是
      // 在等 stdin。把它当成回合在飞的话，紧接着的第一条消息会被误判成"要排队"。
      turnInFlight: false,
      turnStartedAt: 0,
      turnCorrelation: null,
      pendingInterruptCorrelations: [],
    });

    await this.store.update(agent.id, {
      sessionId: session.sessionId ?? sessionId,
      touchActive: true,
    });
    // active 是状态机的一次迁移，只能经条件更新。从 error 起进程的路径只有 wake，
    // 而 wake 之前不会清状态，故 error 也在允许的来源里。
    const updated =
      (await this.store.transitionState(agent.id, ['sleeping', 'active', 'error'], 'active')) ??
      (await this.store.require(agent.id));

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
        // 这一次到底有没有逐操作审批（15 号票）。事后审计"那条危险命令当时有没有人
        // 把关"只能靠它——光看配置不够，因为判据里还有厂商能力与工具面是否就绪。
        approvalTool: approval.approvalTool,
      },
    });

    // 退出监听不 await（进程可能活很久），但要登记，停机时才等得到它跑完
    this.track(session.exited.then((exit) => this.handleExit(agent.id, session, exit)));

    return updated;
  }

  /** 主动停进程。reason 只影响日志措辞，退出一律标 intentional。 */
  private async stopProcess(agentId: string, reason: 'sleep' | 'shutdown' | 'emergency'): Promise<void> {
    const entry = this.running.get(agentId);
    if (entry === undefined) return;
    entry.stopping = true;
    this.options.onLog?.(`正在${reason === 'sleep' ? '休眠' : reason === 'emergency' ? '急停' : '停止'} Agent ${agentId} 的进程…`);
    if (reason === 'emergency') {
      // 急停不能先走优雅退出，也不能把失败吞掉后谎报 sleeping。
      try {
        await entry.session.stop({ force: true });
      } catch (error) {
        entry.stopping = false;
        this.options.onError?.(error);
        throw error;
      }
    } else {
      await entry.session.stop().catch((error) => this.options.onError?.(error));
    }
    this.running.delete(agentId);
    // 回合半途被停（显式休眠 / 急停 / 停机）：回合位必须还回池里，不然这个位
    // 会泄漏到永远——池"看着满了"但没有人在跑。崩溃路径的释放在 handleExit。
    if (entry.turnInFlight) this.releasePoolTurn(entry.vendor);
  }

  /**
   * 生命周期状态迁移的唯一实现：条件更新 + 事件。
   *
   * 条件不满足（`from` 里没有当前状态）时**不当成失败**，而是原样返回当前记录并
   * 不发事件——这条路径上唯一的并发对手是内核自己（休眠遇上崩溃重试），
   * 报个 conflict 给用户看毫无意义，而"没有真的迁移却发了迁移事件"会让时间流说谎。
   */
  private async transition(
    agentId: string,
    from: readonly AgentState[],
    state: AgentState,
    note: string,
  ): Promise<AgentRecord> {
    const updated = await this.store.transitionState(agentId, from, state);
    if (updated === null) return this.store.require(agentId);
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
      // 两种进程形态在这里语义完全一致（见 config.ts 关于 maxResumeRetries 的说明）：
      // 常驻形态是"进程活过了一个回合"，一次性形态是"这一条消息跑完了"。
      if (event.kind === 'turn_end' && event.ok && agent.resumeAttempts > 0) {
        await this.store.update(agentId, { resumeAttempts: 0, lastError: null });
      }

      // 当前回合的触发上下文（28 号票三档 3C）：工具事件靠它挂上 taskId，
      // 否则任务房间（按 taskId 精确过滤）永远看不到 Agent 调了什么工具。
      // 回合正在跑时 running 里必有这一项；取不到就退回"不挂关联"的旧行为。
      await this.options.eventLog.append(
        toKernelEventInput(agent, event, this.running.get(agentId)?.turnCorrelation ?? null),
      );

      // 这个 Agent 只要还在出声，回合看门狗的时钟就往后推。
      //
      // 少了这一行，看门狗量的是"从注入到现在"的**总时长**，于是一个跑了半小时、
      // 一路都在调工具的真实编码回合会被判成"CLI 没发终结事件"，收到一条把排查方向
      // 引偏的诊断事件，排队的消息还会被塞进一个仍在跑的回合。看门狗要抓的是
      // **完全没动静**，不是"跑得久"。
      const live = this.running.get(agentId);
      if (live !== undefined && live.turnInFlight) live.turnStartedAt = Date.now();

      // 回合结束：把排队的消息按"历史区 + 当前消息"冲出去（SPEC §6）。
      // 放在事件落库**之后**，时间流上才是"回合结束 → 下一批消息注入"的正确顺序。
      if (event.kind === 'turn_end') {
        this.onTurnEnded(agentId, agent.vendor);
      }
    } catch (error) {
      this.options.onError?.(error);
    }
  }

  /**
   * 一个回合结束了：清在飞标记，并把攒下的消息冲出去。
   *
   * 刻意**不**在事件串行链里 await 冲队列：冲队列要取该 Agent 的锁，而锁可能正被
   * 一次 `send`（它在等 ensureRunning）持有，那次 send 又在等事件链把 turn_end 处理完
   * ——死锁。所以这里只登记一个后台任务，由 track/drain 保证停机时等得到它。
   */
  private onTurnEnded(agentId: string, vendor: VendorId): void {
    const entry = this.running.get(agentId);
    if (entry === undefined) return;
    // 持有性检查（11 号票评审）：其余四个释放点（stopProcess / handleExit /
    // releaseStuckTurns / send 失败回滚）都先确认"位是我占着"，这里原先无条件
    // 还位——看门狗按"回合已结束"还过位之后，旧回合迟到的 turn_end 会在这里
    // 再还一次（池快照永久欠 1，实际并发超上限）；空闲 Agent 收到一条伪
    // turn_end 同样会偷走别家正在占的位。仅确实持位才还位、才冲队列。
    if (!entry.turnInFlight) return;
    const interruptedSuccessor = entry.pendingInterruptCorrelations.shift();
    if (interruptedSuccessor !== undefined) {
      // 打断的后继直接过继旧回合的池位：不放位也不占新位（见 flushPending 的说明）
      entry.turnInFlight = true;
      entry.turnStartedAt = Date.now();
      entry.turnCorrelation = interruptedSuccessor;
      return;
    }
    entry.turnInFlight = false;
    entry.turnStartedAt = 0;
    entry.turnCorrelation = null;
    // 09 号票：回合结束，对比快照报越权写，并扫一遍它当 Leader 的项目 plan.md。
    this.notifyTurnBoundary('end', agentId);
    // 先把位还回池里并冲等位者，再冲自己的队列——闸门会裁决谁先拿到这个位，
    // 两边都是异步后台任务，不存在重入。
    this.releasePoolTurn(vendor);
    this.track(
      this.withLock(agentId, async () => {
        // 取到锁时局面可能已经变了（进程被休眠了、又起了新回合），重新判一次
        const live = this.running.get(agentId);
        if (live === undefined || live.turnInFlight) return;
        await this.flushPending(agentId, null, 'queued');
      }),
    );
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
      // 回合半途崩溃：把池位还回去并冲等位者。主动停止（sleep/急停/停机）的位
      // 由 stopProcess 还——那里 entry.stopping 已立，这里不重复还。
      if (entry.turnInFlight && !entry.stopping) {
        this.releasePoolTurn(entry.vendor);
      }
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
    const emergencyEpoch = this.assertEmergencyNotActive(agentId);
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
      await this.store.transitionState(agentId, ['active', 'sleeping'], 'error', {
        lastError: message,
      });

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

    // 线性退避：连续崩溃时别把 CPU 和额度都烧在疯狂重启上。
    // unref 是必须的：这段等待挂在 track 的在途链上，停机时 drain 会等它跑完，
    // 而一个不 unref 的定时器会同时把 event loop 顶住 —— 两者叠加就是
    // "daemon stop 之后进程还在"，正是本项目踩过的那类事故。
    await new Promise((resolve) => {
      const timer = setTimeout(resolve, this.settings.resumeBackoffMs * attempt);
      timer.unref?.();
    });
    if (this.shuttingDown) return;
    await this.assertEmergencyEpoch(agentId, emergencyEpoch);

    const fresh = await this.store.findById(agentId);
    if (fresh === null || fresh.state === 'disabled' || fresh.state === 'error') return;

    this.options.onLog?.(`Agent ${fresh.name} 意外退出（${describeExit}），第 ${attempt} 次 resume 重试…`);
    try {
      await this.startProcess(fresh, 'retry');
      await this.assertEmergencyEpoch(agentId, emergencyEpoch);
      // 崩溃时正在跑或还排着队的消息**没有推过游标**，这里补投出去。
      // 少了这一步，"回合中途崩溃 = 消息丢失"（12 号票在 Codex 一次性形态上报的
      // 那个问题）就会在两种形态上同时成立：进程续上了，但它永远不知道该干什么。
      await this.flushPending(agentId, null, 'redelivered').catch((error) =>
        this.options.onError?.(error),
      );
      await this.assertEmergencyEpoch(agentId, emergencyEpoch);
    } catch (error) {
      if (this.isEmergencyConflict(error)) {
        this.options.onError?.(error);
        return;
      }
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
  // 对账与周期维护（SPEC §6：启动对账 + 低频对账定时器兜底）
  // -------------------------------------------------------------------------

  /**
   * 把库里的状态与"这个内核进程里到底有没有它的子进程"对齐。
   *
   * 启动时跑一次、之后由监控器低频跑（SPEC §6）。修的是同一种漂移：
   * **库里写着 active，实际没有进程**。它的来源有两类——
   *   - 内核被强杀（`kill -9`、断电、`daemon stop` 中途失败）：DB 里的 active 是上一个
   *     内核进程留下的，子进程早已随之消失或变成孤儿；
   *   - 进程退出的后处理没跑完内核就停了。
   *
   * 处置是**降级为 sleeping，而不是自动重新拉起**。理由是额度（SPEC §2 约束 2）：
   * 一次崩溃可能牵涉全部 Agent，启动时无差别地把它们全拉起来等于内核一启动就开始
   * 烧账户额度，而其中大部分可能这一整天都没有活。sleeping 是无损的——任何定向消息
   * （包括监控器构造的催办）都会把它唤醒并 resume 回原会话原 cwd。
   *
   * 这就是"运行中任务不悬死"的落地方式：任务本身由监控器的超时扫描推动，
   * 一条催办消息即可把执行者唤醒，而唤醒时消费游标会把它欠着的消息一并补投。
   */
  async reconcile(trigger: 'startup' | 'periodic'): Promise<{ repaired: string[] }> {
    const repaired: string[] = [];
    const agents = await this.store.list({ state: 'active' });
    for (const agent of agents) {
      if (this.running.has(agent.id)) continue;
      const fixed = await this.withLock(agent.id, async () => {
        // 取到锁之后重新读：等锁期间可能刚好被拉起来了
        if (this.running.has(agent.id)) return false;
        const fresh = await this.store.findById(agent.id);
        if (fresh === null || fresh.state !== 'active') return false;
        await this.store.transitionState(agent.id, ['active'], 'sleeping', {
          lastError:
            trigger === 'startup'
              ? '内核启动对账：库里写着运行中但没有对应进程，已降级为休眠'
              : '周期对账：库里写着运行中但没有对应进程，已降级为休眠',
        });
        return true;
      }).catch((error) => {
        this.options.onError?.(error);
        return false;
      });
      if (!fixed) continue;

      repaired.push(agent.id);
      await this.options.eventLog
        .append({
          type: AGENT_EVENT_TYPES.reconciled,
          actor: ACTOR_KERNEL,
          agentId: agent.id,
          teamId: agent.teamId,
          projectId: agent.projectId,
          payload: {
            trigger,
            from: 'active',
            to: 'sleeping',
            reason: 'no_process',
            note:
              '库里写着运行中但这个内核进程里没有它的子进程。已降级为休眠——' +
              '刻意不自动重启，避免内核一启动就把全部 Agent 拉起来烧额度；' +
              '任何定向消息都会把它唤醒并 resume 回原会话。',
            // 没送到的消息数：让"重启丢了多少活"这件事在时间流上是可见的
            pendingMessages: (await this.readPending(agent)).messages.length,
          },
        })
        .catch((error) => this.options.onError?.(error));
    }
    if (repaired.length > 0) {
      this.options.onLog?.(
        `${trigger === 'startup' ? '启动' : '周期'}对账：${repaired.length} 个 Agent 从"运行中"修正为休眠。`,
      );
    }
    return { repaired };
  }

  /**
   * 空闲超过 idleTimeout 的 Agent 优雅休眠（SPEC §6）。由监控器定时调用。
   *
   * 判据是三条**同时**成立：没有回合在飞、没有待投递的消息、`lastActiveAt` 够旧。
   * 少判任何一条都会睡掉一个正在干活的 Agent——而那在事件流上看起来会像
   * "Worker 干到一半自己不干了"。
   */
  async sleepIdleAgents(now = Date.now()): Promise<IdleSweepResult> {
    const timeout = this.settings.idleTimeoutMs ?? 0;
    const slept: string[] = [];
    if (timeout <= 0) return { slept };

    for (const [agentId, entry] of [...this.running.entries()]) {
      if (entry.turnInFlight || entry.stopping) continue;
      const agent = await this.store.findById(agentId);
      if (agent === null || agent.state !== 'active') continue;
      if (now - Date.parse(agent.lastActiveAt) < timeout) continue;
      if ((await this.readPending(agent)).messages.length > 0) continue;

      await this.withLock(agentId, async () => {
        const live = this.running.get(agentId);
        if (live === undefined || live.turnInFlight) return;
        await this.stopProcess(agentId, 'sleep');
        await this.transition(agentId, ['active'], 'sleeping', '空闲超时，已优雅休眠');
        slept.push(agentId);
        await this.options.eventLog.append({
          type: AGENT_EVENT_TYPES.idleSlept,
          actor: ACTOR_KERNEL,
          agentId,
          teamId: agent.teamId,
          projectId: agent.projectId,
          payload: {
            idleMs: now - Date.parse(agent.lastActiveAt),
            idleTimeoutMs: timeout,
            note: '会话已存档，下一条定向消息会把它唤醒并 resume 回原 cwd',
          },
        });
      }).catch((error) => this.options.onError?.(error));
    }
    if (slept.length > 0) this.options.onLog?.(`空闲休眠了 ${slept.length} 个 Agent。`);
    return { slept };
  }

  /**
   * 回合看门狗：一个回合"在飞"太久就当它已经结束，把队列冲出去。
   *
   * 兜的是"CLI 不发终结事件"这类故障——某家 CLI 的流不完整、Stop hook 挂住、
   * 归一化器没认出新版本的终结行。没有它的话症状是这个 Agent 从此收不到任何消息：
   * 后来的每一条都排在一个永不结束的回合后面，而平台一声不吭。
   *
   * 这是厂商中立的：它只看"我们最后一次把消息写进去是什么时候"，不看任何厂商字段。
   */
  async releaseStuckTurns(now = Date.now()): Promise<{ released: string[] }> {
    const limit = this.settings.turnWatchdogMs ?? 0;
    const released: string[] = [];
    if (limit <= 0) return { released };

    for (const [agentId, entry] of [...this.running.entries()]) {
      if (!entry.turnInFlight || entry.stopping) continue;
      if (entry.turnStartedAt === 0 || now - entry.turnStartedAt < limit) continue;
      const agent = await this.store.findById(agentId);
      if (agent === null) continue;

      // **必须在锁内动手。** 在锁外直接抹 turnInFlight 的话，可能正好有一次 send
      // 持着锁停在 `session.send` 上——它刚把标记立起来，看门狗把它抹掉，send 返回后
      // 标记已是 false，紧接着到达的消息会被判成"空闲时到达"直接投进一个仍在跑的回合。
      // 那正是排队语义要防的串台，只是换了个入口。
      const action = await this.withLock(agentId, async () => {
        const live = this.running.get(agentId);
        if (live === undefined || !live.turnInFlight || live.stopping) return null;
        // 取到锁期间回合可能已经有动静了（handleNormalizedEvent 会推这个时钟），
        // 重新判一次再动手
        if (live.turnStartedAt === 0 || now - live.turnStartedAt < limit) return null;
        const interruptedSuccessor = live.pendingInterruptCorrelations.shift();
        if (interruptedSuccessor !== undefined) {
          live.turnStartedAt = now;
          live.turnCorrelation = interruptedSuccessor;
          return 'promoted' as const;
        }
        live.turnInFlight = false;
        live.turnStartedAt = 0;
        live.turnCorrelation = null;
        // 09 号票：这一回合**没有可信的结束时刻**（CLI 静默了才被回收），所以不做
        // 快照对比——硬比会把回收之后别人写的东西记到它头上。但基线必须丢掉，
        // 否则它一直留到这个 Agent 下次起回合；再也不起回合的就是永久驻留。
        // 走同一条串行链：直接调的话，一次还没跑完的 onTurnStart 会在"丢基线"
        // **之后**才把基线写进去，于是要丢的那份反而留了下来。
        this.notifyTurnBoundary('forget', agentId);
        // 看门狗按"回合已结束"处理 = 这个池位也不再有人占着，还位并冲等位者
        this.releasePoolTurn(agent.vendor);
        await this.flushPending(agentId, null, 'queued');
        return 'released' as const;
      }).catch((error) => {
        this.options.onError?.(error);
        return null;
      });
      if (action === null) continue;

      released.push(agentId);
      await this.options.eventLog
        .append({
          type: AGENT_EVENT_TYPES.error,
          actor: ACTOR_KERNEL,
          agentId,
          teamId: agent.teamId,
          projectId: agent.projectId,
          payload: {
            vendor: agent.vendor,
            detail:
              action === 'promoted'
                ? 'turn_watchdog_promoted_interrupt'
                : 'turn_watchdog_released',
            message:
              action === 'promoted'
                ? `被打断的旧回合已经 ${Math.round(limit / 1000)} 秒没有产出任何输出，` +
                  `内核按"旧回合已结束"处理，并把审批关联交给已经送入 CLI 的后继回合。`
                : `这个回合已经 ${Math.round(limit / 1000)} 秒没有产出**任何**输出（连工具调用都没有），` +
                  `内核按"回合已结束"处理并把排队的消息投了进去。` +
                  `若这一家 CLI 经常这样，说明它的终结事件没被归一化器认出来（见 adapters/）。`,
          },
        })
        .catch((error) => this.options.onError?.(error));
    }
    return { released };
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
    // 先退订解冻事件的冲刷通道：停机过程中不该再拉起任何等位的 Agent
    this.detachQuotaUnfrozen?.();
    this.detachQuotaUnfrozen = null;
    const ids = [...this.running.keys()];
    await Promise.all(ids.map((id) => this.stopProcess(id, 'shutdown')));
    // 干净停机时顺手把状态落成 sleeping。不做的话，DB 会带着一堆 active 过夜，
    // 下次启动对账会把每一个都报成"上次不是干净停的"——一条本来该刺眼的信号
    // 就此变成天天都有的噪声，真出事时没人会看。
    for (const id of ids) {
      await this.store
        .transitionState(id, ['active'], 'sleeping', { lastError: null })
        .catch((error) => this.options.onError?.(error));
    }
    // 必须等在途的事件落库与退出处置跑完再返回：调用方紧接着就会关数据库连接池，
    // 半路发查询会让停机流程整个挂住（本条曾在测试里表现为"stopAll 之后 close 永不返回"）。
    await this.drain();
  }
}
