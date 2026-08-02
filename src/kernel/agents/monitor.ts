import { CoagentError } from '../../shared/errors.js';
import type { EventLog } from '../events/event-log.js';
import { ACTOR_KERNEL, actorForAgent, agentIdOfActor } from '../events/types.js';
import { renderNudgeMessage, renderReviewNudgeMessage } from '../prompts/dispatch.js';
import { NOTIFICATION_TASK_EVENT_TYPES, TASK_EVENT_TYPES } from '../tasks/events.js';
import type { TaskService } from '../tasks/service.js';
import type { TaskRecord } from '../tasks/types.js';
import { AGENT_EVENT_TYPES, NOTIFICATION_EVENT_TYPES } from './events.js';

/**
 * 内核周期监控器（SPEC §7："**周期监控内核化，无 Agent Heartbeat**：任务超时、
 * 进程健康、定时到期由内核定时器发现，构造带上下文的事件定向唤醒相关 Agent。
 * Agent 只在有事时烧额度"）。
 *
 * ## 它补的是一个真实的空洞
 *
 * 在它之前，一个 Worker 结束了回合却既没 ack 也没 submit 时，平台**毫无反应**——
 * 人唯一能观察到的是 `coagent do --wait` 最后超时。任务停在 assigned，
 * 而"停在 assigned"与"正在被处理"在任何视图里长得一模一样。
 *
 * ## 两个触发源，一条处置路径
 *
 * | 触发源 | 时机 | 抓的是什么 |
 * |---|---|---|
 * | **回合级**（事件驱动） | 订到 `agent.turn.ended` | 回合结束了但任务没往前走——最快的信号，秒级 |
 * | **周期级**（定时器） | 每 monitorIntervalMs | 回合事件压根没来（进程死了、消息丢了、Agent 一直在睡） |
 *
 * 两者最终都落到同一个 {@link checkTask}：判卡住 → 有限次催办 → 仍无动静转人。
 * 做成两条处置路径的话，"催了几次"这类计数会在两处分叉。
 *
 * ## 为什么是厂商中立的
 *
 * 它只读两样东西：**归一化的 `turn_end` 事件**和**任务状态机**。没有任何一处认
 * Claude 的 result 行或 Codex 的 turn.completed——那些差异在 adapters 层就被吸收了。
 * 因此它对常驻形态（Claude）、一次性形态（Codex）、以及将来 Kimi 的挂起一视同仁。
 *
 * ## 它是本进程里**唯一**持有周期定时器的地方
 *
 * 监督者刻意不持有定时器（见 SupervisorSettings.idleTimeoutMs 的说明）：定时器散落
 * 在多个对象里，停机时就会有人忘记 clear，而症状是 `coagent daemon stop` 之后
 * 进程不退出——正是"泄漏 17 个 daemon-entry 守护进程"那类事故的温床。
 */

export interface MonitorSettings {
  /** 扫描间隔（毫秒）。0 = 不起定时器（只保留事件驱动的回合级检查）。 */
  intervalMs: number;
  /** 派出去多久还没 ack 就算超时。 */
  taskAckTimeoutMs: number;
  /** 进行中但线程多久没动静就算停滞。 */
  taskStallTimeoutMs: number;
  /** 同一个任务最多催几次，超了转人。 */
  maxNudges: number;
}

/**
 * 监控器需要监督者做的那几件事。
 *
 * 刻意只声明用得到的五个方法而不是直接依赖 {@link AgentSupervisor}：
 * 与 tasks 域的 {@link import('../tasks/types.js').AgentDispatcher} 同款理由——
 * 测试不必造一个会真的拉子进程、真的烧额度的监督者，就能钉住"卡住 → 催办 → 转人"
 * 这条链。生产环境里传进来的就是 AgentSupervisor 本身（结构上天然满足）。
 */
