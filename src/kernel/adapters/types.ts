/**
 * per-CLI 适配器接口（SPEC §2 约束 3、4、5、6；§6 Agent 生命周期）。
 *
 * ## 这个接口是为三家 CLI 设计的，不是为 Claude Code 一家
 *
 * Claude Code、Codex CLI、Kimi CLI 的能力**不对等**，且差距是结构性的：
 *
 * | 能力 | Claude Code | Codex | Kimi |
 * |---|---|---|---|
 * | 逐操作审批回调 | 有（`--permission-prompt-tool`） | 无，仅静态策略 | 无，仅 yolo/afk 两极 |
 * | OS 级沙箱 | 有 | 有，但 Windows 缺位 | 完全没有 |
 * | 额度耗尽可编程感知 | 有（stream-json 事件） | 靠退出码/输出探测 | 未查明 |
 * | 常驻交互进程 | stream-json 双向流稳定 | 待 12 号票实测 | 待 14 号票实测 |
 *
 * 所以接口的第一原则是：**能力必须可声明为"没有"，上层照着 capabilities 分支，
 * 而不是假定人人都有再去 catch 异常**。见 {@link AdapterCapabilities}。
 *
 * 第二原则是：**"退化为按需 spawn+resume"是一等公民而非补丁**。SPEC §6 明确允许
 * 交互模式不健壮的 CLI 退化，且要求"对上层透明"。因此 {@link AgentSession} 的语义
 * 被刻意定义成"一段可以收发消息的会话"，而不是"一个进程"——常驻实现里它背后是
 * 一个长活进程，一次性实现里它背后是每回合新起的进程，上层写的代码完全一样。
 * 见 {@link ProcessModel}。
 *
 * 第三原则是：**适配器只产出归一化事件，不认识事件日志**。适配器的输出是
 * {@link NormalizedEvent}（厂商中立），由 kernel/agents/events.ts 翻译成内核事件类型
 * 写进日志。12/14 号票的作者因此完全不需要读事件日志的代码。
 */

// ---------------------------------------------------------------------------
// 能力声明
// ---------------------------------------------------------------------------

/**
 * 进程形态（SPEC §6）。
 *
 * - `resident`：常驻交互进程。一个进程贯穿多个回合，消息经 stdin 即时注入。
 *   响应快，但要求该 CLI 的双向流式输入足够健壮。
 * - `oneshot`：按需 spawn + resume。每收到一条消息起一个新进程带 `--resume` 跑完退出。
 *   慢一些，但对交互模式不健壮的 CLI 是唯一可靠形态。
 *
 * 两者对上层**完全透明**：调度器只管 `session.send()`，不知道背后有没有活进程。
 * 唯一的可观察差异是 `session.pid` 在 oneshot 的回合间隙为 null。
 */
export type ProcessModel = 'resident' | 'oneshot';

/**
 * 会话恢复能力（SPEC §2 约束 4）。
 *
 * - `session-id`：能按 id 精确恢复（三家目前都是这一档）。
 * - `last-in-cwd`：只能恢复"该目录下最近一次"（如仅有 `--continue`）。
 * - `none`：无法恢复，唤醒等于开新会话，上下文只能靠任务目录文件重建。
 */
export type ResumeMode = 'session-id' | 'last-in-cwd' | 'none';

/** 沙箱能力。`unavailable-on-platform` 专门表达 Codex 在 Windows 上的处境。 */
export type SandboxSupport = 'os-level' | 'unavailable-on-platform' | 'none';

/**
 * 额度耗尽的可感知方式（SPEC §2 约束 2：额度耗尽是一等故障态）。
 *
 * 只有 Claude Code 能在事件流里直接读到 `rate_limit`；其余两家 11 号票只能退到
 * 退出码/输出探测，甚至完全测不出来。写死成"人人都有 rate_limit 事件"会让
 * 冻结机制在另两家上静默失效。
 */
export type RateLimitSignal = 'events' | 'exit-code' | 'none';