export interface SupervisedAgents {
  get(idOrName: string): Promise<{ id: string; name: string; state: string; lastError: string | null }>;
  /**
   * 这个 Agent 还有没有"记了账但没送到"的消息（per-Agent 消费游标之后的那些）。
   *
   * 判"任务卡住了"之前必须先问这一句。反例是真实存在的：一个 Worker 手上有 A、B
   * 两个任务，A 的回合正在跑，B 的派单消息按 SPEC §6 还压在队列里没投出去。
   * A 的回合一结束，若不问这一句，B 会立刻被判成"派出去没人接单"并开始催办——
   * 而 B 的派单消息**从未送达**，催几次之后它会在执行者压根不知情的情况下被转阻塞。
   */
  hasPendingMessages(agentId: string): Promise<boolean>;
  reconcile(trigger: 'startup' | 'periodic'): Promise<{ repaired: string[] }>;
  releaseStuckTurns(now?: number): Promise<{ released: string[] }>;
  sleepIdleAgents(now?: number): Promise<{ slept: string[] }>;
}

export interface AgentMonitorOptions {
  supervisor: SupervisedAgents;
  taskService: TaskService;
  eventLog: EventLog;
  /**
   * 厂商额度池（11 号票）的周期维护口。sweep 每轮调 `releaseExpired` 解冻到期的池——
   * 池自己**不持有定时器**：本进程里周期定时器只有这一个地方（见文件顶部说明），
   * 池若自己起 setInterval，停机时就又多一个会被忘记 clear 的定时器。
   *
   * 必填（红线"必填优于可选"）：做成可选的话，有人构造监控器时漏传，额度池就
   * 永远不会自动解冻，而且没有任何报错——那正是"设了没生效且不报错"。
   * 测试里传 `{ releaseExpired: async () => [] }` 的记账桩即可。
   */
  quotaPools: { releaseExpired(nowMs: number): Promise<unknown> };
  settings: MonitorSettings;
  onLog?: (message: string) => void;
  onError?: (error: unknown) => void;
  /** 注入时钟，测试用。 */
  now?: () => number;
}

/** 还在 Worker 手上的状态：回合级那条触发源只看这两种。 */
const OPEN_STATUSES = ['assigned', 'in_progress'] as const;

/**
 * 周期扫描要过一遍的状态。
 *
 * 比 {@link OPEN_STATUSES} 多一个 `submitted`：活干完了、卡在验收那一环同样是悬着。
 * 少了它，"运行中任务不悬死"只覆盖 Worker 手上那一段——一个睡过去的 Leader 会让
 * 它名下待验收的任务永久停在 submitted，而那与"正在被验收"在任何视图里一模一样。
 */
const MONITORED_STATUSES = [...OPEN_STATUSES, 'submitted'] as const;

/** 这个任务这一刻该催谁、用什么阈值、催不动了怎么办。 */
interface NudgePlan {
  kind: 'ack_timeout' | 'stalled' | 'review_timeout';
  targetAgentId: string;
  limitMs: number;
  render: (attempt: number, idleMs: number) => string;
  /** 催满之后：`block` = 任务转阻塞；`inbox` = 只进人的收件箱，任务状态不动。 */
  escalation: 'block' | 'inbox';
}

/**
 * 回合结束后再等一小会儿才判定。
 *
 * `turn_end` 与 Worker 那几次 MCP 工具调用（ack / submit）在时间上贴得很近，
 * 而工具调用是另一条 HTTP 连接、另一条串行链。不留这段缓冲的话，一个**刚刚
 * submit 完**的任务会在毫秒级的窗口里被判成"回合结束却没提交"，收到一条毫无
 * 意义的催办——而催办要烧一轮额度。
 */
const TURN_SETTLE_MS = 1500;

export class AgentMonitor {
  private timer: NodeJS.Timeout | null = null;
  private unsubscribe: (() => void) | null = null;
  private stopped = false;
  /** 在途的检查，停机时要等它们跑完，否则会在关连接池之后发查询。 */
  private readonly pending = new Set<Promise<unknown>>();
  /** 同一个任务同一时刻只允许一次检查（周期扫描与回合事件可能同时撞上）。 */
  private readonly checking = new Set<string>();
  /** 一轮扫描还没跑完时不开下一轮，见 start() 里的说明。 */
  private sweeping = false;