/** MCP 工具注入方式（内核工具面靠它送进 Agent，见 SPEC §10）。 */
export type McpInjection = 'config-flag' | 'config-file' | 'none';

/**
 * 一家 CLI 的能力矩阵。
 *
 * **上层必须先查这里再决定怎么用 Agent**，例如：
 * - 15 号票的逐操作审批：`perOperationApproval === false` 时不许假装能审批，
 *   要么退到静态策略要么明确拒绝该团队配置；
 * - 11 号票的额度冻结：`rateLimitSignal === 'none'` 时冻结只能靠人工或超时兜底；
 * - 14 号票的 Kimi：`sandbox === 'none'` 时编码任务必须强制走 worktree。
 */
export interface AdapterCapabilities {
  processModel: ProcessModel;
  resume: ResumeMode;
  /**
   * 会话是否按工作目录作用域。
   *
   * Claude Code 为 true（SPEC §2 约束 4：resume 必须回原 cwd）——适配器与监督者
   * 都必须用建 Agent 时记下的 cwd 拉起进程，绝不能用内核进程的当前目录。
   */
  sessionScopedToCwd: boolean;
  /** 运行中逐操作审批回调（SPEC §2 约束 5：只有 Claude Code 有）。 */
  perOperationApproval: boolean;
  /** 回合中途打断（15 号票的 `--interrupt` 依赖它）。 */
  interrupt: boolean;
  sandbox: SandboxSupport;
  rateLimitSignal: RateLimitSignal;
  mcpInjection: McpInjection;
  /** 事件流里能否区分子代理消息（Claude 的 parent_tool_use_id）。 */
  subagentAttribution: boolean;
  /**
   * 能否放行 cwd 之外的目录（见 {@link AgentSpawnSpec.additionalDirectories}）。
   *
   * `none` 不是"随便，反正忽略掉"：任务目录不在 cwd 这棵树下，声明 `none`
   * 等于宣告"这家 CLI 的 Worker 读不到 spec.md 也写不了 result.md"，
   * 上层必须据此改用别的落地方式（例如把任务目录直接设成该 Agent 的 cwd），
   * 而不是照常派单再收获一串无解的权限错误。
   */
  additionalDirectories: 'flag' | 'none';
}

// ---------------------------------------------------------------------------
// 归一化事件：三家的输出在此同构
// ---------------------------------------------------------------------------

/**
 * 厂商中立的事件种类。
 *
 * 新增种类的门槛应当很高：三家都能产出、或至少能明确表达"我这家没有"，
 * 否则会退化成"每家一套"，归一化就白做了。种类到内核事件类型的映射在
 * kernel/agents/events.ts。
 */
export type NormalizedEventKind =
  | 'session'
  | 'text'
  | 'thinking'
  | 'tool_use'
  | 'tool_result'
  | 'turn_end'
  | 'rate_limit'
  | 'notice'
  | 'error'
  | 'unrecognized';

/** 子代理归属：顶层回合为 null；子代理产生的消息带其父工具调用 id。 */
export type ParentToolUseId = string | null;

/**
 * 厂商给出的结构化额度快照（11 号票「厂商分池与额度冻结」的输入）。
 *
 * 字段一律**可为 null**：厂商随时可能改字段名，读不到时如实报 null 远好过
 * 猜一个默认值——`overageStatus` 猜成 'allowed' 会让平台在余额早已耗尽时
 * 继续派单，而症状只是一连串莫名其妙的失败回合。
 */
export interface RateLimitQuota {
  /** 额度窗口类型（Claude Code：`five_hour` / `seven_day` …）。 */
  windowType: string | null;
  /** 当前窗口的判定：`allowed` / `allowed_warning` / `rejected` …。 */
  status: string | null;
  /** 超额包（按量付费兜底）的判定。 */
  overageStatus: string | null;
  /** 超额包不可用的原因，如 `out_of_credits`。 */
  overageDisabledReason: string | null;
  /** 当前这一轮是不是正在吃超额包。 */
  usingOverage: boolean | null;
}

export type NormalizedEvent =
  /** 会话已建立/已确认 id。监督者据此持久化 sessionId，供日后 resume。 */
  | {
      kind: 'session';
      sessionId: string;
      model: string | null;
      /** CLI 自报的工作目录，用于校验"resume 真的回了原 cwd" */
      cwd: string | null;
      tools: string[];
      mcpServers: string[];
    }
  | { kind: 'text'; text: string; parentToolUseId: ParentToolUseId }
  | { kind: 'thinking'; text: string; parentToolUseId: ParentToolUseId }
  | {
      kind: 'tool_use';
      toolUseId: string;
      name: string;
      input: Record<string, unknown>;
      parentToolUseId: ParentToolUseId;
    }
  | {
      kind: 'tool_result';
      toolUseId: string;
      isError: boolean;
      /** 截断后的结果摘要——工具结果可能有几十 MB，事件日志不该整份吞下 */
      preview: string;
      parentToolUseId: ParentToolUseId;
    }
  /** 一个回合结束。ok=false 表示这一轮以错误告终（区别于进程崩溃）。 */
  | {
      kind: 'turn_end';
      ok: boolean;
      /** 该回合的最终文本，没有则 null */
      text: string | null;
      sessionId: string | null;
      costUsd: number | null;
      durationMs: number | null;
      numTurns: number | null;
      /** 厂商原样的结束原因（Claude 的 result.subtype），仅供展示与排错 */
      reason: string | null;
    }
  /**
   * 额度受限（SPEC §2 约束 2）。11 号票据此把该厂商池置冻结态。
   *
   * `resetAtEpochSec` 有值时说明能算出解冻时刻；为 null 时上层只能退避重试。
   *
   * **注意 `exhausted === false` 也会产生本事件**：厂商周期性播报"当前窗口还剩多少"
   * 时同样走这里（Claude Code 的 `rate_limit_event`）。11 号票要的是完整的额度视图，
   * 只在耗尽那一刻才报的话，冻结与解冻都只能靠猜。判定该不该停派一律看 `exhausted`。
   */
  | {
      kind: 'rate_limit';
      /** 厂商给出的分类：rate_limit / overloaded / five_hour / billing_error … */
      reason: string;
      resetAtEpochSec: number | null;
      retryAfterMs: number | null;
      /** true = 已确认耗尽（该停派）；false = 仅是一次可重试的退避，或只是一次额度播报 */
      exhausted: boolean;
      detail: string;
      /**
       * 厂商给出的结构化额度快照；拿不到就是 null。
       *
       * **必填而非可选**：可选会让"没这个能力"与"忘了填"长得一模一样，
       * 而两者的后果天差地别——11 号票看到 undefined 时无从判断该退到探测模式
       * 还是该报字段漂移。写成必填可空之后，三家适配器每一条 rate_limit
       * 都被编译器逼着表态（另两家只能靠退出码探测，如实写 null 即可）。
       */
      quota: RateLimitQuota | null;
    }
  /**
   * CLI 的带外提示（不是 Agent 说的话，也不一定是错误）。
   *
   * 存在的理由是一条真实故障：Claude Code 把"Stop hook 出错了"这件事只经
   * `system/notification` 播报一次。归成 `text` 会让 GUI 显示成 Agent 的发言，
   * 丢弃则等于把平台自己 spawn 出来的进程的健康问题藏起来——而这类问题的
   * 典型症状恰恰是"Worker 一直不结束回合"，没有这条线索几乎无法定位。
   *
   * 三家都有带外提示（升级提醒、配置告警、钩子失败），"我这家没有"用
   * 「从不产出本事件」表达即可。
   */
  | {
      kind: 'notice';
      severity: 'info' | 'warning' | 'error';
      /** 厂商给的稳定标识（Claude Code 的 `key`，如 `stop-hook-error`），可用于按类过滤。 */
      code: string | null;
      text: string;
    }
  /** CLI 报出的错误（不是进程崩溃，进程崩溃由监督者产出）。 */
  | { kind: 'error'; message: string; detail: string | null }
  /**
   * 没认出来的输出行。
   *
   * **刻意不丢弃**：CLI 升级会加新事件类型（SPEC §2 约束 6 的版本陷阱），
   * 静默吞掉等于把"平台看不懂新版本"这件事藏起来。落进事件日志后，
   * 一条 `SELECT ... WHERE type='agent.stream.unrecognized'` 就能发现该升级适配器了。
   */
  | { kind: 'unrecognized'; raw: string };