  constructor(private readonly options: AgentMonitorOptions) {
    // 运行时再拦一道（红线"必填或缺了 throw"）：JS 调用方绕过类型时，缺了它等于
    // "厂商额度池到期永远不会自动解冻，且不报错"，必须与 AgentSupervisor 同款地
    // 在构造时就炸，而不是等 sweep 跑出第一个 undefined 调用。
    if (options.quotaPools === undefined || options.quotaPools === null) {
      throw new CoagentError(
        'internal',
        'AgentMonitor 缺必填依赖 quotaPools：没有它，厂商额度池到期永远不会自动解冻' +
          '且不报错——这正是 11 号票"设了没生效且不报错"要堵的失败形态。',
      );
    }
  }

  private get now(): number {
    return (this.options.now ?? Date.now)();
  }

  private track(promise: Promise<unknown>): void {
    const wrapped = promise.catch((error) => this.options.onError?.(error));
    this.pending.add(wrapped);
    void wrapped.finally(() => this.pending.delete(wrapped));
  }

  /**
   * 上线：订回合事件 + 起周期定时器。
   *
   * `unref()` 是刻意的：监控定时器不该成为"进程为什么不退出"的原因。
   * 内核的存活由 API server 的 socket 保证，不由这个定时器保证。
   */
  start(): void {
    // 二次 start() 会覆盖 unsubscribe 与 timer，把前一份泄漏成一个再也 clear 不掉的
    // 定时器——正好否定这个类"唯一持有定时器、停机时只有一处要收"的立论。
    if (this.unsubscribe !== null || this.timer !== null) {
      throw new CoagentError('conflict', '内核监控已经在跑了，不能重复 start()');
    }
    this.stopped = false;
    this.unsubscribe = this.options.eventLog.subscribe((event) => {
      // 回合结束 —— 秒级的那条触发源
      if (event.type === AGENT_EVENT_TYPES.turnEnded) {
        const agentId = event.agentId ?? agentIdOfActor(event.actor);
        if (agentId !== null) this.track(this.onTurnEnded(agentId));
        return;
      }
      // Agent 重试耗尽 —— SPEC §6："仍失败**任务标 blocked** + 通知你"。
      //
      // 订阅刻意放在监控器内部而不是 daemon 里：放在外面的那次调用不会进
      // {@link pending}，于是 stop() 等不到它，而它内部是本进程最长的异步链之一
      // （逐个任务加锁迁移 + 发通知）。症状是停机时在连接池关掉之后还在发查询。
      if (event.type === NOTIFICATION_EVENT_TYPES.agentFailed && event.agentId !== null) {
        this.track(this.blockTasksOfFailedAgent(event.agentId));
      }
    });

    if (this.options.settings.intervalMs > 0) {
      this.timer = setInterval(() => {
        // 上一轮还没跑完就跳过这一轮：sweep 里是对账 + 最多 200 个任务逐个检查，
        // DB 一慢就会堆叠成一摞并发扫描，互相加剧。
        if (this.sweeping) return;
        this.track(this.sweep());
      }, this.options.settings.intervalMs);
      // 监控定时器不该成为"进程为什么不退出"的原因：内核的存活由 API server 的
      // socket 保证，不由这个定时器保证
      this.timer.unref?.();
    }
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer !== null) clearInterval(this.timer);
    this.timer = null;
    this.unsubscribe?.();
    this.unsubscribe = null;
    for (let i = 0; i < 20 && this.pending.size > 0; i++) {
      await Promise.all([...this.pending]);
    }
  }

  // -------------------------------------------------------------------------
  // 触发源一：回合级（事件驱动）
  // -------------------------------------------------------------------------

  /**
   * 一个 Agent 的回合结束了 —— 它名下还在办的任务这一刻是不是本该往前走了？
   *
   * 这是"回合级看门狗"。它抓的正是修复 agent 指出的那个空洞：Worker 结束了回合
   * 却没 ack/submit。等周期扫描要等到分钟级，而这里是秒级——对一个正在 `do --wait`
   * 的人来说，差别是"卡了两秒然后自己恢复了"和"卡了五分钟"。
   */
  private async onTurnEnded(agentId: string): Promise<void> {
    await delay(TURN_SETTLE_MS);
    if (this.stopped) return;
    const tasks = await this.options.taskService.list({
      assigneeAgentId: agentId,
      statuses: OPEN_STATUSES,
      limit: 50,
    });
    for (const task of tasks) {
      await this.checkTask(task, 'turn_end');
    }
  }

  // -------------------------------------------------------------------------
  // 触发源二：周期级（定时器）
  // -------------------------------------------------------------------------

  /**
   * 一轮周期扫描。五件事，顺序固定：
   *
   *   1. 对账（库里 active 但没进程 → 休眠）；
   *   2. 放开挂住的回合（CLI 没发终结事件时把队列冲出去）；
   *   3. 空闲休眠（SPEC §6 idleTimeout）；
   *   4. 厂商额度池到期解冻（11 号票；池不持有自己的定时器）；
   *   5. 任务超时检查（SPEC §7）。
   *
   * 顺序有讲究：先对账再判任务，否则一个"库里 active 实际没进程"的 Agent 会
   * 收到一条投不出去的催办，而事件里只会留下一句语焉不详的失败。
   */
  async sweep(): Promise<void> {
    if (this.stopped || this.sweeping) return;
    this.sweeping = true;
    try {
      const { supervisor, taskService } = this.options;

      await supervisor.reconcile('periodic').catch((error) => this.options.onError?.(error));
      await supervisor.releaseStuckTurns(this.now).catch((error) => this.options.onError?.(error));
      await supervisor.sleepIdleAgents(this.now).catch((error) => this.options.onError?.(error));
      // 厂商额度池的到期解冻（11 号票）：池不持有自己的定时器，跟着这一轮走。
      // 放在任务检查之前：解冻可能让一批压着的派单重新变得可派，判任务时该看到
      // 解冻后的世界。
      await this.options.quotaPools.releaseExpired(this.now).catch((error) => this.options.onError?.(error));

      // **必须分页走完，而且必须从最老的开始。**
      //
      // 原先是 `list({ statuses, limit: 200 })`——默认 desc，于是只看最新的 200 个。
      // 而 id 是 base36 时间戳前缀（字典序即时间序），所以超过 200 个在办任务时，
      // 最老的那些永远落在窗口外：不催办、不超时升级、不转 blocked、收件箱里也没有。
      // 偏偏监控器的全部意义就是发现卡住的任务，而卡住的恰恰是老的——截断方向
      // 与目的正好相反。
      const PAGE = 200;
      let afterId: string | undefined;
      for (;;) {
        const page = await taskService.list({
          statuses: MONITORED_STATUSES,
          order: 'asc',
          limit: PAGE,
          ...(afterId === undefined ? {} : { afterId }),
        });
        for (const task of page) {
          if (this.stopped) return;
          await this.checkTask(task, 'timer');
        }
        if (page.length < PAGE) break;
        afterId = page[page.length - 1]!.id;
      }
    } finally {
      this.sweeping = false;
    }
  }

  // -------------------------------------------------------------------------
  // 处置：判卡住 → 有限次催办 → 转人
  // -------------------------------------------------------------------------

  /**
   * 一个任务卡住了没有？卡住了就催，催够了就转人。
   *
   * 三档判据，因为它们是三种不同的病、催的对象与文案也不同：
   *
   * | 状态 | 症状 | 催谁 | 多半的根因 |
   * |---|---|---|---|
   * | `assigned`    | 派出去没人接单 | 执行者 | **消息压根没送到**（一次性形态回合中途崩了、Agent 在睡） |
   * | `in_progress` | 接了没动静   | 执行者 | Agent 自己停下了 |
   * | `submitted`   | 提交了没人验收 | **派单方** | 验收方睡了 / 挂了 / 结束回合时把这事忘了 |
   *
   * 第三档不在票面上，但少了它"运行中任务不悬死"只覆盖 Worker 手上那一段：
   * 一个 Leader 睡过去之后，它名下待验收的任务会永久停在 submitted，
   * 而"停在 submitted"与"正在被验收"在任何视图里长得一模一样。
   */
  private async checkTask(task: TaskRecord, trigger: 'turn_end' | 'timer'): Promise<void> {
    if (this.checking.has(task.id)) return;
    this.checking.add(task.id);
    try {
      const { settings, taskService } = this.options;
      // 重新读一次：从捞出列表到这里可能已经被 ack/submit 了
      const fresh = await taskService.get(task.id).catch(() => null);
      if (fresh === null) return;

      const plan = this.planFor(fresh);
      if (plan === null) return;

      // 还有消息没送到它手上时一律不判卡住 —— 那不是它不动，是话还没传到。
      // 见 SupervisedAgents.hasPendingMessages 里那个 A/B 两任务的反例。
      if (await this.options.supervisor.hasPendingMessages(plan.targetAgentId)) return;

      const idleMs = this.now - (await taskService.lastActivityAt(fresh));

      if (trigger === 'timer') {
        if (idleMs < plan.limitMs) return;
      } else if (plan.kind !== 'ack_timeout') {
        // **回合级的快通道只覆盖"派了没接单"这一种。**
        //
        // 那一种没有第二种读法：派单消息确认送达了、它跑完了一个回合、却没有 ack。
        // 而 `in_progress` / `submitted` 下回合结束是**合法**的——Worker 常常 ack 完
        // 先问一句话再等回复，验收方也可能正在读别的任务。此刻打断它去催办既没道理
        // 又要烧一轮额度。那两档交给定时器那条路，判据是整条线程真的安静了足够久。
        return;
      }

      const attempts = await this.countNudges(fresh, plan.targetAgentId);
      if (attempts >= settings.maxNudges) {
        await this.escalate(fresh, plan, idleMs, attempts);
        return;
      }

      const attempt = attempts + 1;
      await taskService.nudge({
        task: fresh,
        targetAgentId: plan.targetAgentId,
        kind: plan.kind,
        attempt,
        text: plan.render(attempt, idleMs),
      });
      this.options.onLog?.(
        `内核催办：任务 ${fresh.id}（${fresh.status}）静默 ${Math.round(idleMs / 1000)} 秒，` +
          `第 ${attempt}/${settings.maxNudges} 次唤醒 ${plan.targetAgentId}。`,
      );
    } catch (error) {
      this.options.onError?.(error);
    } finally {
      this.checking.delete(task.id);
    }
  }

  /**
   * 这个任务这一刻该不该被监控、催谁、用什么阈值、催不动了怎么办。
   *
   * 把三档收敛成一个纯判断，是为了让 {@link checkTask} 里只剩一条处置流程——
   * 三条各自带一套计数与升级逻辑的话，"催了几次"这类计数迟早在某一档上分叉。
   */
  private planFor(task: TaskRecord): NudgePlan | null {
    const { settings } = this.options;
    if (task.status === 'assigned' || task.status === 'in_progress') {
      if (task.assigneeAgentId === null) return null;
      const kind = task.status === 'assigned' ? 'ack_timeout' : 'stalled';
      return {
        kind,
        targetAgentId: task.assigneeAgentId,
        limitMs: kind === 'ack_timeout' ? settings.taskAckTimeoutMs : settings.taskStallTimeoutMs,
        render: (attempt, idleMs) =>
          renderNudgeMessage(task, { kind, idleMs, attempt, maxAttempts: settings.maxNudges }),
        escalation: 'block',
      };
    }
    if (task.status === 'submitted') {
      // 没有派单方 Agent 的任务在 submit 那一刻就已经进过人的收件箱（见
      // TaskService.routeForReview），这里不必再管，也不该重复打扰人。
      const reviewerId = agentIdOfActor(task.delegatedBy);
      if (reviewerId === null) return null;
      return {
        kind: 'review_timeout',
        targetAgentId: reviewerId,
        limitMs: settings.taskStallTimeoutMs,
        render: (attempt, idleMs) =>
          renderReviewNudgeMessage(task, {
            idleMs,
            attempt,
            maxAttempts: settings.maxNudges,
          }),
        // 待验收的任务**不该被转阻塞**：活已经干完了，卡的是验收那一环。
        // 转阻塞会让人以为 Worker 出了问题，而正确的动作是人自己放行或打回。
        escalation: 'inbox',
      };
    }
    return null;
  }

  /**
   * 这一轮已经催过几次。
   *
   * ## 从事件日志里数，不在内存里记
   *
   * 内核重启后内存归零，而"已经催过两次了"恰恰是重启后最该记得的事——不然每次重启
   * 都会把催办次数清零，一个永远卡住的任务就变成一台每次重启都重新催几轮的额度机器。
   *
   * ## 什么会让计数清零：**任务真的动了**
   *
   * 数法是把三类事件按 seq 混在一起顺着走，遇到"真的动了"就清零：
   *   - 状态迁移（含"人把阻塞解除、任务回到 assigned"）；
   *   - 被催的那一方在任务线程里说了话。
   *
   * 第二条不是可有可无的宽容。催办文案对 Worker 的原话是「用 send_message 说一句
   * 现在到哪一步了，平台就不再催」——计数若不因此回落，一个**每次都照做**的 Worker
   * 照样会被催满、任务被强制阻塞。那是"平台说了不做"，比不催更糟。
   *
   * 刻意**不**去反解幂等键的字符串前缀（那是它原来的做法）：那份格式在两个文件里
   * 各写一遍，任何一方改格式，这里会**返回 0 而不是报错**——上限永远数不到，
   * 于是变成静默的无限催办。这里读的是事件类型与 actor，两者都是结构，不是约定。
   */
  private async countNudges(task: TaskRecord, targetAgentId: string): Promise<number> {
    // **倒着读，遇到第一个重置点就停。**
    //
    // 原先是 asc + limit 200，读的是这条任务线程**最早**的 200 条事件。一个话多的
    // 任务（工具调用、进度播报都在同一条线程上）轻易就超过 200，于是催办计数永远
    // 从远古事件算出来、看不到近期的 nudge——上限数不到，就是这段注释上面说的那种
    // "静默的无限催办"，只是换了个原因重新出现。
    //
    // 倒序读则只关心"最近一次重置之后又催了几回"，语义与正序等价（重置点之前的
    // 计数本来就该丢弃），而且天然有界：正常情况下几条就撞到重置点。
    const events = await this.options.eventLog.query({
      taskId: task.id,
      types: [TASK_EVENT_TYPES.statusChanged, TASK_EVENT_TYPES.nudged, TASK_EVENT_TYPES.message],
      limit: 200,
      order: 'desc',
    });
    const target = actorForAgent(targetAgentId);
    let count = 0;
    for (const event of events) {
      // 重置点：状态动过（活推进了），或被催方在线程里说过话（它有回应）
      if (event.type === TASK_EVENT_TYPES.statusChanged) break;
      if (event.type === TASK_EVENT_TYPES.message && event.actor === target) break;
      if (event.type === TASK_EVENT_TYPES.nudged) count += 1;
    }
    return count;
  }

  /**
   * 催够了还是没动静 —— 转人（SPEC §6："仍失败任务标 blocked + 通知你"）。
   *
   * 继续催是无上限的额度支出，而且没人会知道。转人之后它在收件箱里是**显式待办**。
   *
   * 两种转法，按 {@link NudgePlan.escalation}：
   * - `block`：任务转阻塞（Worker 不动了）。人补齐东西后 `inbox reject` 推回去。
   * - `inbox`：**只发通知，状态不动**（验收方不动了）。活已经干完了，把它转成阻塞
   *   会让人以为是 Worker 出了问题，而正确的动作是人自己放行或打回。
   *
   * 两种都把执行者/验收方的状况一并说清楚：多数情况下根因在 Agent 那边
   * （睡着了叫不醒、被停用了、异常态），只说"任务卡住了"会让人从错误的一头开始查。
   */
  private async escalate(
    task: TaskRecord,
    plan: NudgePlan,
    idleMs: number,
    attempts: number,
  ): Promise<void> {
    const agent = await this.options.supervisor.get(plan.targetAgentId).catch(() => null);
    const who = plan.escalation === 'block' ? '执行者' : '验收方';
    const reason =
      `内核已催办 ${attempts} 次仍无动静：任务停在 ${task.status}，` +
      `最近一次动静是 ${Math.round(idleMs / 60_000)} 分钟前（判据：${plan.kind}）。` +
      (agent === null
        ? `${who}已不存在。`
        : `${who}「${agent.name}」当前是 ${agent.state}` +
          (agent.lastError ? `（${agent.lastError}）` : '') +
          '。');

    if (plan.escalation === 'block') {
      await this.options.taskService
        .blockForAgentFailure({ taskId: task.id, reason })
        .catch((error) => this.options.onError?.(error));
    } else {
      await this.options.taskService
        .notifyHuman({
          taskId: task.id,
          type: NOTIFICATION_TASK_EVENT_TYPES.reviewUndeliverable,
          severity: 'warn',
          title: `没人在验收：${task.title}`,
          detail: reason,
          hint:
            `你可以自己验收：coagent inbox approve task:${task.id}；` +
            `或打回：coagent inbox reject task:${task.id} --reason "…"`,
        })
        .catch((error) => this.options.onError?.(error));
    }
    this.options.onLog?.(reason);
  }

  // -------------------------------------------------------------------------
  // Agent 进程重试耗尽 → 它名下的任务不能悬着（SPEC §6）
  // -------------------------------------------------------------------------

  /**
   * 一个 Agent 被标成异常态之后，把它手上还在办的任务全部转阻塞。
   *
   * SPEC §6 的监督那一段写的是"仍失败**任务标 blocked** + 通知你"，但在本票之前
   * 只有"通知你"落了地——任务会永远停在 assigned/in_progress，而执行它的进程
   * 早就不存在了。这里补上前半句。
   *
   * 由 daemon 在订到 `notification.agent.failed` 时调用（而不是塞进监督者里）：
   * 监督者不该认识任务域，那条依赖一旦建立，Agent 生命周期与任务状态机就绑死了。
   */
  async blockTasksOfFailedAgent(agentId: string): Promise<void> {
    const agent = await this.options.supervisor.get(agentId).catch(() => null);
    // 分页走完：漏掉的任务会永远停在原状态，而它的执行者已经确定跑不起来了。
    const tasks: TaskRecord[] = [];
    const PAGE = 200;
    let afterId: string | undefined;
    for (;;) {
      const page = await this.options.taskService.list({
        assigneeAgentId: agentId,
        statuses: OPEN_STATUSES,
        order: 'asc',
        limit: PAGE,
        ...(afterId === undefined ? {} : { afterId }),
      });
      tasks.push(...page);
      if (page.length < PAGE) break;
      afterId = page[page.length - 1]!.id;
    }
    for (const task of tasks) {
      await this.options.taskService
        .blockForAgentFailure({
          taskId: task.id,
          actor: ACTOR_KERNEL,
          reason:
            `执行者「${agent?.name ?? agentId}」连续 resume 重试后仍无法运行，已被标为异常态` +
            `${agent?.lastError ? `（${agent.lastError}）` : ''}。这个任务没有人在做了。`,
          hint:
            `先修好执行者：coagent agent logs ${agent?.name ?? agentId} 看根因，` +
            `处理完 coagent agent wake ${agent?.name ?? agentId}；` +
            `然后把任务推回去：coagent inbox reject task:${task.id} --reason "执行者已恢复"`,
        })
        .catch((error) => this.options.onError?.(error));
    }
    if (tasks.length > 0) {
      this.options.onLog?.(
        `Agent ${agent?.name ?? agentId} 异常，它手上的 ${tasks.length} 个任务已转阻塞并进收件箱。`,
      );
    }
  }
}


function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    // 同上：不让一个几秒的等待成为进程退不出去的原因
    timer.unref?.();
  });
}