/** 适配器把归一化事件交给内核的出口。同步调用，实现方不得阻塞。 */
export type NormalizedEventSink = (event: NormalizedEvent) => void;

// ---------------------------------------------------------------------------
// 会话
// ---------------------------------------------------------------------------

/** 审批策略。跨三家的最小公约数是静态策略；逐操作回调只有 Claude Code 支持。 */
export interface PermissionPolicy {
  /**
   * 静态模式。三家语义不同，由各适配器翻译成自家 flag：
   * - `default`：按 CLI 自身默认（交互式会卡住，仅用于人陪着的场景）
   * - `accept-edits`：自动接受文件编辑
   * - `plan`：只读规划
   * - `bypass`：全放行（危险，Kimi 的 yolo 等价物）
   */
  mode: 'default' | 'accept-edits' | 'plan' | 'bypass';
  allowedTools?: string[];
  disallowedTools?: string[];
  /**
   * 逐操作审批工具（MCP 工具名，形如 `mcp__coagenthub__approval_prompt`）。
   *
   * **只有 `capabilities.perOperationApproval === true` 的适配器才允许收到它。**
   * 不支持的一家收到它必须**抛错**（15 号票裁决，见 codex/adapter.ts 的第二个
   * 执法点）——早先的处置是"忽略并报告一条事件"，而那不够：一个以为自己开了
   * 逐操作审批、实际跑在无审批状态下的 Worker，是本项目所有失败形态里代价最高的
   * 一种，且唯一的告知是一条无人值守时没人会看的事件。
   *
   * 该不该给这个字段，判据只有一处：`kernel/adapters/approval.ts` 的
   * `decideApprovalTool`。监督者与适配器两个执法点都只调它，谁都不许另写条件。
   */
  approvalTool?: string;
}

/**
 * 开新会话 还是 续原会话。
 *
 * 刻意做成判别联合而不是 `sessionId: string | null` + `resume: boolean` 两个字段：
 * 后者能拼出 `{ resume: true, sessionId: null }` 这种非法组合，而三家适配器
 * 各自校验一遍迟早会漏。这里让非法状态压根写不出来。
 *
 * `new` 允许带 sessionId —— 由内核先把 id 定死再拉进程。这不是可有可无的优化：
 * Claude Code 的 `system/init`（会话 id 的来源）要等第一条消息之后才发，
 * 进程若在此之前崩掉，靠回报拿 id 的做法就永远拿不到，续接直接断线。
 */
export type SessionStart =
  | { mode: 'new'; sessionId?: string | undefined }
  | { mode: 'resume'; sessionId: string };

/** 拉起一段 Agent 会话所需的全部信息。 */
export interface AgentSpawnSpec {
  agentId: string;
  /**
   * 工作目录。**SPEC §2 约束 4：resume 必须回这里**，因此它是持久化字段而非
   * 每次现算的值——监督者从 DB 读回来原样传入。
   */
  cwd: string;
  session: SessionStart;
  /** 平台协议层 + 身份层提示词（SPEC §9.2），追加在 CLI 默认系统提示词之后。 */
  appendSystemPrompt?: string | undefined;
  model?: string | undefined;
  permission: PermissionPolicy;
  /** MCP 配置（内核工具面）。适配器按 capabilities.mcpInjection 决定怎么送进去。 */
  mcpConfig?: Record<string, unknown> | undefined;
  /**
   * cwd 之外还允许读写的目录（SPEC §8.2 任务目录、§8.4 worktree）。
   *
   * ## 这是闭环的前提，不是可选的优化（本项目全篇唯一的权威说明，别处只引用）
   *
   * 任务目录在 `~/.coagenthub/tasks/` 下，与 Agent 的 cwd 根本不在一棵树上，
   * 而 spec.md / plan.md / progress/ / result.md 全在那里（SPEC §8.1：内容落盘、
   * Agent 直接读写）。CLI 默认只放行 cwd，实测会硬阻断：
   * 「was blocked. For security, Claude Code may only access files in the allowed
   * working directories for this session」。
   *
   * 症状与根因离得极远：Worker 读不到需求、写不出结果，只能回一句"我被挡住了"
   * 就收工；平台侧看到的却只是"任务一直停在 assigned"。真实闭环第一次跑通前，
   * 挡在路上的正是这一条。
   *
   * 支持与否由 {@link AdapterCapabilities.additionalDirectories} 声明，
   * 不支持的一家必须声明 `none` 而不是静默忽略本字段。
   */
  additionalDirectories?: string[] | undefined;
}

/**
 * ## 这里**刻意没有** `env`（10 号票删除，别再加回来）
 *
 * 曾经有一个 `env?: Record<string, string>`，声明成"附加环境变量，与内核进程环境合并"。
 * 两家适配器**都不读它**：Claude 与 Codex 传给子进程的都是各自 `CliAdapterOptions.env`
 * （per-厂商的进程环境），与本结构体上的这个字段毫无关系。也就是说，一个上层调用方
 * 设了它、编译通过、运行不报错、而它一点效果都没有——正是本项目明令禁止的失败形态
 * （"设了没生效且不报错"），而且当时有两个实现同时坐实。
 *
 * 处置是**删掉**而不是接通，理由是接通它需要先回答三个此刻没有答案的问题：
 * 谁来决定合并顺序（Agent 的 env 能不能覆盖 `CODEX_HOME` / `CLAUDE_CONFIG_DIR`
 * 这种关乎凭据的变量）、`env` 算不算一项要在 {@link AdapterCapabilities} 里显式声明的
 * 能力、以及 Kimi 那家还没实测。为一个没有使用者的字段现在就把这三个问题拍死，
 * 拍错的概率远大于收益。类型上删掉之后，任何人想设它都会**编译失败**——
 * 这正是"让非法状态写不出来"的做法。
 *
 * 将来真要 per-Agent 环境变量（例如给不同 Worker 配不同的 `GIT_AUTHOR_NAME`），
 * 正确的加法是：在 `AdapterCapabilities` 加一个维度让三家显式表态，
 * 在两家适配器里真的合并进 `spawnCli` 的 env，并补一条"哪些变量禁止被覆盖"的白名单。
 */

/** 注入给 Agent 的一条消息。 */
export interface AgentInboundMessage {
  text: string;
  /**
   * 立即打断当前回合（SPEC §6：人可打断，Agent 间永不互相打断）。
   * capabilities.interrupt 为 false 时适配器必须抛 `precondition_failed`，不许静默降级。
   */
  interrupt?: boolean;
}

export interface SessionExit {
  code: number | null;
  signal: NodeJS.Signals | null;
  /** true = 内核主动停的（休眠/停机），false = 意外退出，监督者要走 resume 重试。 */
  intentional: boolean;
  /** stderr 尾巴，用于把失败原因写进事件日志 */
  stderrTail: string;
}

/**
 * ## 给 oneshot 适配器实现者的关键约定（12/14 号票请读这段）
 *
 * `exited` 兑现的语义是「**这段会话结束了**」，不是「某个进程退出了」。
 *
 * oneshot 形态下每个回合都会起一个新进程、跑完就退——那是**正常的回合结束**，
 * 此时绝不能兑现 `exited`。监督者把 `exited` 兑现（且 `intentional === false`）
 * 一律理解为"崩了，该 resume 重试"，于是每个正常回合结束都会触发一次重试，
 * 直接把重试上限烧穿、把 Agent 标成异常。
 *
 * oneshot 实现应当：
 * - 回合内进程正常退出（退出码 0，且拿到了终结事件）→ 只产出 `turn_end`，`exited` 保持挂起；
 * - 回合内进程异常退出（非 0，或没等到终结事件）→ 兑现 `exited`，`intentional: false`；
 * - `stop()` 被调用 → 兑现 `exited`，`intentional: true`；
 * - 回合间隙 `pid` 为 null 是合法的，上层不得假设它一直有值。
 *
 * **可运行的参考实现 + 契约测试**：`test/integration/oneshot-adapter-contract.test.ts`。
 * 那里有一个完整的 oneshot 适配器跑在真正的监督者上，上面四条各有一个用例钉住。
 * 12/14 号票照着它写即可。
 */

/**
 * 一段活着的 Agent 会话。
 *
 * 注意它是"会话"不是"进程"：oneshot 形态的适配器在回合间隙没有进程，但会话仍然
 * 有效、仍然可以 send。上层不得假设 `pid` 一直有值。
 */
export interface AgentSession {
  readonly agentId: string;
  readonly vendor: VendorId;
  /** 常驻形态下是子进程 pid；oneshot 形态在回合间隙为 null。 */
  readonly pid: number | null;
  /** 已知的会话 id（session 事件到达后才有值）。 */
  readonly sessionId: string | null;
  /** 注入一条消息。 */
  send(message: AgentInboundMessage): Promise<void>;
  /**
   * 优雅终止（SPEC §6 休眠路径）。先关 stdin 让 CLI 自然收尾，超时再升级到信号。
   * 解决后 `exited` 兑现且 `intentional === true`。
   */
  stop(options?: { timeoutMs?: number; force?: boolean }): Promise<SessionExit>;
  /** 会话终止的兑现。**意外退出也会兑现**，监督者靠它触发 resume 重试。 */
  readonly exited: Promise<SessionExit>;
}

// ---------------------------------------------------------------------------
// 适配器
// ---------------------------------------------------------------------------

/** 已登记的 CLI 厂商。新增一家必须同时在 registry.ts 登记实现。 */
export const VENDOR_IDS = ['claude-code', 'codex', 'kimi'] as const;
export type VendorId = (typeof VENDOR_IDS)[number];

export interface AdapterProbe {
  available: boolean;
  version: string | null;
  /**
   * 不可用时给人看的中文原因。
   *
   * 两类都在这里，别以为只有环境问题：
   *   - **环境**：未安装、未登录、版本过低…
   *   - **策略**：这台机器上的这份配置不允许建这家的 Agent。现有一例是 Codex 在
   *     Windows 上拿不到 OS 沙箱、而配置显式选了 `refuse-create` 时拒绝创建
   *     （见 adapters/codex/adapter.ts 的 `windowsSandboxRefusal`）。
   *
   * 之所以两类合流：监督者 `create()` 调 probe 的目的就是"把'这家用不了'的判断全部
   * 挡在建记录之前"，而策略拒绝与环境不可用对调用方是同一件事——都得不到可用的 Agent。
   * 拆成两个钩子只会让其中一个被将来的新调用方忘掉。
   *
   * 因此文案要**自带出路**：拿到它的人只看得见这一句话（监督者原样转成
   * `precondition_failed` 的 message），说不清怎么改就等于说不清。
   */
  reason: string | null;
}

export interface CliAdapter {
  readonly vendor: VendorId;
  readonly capabilities: AdapterCapabilities;
  /**
   * 探测 CLI 是否可用。**不得触发任何模型调用**——订阅额度按账号共享且耗尽是
   * 一等故障态（SPEC §2 约束 2），探测烧额度是不可接受的。只查版本号一类免费信息。
   */
  probe(): Promise<AdapterProbe>;
  /** 拉起会话。resident 形态会真的起进程；oneshot 形态可能只是记下状态。 */
  start(spec: AgentSpawnSpec, sink: NormalizedEventSink): Promise<AgentSession>;
}
