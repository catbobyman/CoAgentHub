import fs from 'node:fs';
import { type ChildProcess } from 'node:child_process';
import { CoagentError } from '../../../shared/errors.js';
import { configFilePath } from '../../../shared/paths.js';
import { approvalRefusalError, decideApprovalTool } from '../approval.js';
import { createLineSplitter } from '../jsonl.js';
import {
  execCli,
  resolveExecutable,
  spawnCli,
  terminateProcessTreeAndWait,
  type ProcessTreeKiller,
} from '../spawn.js';
import { MCP_SERVER_NAME } from '../../mcp/config.js';
import { createCodexNormalizer } from './normalize.js';
import type {
  AdapterCapabilities,
  AdapterProbe,
  AgentInboundMessage,
  AgentSession,
  AgentSpawnSpec,
  CliAdapter,
  NormalizedEvent,
  NormalizedEventSink,
  PermissionPolicy,
  SessionExit,
} from '../types.js';

/**
 * Codex CLI 适配器（SPEC §2 约束 1/3/5/6、§6）。
 *
 * ## 形态：**按需 spawn + resume**（oneshot），不是常驻
 *
 * 这不是偷懒，是 Codex 无头接口的形状决定的：`codex exec` 没有
 * `--input-format stream-json` 这类**双向**流式输入通道，一个进程只跑一个回合、
 * prompt 从 stdin 读完就开始干活、干完就退。SPEC §6 明确允许"个别 CLI 交互模式
 * 不健壮时退化为按需 spawn+resume（对上层透明）"，02 号票把这条路做成了接口的
 * 一等公民，这里就是它的第一个真实使用者。
 *
 * 对上层的唯一可观察差异是 `pid` 在回合间隙为 null。监督者、事件映射、REST、CLI
 * 一行都不用改。
 *
 * ## 实测（codex-cli 0.145.0，本机 win32，已登录 ChatGPT）出来的四条硬事实
 *
 * 1. **会话 id 内核指定不了**。`codex exec` 没有 `--session-id` 之类的旗标，thread id
 *    由 CLI 自己生成，第一行 `thread.started` 才报出来。因此 {@link AgentSpawnSpec}
 *    里 `session.mode === 'new'` 时带的 sessionId **必须忽略**——那是给 Claude Code
 *    准备的（它能预先定死 id）。好在 `thread.started` 早于任何模型调用，
 *    "崩在拿到 id 之前"的窗口只有几毫秒。
 * 2. **没有 `--append-system-prompt`**。平台协议层（SPEC §9.2）只能拼进首个回合的
 *    prompt 里送进去；resume 之后它在会话上下文里，不必重发。
 * 3. **Windows 上 OS 沙箱不可用**（SPEC §2 约束 1 的实证）：显式要沙箱时每条命令都会
 *    以 `windows sandbox: orchestrator_helper_launch_canceled: ShellExecuteExW failed
 *    to launch setup helper: 1223` 失败——它要拉一个需要 UAC 提权的 setup helper，
 *    而无头内核永远满足不了 UAC。因此 Windows 上默认走 `bypass` 降级
 *    （补偿手段是 07 号票落地的 worktree 弱隔离），降级见 {@link buildPermissionArgs}；
 *    不接受无沙箱 Codex 的人可以显式开 `refuse-create`，见 {@link windowsSandboxRefusal}。
 * 4. **`--full-auto` 还在，但已废弃**（SPEC §2 约束 6 的版本陷阱）：0.145.0 打一句
 *    `warning: --full-auto is deprecated; use --sandbox workspace-write instead` 就继续跑。
 *    这里一律不用它。
 */

export type WindowsSandboxPolicy = 'refuse-create' | 'bypass' | 'as-requested';

export interface CodexAdapterOptions {
  /** 可执行文件名或路径，默认 `codex`。 */
  command?: string;
  /** 前置参数。测试用它把命令换成 `node <假 CLI>`；生产环境为空。 */
  commandArgs?: string[];
  env?: NodeJS.ProcessEnv;
  /**
   * 平台。**仅测试注入用**，生产一律取 `process.platform`。
   *
   * 有它才能在一台机器上把 Windows 与非 Windows 两条分支都跑到——
   * 靠 `skip: process.platform !== 'win32'` 的写法永远只跑得到其中一条，
   * 而"非 Windows 完全不受影响"恰恰是 {@link windowsSandboxRefusal} 要保证的性质。
   */
  platform?: NodeJS.Platform;
  /**
   * Windows 上要求沙箱时怎么办。
   *
   * - `bypass`（默认）：改用 `--dangerously-bypass-approvals-and-sandbox`，
   *   并产出一条 error 事件把这次降级说清楚。隔离退回平台自管（SPEC §2 约束 1：
   *   v1 用 git worktree 弱隔离，07 号票已落地）。不这么做的话 Worker 一条命令都
   *   跑不了，而症状是"Agent 干活全失败"，排查起来极贵。
   * - `refuse-create`：**拒绝创建 Codex Agent**，见 {@link windowsSandboxRefusal}。
   *   worktree 是弱隔离而非强沙箱——"我不接受无沙箱的 Codex"的人用这一档，
   *   它是这个意思的唯一表达方式，不要因为默认档是 bypass 就删掉它。
   * - `as-requested`：照原样把沙箱模式传下去，命令会失败。想要"跑不成也不放权"
   *   的人可以选它。
   *
   * **`refuse-create` 与 `as-requested` 不是一回事**，别拿后者当前者用：后者是
   * "照传，于是每条命令都失败"——Agent 建起来了、看着在跑、实际什么都干不成；
   * 前者是"压根不让建"，失败发生在人还在看屏幕的那一刻。
   */
  windowsSandbox?: WindowsSandboxPolicy;
  /**
   * 是否给 Worker 加 `--ignore-user-config`（不读 `$CODEX_HOME/config.toml`，认证仍走 CODEX_HOME）。
   *
   * 默认 **false**。这是一个有取舍的默认值，说清楚：不加这个旗标时，用户
   * `~/.codex/config.toml` 里配的**全部 MCP server**（浏览器自动化之类）都会进到
   * Worker 的工具面里。Claude 那家有 `--strict-mcp-config` 可以只留我们注入的那一份，
   * Codex 只有"全读/全不读"两档——而"全不读"会连模型、provider、skills 一起丢掉，
   * 那是用户明确配过的东西，静默丢弃更糟。需要收紧工具面的用户显式打开它。
   */
  ignoreUserConfig?: boolean;
  onLog?: (message: string) => void;
  /** 进程树边界的测试注入点；生产调用不传。 */
  processTreeKiller?: ProcessTreeKiller;
  /** 最终强杀后等待 close 的宽限；仅测试缩短，生产默认 3 秒。 */
  killGraceMs?: number;
}

/**
 * 安装提示。**函数而不是常量**（25 号票）：这句话里要出现配置文件的**真实**路径，
 * 而 `COAGENTHUB_HOME` 可以把数据根挪走——模块加载时求值会把第一次读到的值冻死。
 */
const installHint = (): string =>
  '请先安装并登录 Codex CLI（npm i -g @openai/codex，然后 codex login），' +
  `或在 ${configFilePath()} 的 agents.vendors.codex.command 指定它的完整路径。`;

/**
 * Windows 上为什么拿不到沙箱。降级说明与拒绝文案共用这一段——
 * 抄两份的话迟早只有一处会跟着实测结论更新。
 */
const WINDOWS_SANDBOX_UNAVAILABLE =
  'Codex 的 OS 沙箱在 Windows 上不可用：它要拉一个需要 UAC 提权的 setup helper，' +
  '而无头内核永远满足不了 UAC（实测每条命令都以 "windows sandbox: ' +
  'orchestrator_helper_launch_canceled" 失败）';

/**
 * Windows 上该不该拒绝创建这个 Codex Agent；可以创建则返回 null。
 *
 * ## 这一档为什么还在（默认档曾是它，07 号票落地后改回 bypass）
 *
 * 降级本身的判断是对的——不降级则 Worker 每条命令都失败，症状是"Agent 干活全失败"，
 * 排查极贵。SPEC §2 约束 1 给"无沙箱"配的补偿手段是 git worktree 弱隔离，
 * **已由 07 号票落地**，于是默认档按票面回写标记改回 `bypass`。
 *
 * 但 worktree 是**弱隔离**而非强沙箱：它管住"写到哪里"，管不住"这台机器上还能
 * 碰什么"。总会有人不接受一个对整机无限制、且无人值守的 shell——`refuse-create`
 * 是"我不接受无沙箱的 Codex"这句话的唯一表达方式，**这一档不许删**。
 *
 * 这跟本项目已立的「**能力必须可声明为"没有"，严禁"设了没生效且不报错"**」是同一条
 * 原则：这一档的用户要的是"建都不让建"，那就得在建的那一刻说清，而不是放行之后
 * 留一条无人值守时没人会看的 error 事件。
 *
 * ## 与权限档位无关，是故意的
 *
 * 判据只看平台与本项配置，**不看 `permission.mode`**。因为在 Windows 上没有任何一档
 * 能让 Codex 拿到沙箱：`bypass` 是明说不要，`accept-edits` / `plan` 只能降级，
 * `default` 走 Codex 自己的默认沙箱、于是每条命令失败。"Windows 上的 Codex 只有
 * 无沙箱一种跑得起来的形态"是平台级事实，闸门就按平台级事实设，少一个会漂移的条件。
 *
 * ## 两个执法点必须共用这一个函数
 *
 * {@link CliAdapter.probe}（建记录之前）与 {@link buildPermissionArgs}（唤醒时的兜底）
 * 都只调它，**谁都不许就地另写一份条件**。写两份的下场是可预见的：一处按平台判、
 * 一处顺带把 `permission.mode` 掺进去，于是同一套配置在两个执法点给出不同答案。
 * 这种分叉不会报错，只会让某一条路径悄悄放行。
 */
export function windowsSandboxRefusal(options: {
  platform: NodeJS.Platform;
  windowsSandbox: WindowsSandboxPolicy;
}): string | null {
  if (options.platform !== 'win32' || options.windowsSandbox !== 'refuse-create') return null;
  return (
    `拒绝在 Windows 上创建 Codex Agent（agents.vendors.codex.windowsSandbox = "refuse-create"）。` +
    `${WINDOWS_SANDBOX_UNAVAILABLE}——` +
    `也就是说 Windows 上的 Codex Agent 只有"完全无沙箱"一种跑得起来的形态。\n` +
    `SPEC §2 约束 1 给无沙箱配的补偿手段是 git worktree 弱隔离（07 号票，已落地），` +
    `但它是弱隔离而非强沙箱：你选了 refuse-create，平台尊重这个选择，` +
    `在建记录之前就拦住，而不是放行之后留一条无人值守时没人会看的 error 事件。\n` +
    `两条出路，选一条：\n` +
    `  1. 接受 worktree 弱隔离作为补偿：把 ${configFilePath()} 里的 ` +
    `agents.vendors.codex.windowsSandbox 设为 "bypass"（或设环境变量 ` +
    `COAGENTHUB_CODEX_WINDOWS_SANDBOX=bypass；这也是默认档）。此后 Codex Agent 以 ` +
    `--dangerously-bypass-approvals-and-sandbox 运行，隔离退回平台自管的 worktree。\n` +
    `  2. 换用 Claude Code：建 Agent 时加 \`--vendor claude-code\`。它不依赖 OS 沙箱，` +
    `在 Windows 上照样按 agents.permissionMode 收紧权限。`
  );
}

/** 停机时给正在跑的回合多少时间自己收尾，超了就精确杀进程树。 */
const DEFAULT_STOP_GRACE_MS = 3000;
/** 强杀之后再等多久确认它真的没了。 */
const KILL_GRACE_MS = 2000;
const STDERR_TAIL_LIMIT = 8192;

/**
 * Codex 的能力矩阵。
 *
 * 与 Claude Code 相比缺口很大，**必须如实声明**——上层照着 capabilities 分支，
 * 假装有再去 catch 异常会让"设了没生效且不报错"这种失败形态混进来。
 */
export function codexCapabilities(platform: NodeJS.Platform = process.platform): AdapterCapabilities {
  return {
    // SPEC §6 的退化路径：Codex 没有双向流式输入，一个进程一个回合
    processModel: 'oneshot',
    resume: 'session-id',
    // `codex exec resume <id>` 默认按 cwd 过滤会话（`--all` 才关掉），
    // 因此续接必须回原 cwd，与 Claude 同款纪律
    sessionScopedToCwd: true,
    // SPEC §2 约束 5：逐操作审批回调只有 Claude Code 有。Codex 只有静态策略。
    perOperationApproval: false,
    // 一次性形态下没有"回合中途"这回事：进程要么在跑要么不在
    interrupt: false,
    // SPEC §2 约束 1：Codex 的 OS 沙箱在 Windows 上要 UAC 提权的 setup helper，
    // 无头内核用不了（本机实测）。其余平台是 Seatbelt / Landlock，可用。
    sandbox: platform === 'win32' ? 'unavailable-on-platform' : 'os-level',
    // 实测：`--json` 流里**没有**任何额度字段（用量与 resets_at 只在会话存档的
    // token_count 里）。只能靠回合失败时的错误文案 + 退出码探测。
    rateLimitSignal: 'exit-code',
    // `-c mcp_servers.<名字>.url="…"`，实测有效（codex mcp list 能看到注入进去的那一份）
    mcpInjection: 'config-flag',
    // `--json` 流里没有父工具调用 id；子代理在流上只是一次 collab_tool_call
    subagentAttribution: false,
    // `--add-dir`（实测 0.145.0 顶层与 exec 子命令都有）。任务目录不在 cwd 这棵树下，
    // 没有它 Worker 读不到 spec.md 也写不了 result.md——Claude 侧正是栽在这一条上。
    additionalDirectories: 'flag',
  };
}

/** 从 `codex --version` 的输出（`codex-cli 0.145.0`）里抠版本号。 */
export function parseCodexVersion(output: string): string | null {
  const match = /(\d+\.\d+\.\d+)/.exec(output);
  return match ? match[1]! : null;
}

interface PermissionArgs {
  args: string[];
  /** 本次做了降级就给一段中文说明，会作为 error 事件进日志；没降级为 null。 */
  degradation: string | null;
  /** 声明了但这家根本不支持的策略字段，同样要说出来而不是静默忽略。 */
  unsupported: string[];
}

/**
 * 静态审批策略 → Codex 的旗标（SPEC §2 约束 5：Codex 只有静态策略）。
 *
 * ## 为什么沙箱走 `-c sandbox_mode=…` 而不是 `--sandbox`
 *
 * 实测 0.145.0：`codex exec` 有 `--sandbox`，但 **`codex exec resume` 没有**。
 * 两条路径若一条用旗标一条用配置覆写，就会出现"首轮沙箱生效、续接之后悄悄换了策略"
 * 这种没人查得出来的漂移。`-c sandbox_mode=…` 两条路径都吃，所以统一走它。
 *
 * ## Windows 上的降级与拒绝
 *
 * 见 {@link CodexAdapterOptions.windowsSandbox}。降级**必须可见**——
 * 返回的 degradation 会被当成 error 事件写进日志。
 *
 * `refuse-create` 档下这里**抛错**而不是返回参数。这是第二道闸门：
 * 建 Agent 那一步由 {@link CliAdapter.probe} 拦（拦得早，不留记录），但
 * `autoStart: false` 建的 Agent 不走 probe，被消息唤醒时直奔 start。少了这一道，
 * 它会静默落到下面某个 return 上，而没有任何地方说过一句话——又是一次
 * "设了没生效且不报错"。
 *
 * ## 闸门必须排在所有 return 之前，包括 `bypass` 与 `default` 那两个
 *
 * 判据与 `probe()` 完全同一个：{@link windowsSandboxRefusal}，**只看平台与本项配置，
 * 不看 `permission.mode`**。这一点不是细节：闸门若排在 `mode === 'bypass'` /
 * `mode === 'default'` 的提前 return 之后，`probe()` 会一律拒、这里却只拒
 * accept-edits 与 plan——**同一条策略在两个执法点给出不同答案**，正是本次改动要消灭
 * 的那个模式，只是换了个位置。而且那个"例外"没有任何正面价值：`probe()` 已经拦住了
 * 带 autoStart 的创建，例外唯一能生效的地方恰恰是绕过 probe 的那条路，
 * 也就是说它是个洞而不是一项特性。
 *
 * 有人会觉得 `permissionMode: 'bypass'` 的人"已经全局放权了，不该再被拦"。不成立：
 * 那一档说的是"我不要审批"，而 `windowsSandbox` 说的是"我认不认可在 Windows 上跑一个
 * 没有 OS 沙箱的 Codex"——后者更具体；选了 `refuse-create` 的人已经明确说了"不认可"，
 * 那 permissionMode 是什么都改变不了这个决定。**一个开关，一处语义**。
 */
export function buildPermissionArgs(
  permission: PermissionPolicy,
  options: { platform: NodeJS.Platform; windowsSandbox: WindowsSandboxPolicy },
): PermissionArgs {
  // 排在最前面，先于 unsupported 的收集与任何 return：这套配置压根不该拉起 Codex，
  // 剩下的都无从谈起。判据与 probe() 共用一个函数，不许在这里另写一份条件。
  const refusal = windowsSandboxRefusal(options);
  if (refusal !== null) {
    throw new CoagentError('precondition_failed', refusal, {
      details: {
        vendor: 'codex',
        platform: options.platform,
        windowsSandbox: options.windowsSandbox,
        // 报请求的**档位**而不是推导出的 sandbox_mode：四档都会走到这里，
        // 而 bypass / default 两档根本没有 sandbox_mode 可言。
        permissionMode: permission.mode,
      },
    });
  }

  // 逐操作审批的**第二个执法点**（15 号票；SPEC §2 约束 5）。
  //
  // 主执法点在 `AgentSupervisor.startProcess`：它按平台策略与本家能力决定传不传
  // approvalTool，`required` 档下压根不会走到这里。这一道兜的是**绕过监督者**
  // 直接拿着 approvalTool 调适配器的路径（与 windowsSandboxRefusal 那两道同款结构）。
  //
  // 早先这里的处置是"记进 unsupported、发一条 error 事件然后照常跑"。那不够：
  // 一个以为自己开了逐操作审批、实际跑在无审批状态下的 Codex Worker，是本项目
  // 所有失败形态里代价最高的一种——用户按"有人把关"的预期把危险操作交给它，
  // 而其实没有任何人在把关，且唯一的告知是一条无人值守时没人会看的事件。
  // 所以改成**抛错**：判据与主执法点共用 decideApprovalTool，文案共用
  // approvalRefusalError，两处说的是同一句话。
  //
  // 想让 Codex 在开着审批的平台上照样跑，正确做法是把 agents.approvalMode 设成
  // "where-supported"——那一档监督者压根不会把 approvalTool 传下来，于是走不到这里。
  if (permission.approvalTool) {
    const decision = decideApprovalTool({
      vendor: 'codex',
      capabilities: codexCapabilities(options.platform),
      // 能走到这里就说明调用方**要**逐操作审批，等价于 required 档
      policy: 'required',
      permissionMode: permission.mode,
      toolRef: permission.approvalTool,
      mcpInjected: true,
    });
    if (decision.refusal !== null) throw approvalRefusalError('codex', decision.refusal);
  }

  const unsupported: string[] = [];
  // Codex 没有 --allowedTools/--disallowedTools 的等价物（execpolicy .rules 是命令级白名单，
  // 语义对不上，不拿它硬凑）
  if (permission.allowedTools?.length) unsupported.push(`allowedTools=${permission.allowedTools.join(',')}`);
  if (permission.disallowedTools?.length)
    unsupported.push(`disallowedTools=${permission.disallowedTools.join(',')}`);

  if (permission.mode === 'bypass') {
    return { args: ['--dangerously-bypass-approvals-and-sandbox'], degradation: null, unsupported };
  }
  if (permission.mode === 'default') {
    // "按 CLI 自身默认"就是一个旗标都不传
    return { args: [], degradation: null, unsupported };
  }

  const sandboxMode = permission.mode === 'plan' ? 'read-only' : 'workspace-write';

  if (options.platform === 'win32' && options.windowsSandbox === 'bypass') {
    return {
      args: ['--dangerously-bypass-approvals-and-sandbox'],
      degradation:
        `${WINDOWS_SANDBOX_UNAVAILABLE}，请求的 sandbox_mode=${sandboxMode} 已降级为 ` +
        `--dangerously-bypass-approvals-and-sandbox。` +
        `隔离退回平台自管（SPEC §2 约束 1：v1 用 git worktree 弱隔离）；` +
        `要改回"跑不成也不放权"，把 agents.vendors.codex.windowsSandbox 设为 "as-requested"；` +
        `要连建都不让建，设为 "refuse-create"。`,
      unsupported,
    };
  }

  return {
    args: ['-c', `sandbox_mode="${sandboxMode}"`, '-c', 'approval_policy="never"'],
    degradation: null,
    unsupported,
  };
}

/**
 * 一条排队中的注入消息。
 *
 * `accepted` / `rejected` 只有**队首那一条**才有：它是当场就要起进程的那一条，
 * 起不来（CLI 被卸载了、目录没了）时调用方应该当场知道。排在后面的那些
 * **入队即受理**，绝不能让调用方等一个可能几分钟的回合——见 {@link CodexSession.send}。
 */
interface QueuedMessage {
  text: string;
  accepted?: () => void;
  rejected?: (error: unknown) => void;
}

class CodexSession implements AgentSession {
  readonly agentId: string;
  readonly vendor = 'codex' as const;

  private child: ChildProcess | null = null;
  private threadIdValue: string | null;
  /** 已经跑成过至少一个回合？决定下次是 `exec` 还是 `exec resume`。 */
  private established: boolean;
  private stopping = false;
  private settled = false;
  private turnCount = 0;
  private stderrTail = '';
  /** 最近一个回合进程的真实退出码/信号，供 stop() 如实上报。 */
  private lastExit: { code: number | null; signal: NodeJS.Signals | null } | null = null;
  private notifiedDegradation = false;
  private readonly pending: QueuedMessage[] = [];
  private running = false;
  private resolveExit!: (exit: SessionExit) => void;
  readonly exited: Promise<SessionExit>;

  constructor(
    private readonly spec: AgentSpawnSpec,
    private readonly sink: NormalizedEventSink,
    private readonly config: {
      command: string;
      commandArgs: string[];
      env: NodeJS.ProcessEnv;
      permission: PermissionArgs;
      ignoreUserConfig: boolean;
      processTreeKiller?: ProcessTreeKiller;
      killGraceMs: number;
      onLog?: ((message: string) => void) | undefined;
    },
  ) {
    this.agentId = spec.agentId;
    // 续接时 id 是内核从 DB 读回来的 thread id；开新会话时**忽略**传进来的 id ——
    // Codex 指定不了会话 id，编一个记下来只会在 resume 时指向一个不存在的会话。
    this.threadIdValue = spec.session.mode === 'resume' ? spec.session.sessionId : null;
    this.established = spec.session.mode === 'resume';
    this.exited = new Promise<SessionExit>((resolve) => {
      this.resolveExit = resolve;
    });
  }

  /** 回合间隙没有进程 —— 一次性形态的正常状态，上层不得假设它一直有值。 */
  get pid(): number | null {
    return this.child?.pid ?? null;
  }

  get sessionId(): string | null {
    return this.threadIdValue;
  }

  private emit(event: NormalizedEvent): void {
    try {
      this.sink(event);
    } catch {
      /* 一个订阅者抛错不能拖垮整条流（与 EventLog.emit 同款纪律） */
    }
  }

  /**
   * 注入一条消息。
   *
   * **兑现的语义是"消息已受理"，绝不是"这一回合跑完了"。**
   *
   * 这一条是硬要求，不是优化：`AgentSupervisor.send` 是**持着该 Agent 的锁**
   * `await` 这个 promise 的，而它的调用方是 `TaskService` 里的 `delegate_task` /
   * `submit_task` —— 也就是另一个 Agent 正在等响应的 MCP 工具调用，以及 REST 请求。
   * 一个真实 Codex 回合动辄几分钟；在这里多等一秒，上游就多挂一秒。
   *
   * 所以分两种情形：
   * - **空闲**：当场起进程，起不来（CLI 被卸载、目录没了）就拒绝，让调用方立刻知道。
   *   写进 stdin 之后就返回，不等回合跑完。
   * - **正忙**：入队即兑现。上一回合结束后由 {@link pump} 接着起下一个进程。
   *   这正是 SPEC §6 说的"新消息默认排队，回合结束后注入"；而且 Codex 同一会话
   *   并发跑两个进程会抢同一份会话存档，串行是必须的。
   */
  send(message: AgentInboundMessage): Promise<void> {
    if (message.interrupt) {
      // capabilities.interrupt 为 false 时必须抛，不许静默降级成排队——
      // 用户以为打断了、实际没有，是本项目明令禁止的失败形态
      return Promise.reject(
        new CoagentError(
          'precondition_failed',
          `Codex 是一次性进程形态，没有"回合中途打断"这回事（capabilities.interrupt=false）。`,
          { details: { agentId: this.agentId, vendor: 'codex' } },
        ),
      );
    }
    if (this.stopping || this.settled) {
      return Promise.reject(
        new CoagentError('precondition_failed', `Agent ${this.agentId} 的 Codex 会话已停止，无法注入消息`),
      );
    }

    if (this.running || this.pending.length > 0) {
      this.pending.push({ text: message.text });
      return Promise.resolve();
    }

    return new Promise<void>((resolve, reject) => {
      this.pending.push({ text: message.text, accepted: resolve, rejected: reject });
      this.pump();
    });
  }

  /** 队列泵：同一会话任何时刻只允许一个 Codex 进程。 */
  private pump(): void {
    if (this.running || this.stopping || this.settled) return;
    const next = this.pending.shift();
    if (next === undefined) return;

    this.running = true;
    let child: ChildProcess;
    try {
      child = this.spawnTurn(next.text);
    } catch (error) {
      this.running = false;
      if (next.rejected !== undefined) {
        next.rejected(error);
      } else {
        // 排队中的那些消息早就兑现过了，没人再等这个错误——只能经事件日志说出来，
        // 否则就是一条被静默吃掉的派单
        this.emit({
          kind: 'error',
          message: `排队中的消息未能起进程：${error instanceof Error ? error.message : String(error)}`,
          detail: 'spawn_failed',
        });
      }
      queueMicrotask(() => this.pump());
      return;
    }
    this.child = child;
    // 消息已经投进去了；这一回合在后台跑，事件经 sink 流出
    next.accepted?.();
    void this.driveTurn(child).catch((error) => {
      this.emit({
        kind: 'error',
        message: `跟读 Codex 回合时出错：${error instanceof Error ? error.message : String(error)}`,
        detail: 'drive_turn_failed',
      });
    });
  }

  /**
   * 组装并起一个回合的进程。
   *
   * 自由文本（提示词）一律经 **stdin**，绝不进 argv：Windows 上 npm 装的 codex 是
   * `codex.cmd` 垫片，要经 cmd.exe，而 argv 里的 `&` `%` `|` 没有对所有输入都正确的
   * 转义（见 spawn.ts）。stdin 没有这一层解析。
   */
  private spawnTurn(text: string): ChildProcess {
    const firstTurnOfThisProcess = this.turnCount === 0;
    if (firstTurnOfThisProcess) this.notifyDegradations();

    const resuming = this.established && this.threadIdValue !== null;

    const args: string[] = ['exec'];
    if (resuming) {
      args.push('resume', this.threadIdValue!);
    }
    args.push('--json');
    // 实测：不给这个旗标时，非 git 目录里 codex 直接以
    // "Not inside a trusted directory and --skip-git-repo-check was not specified." 退出。
    // Agent 的 cwd 是内核给的任务目录/worktree，不保证是 git 仓库。
    args.push('--skip-git-repo-check');
    args.push(...this.config.permission.args);
    if (this.config.ignoreUserConfig) args.push('--ignore-user-config');
    if (this.spec.model) args.push('-m', this.spec.model);

    // cwd 之外的可写目录（任务目录、worktree）。见 AgentSpawnSpec.additionalDirectories。
    // 能力声明为 'flag' 就必须真的传，否则就是本项目明令禁止的"设了没生效且不报错"。
    for (const dir of this.spec.additionalDirectories ?? []) {
      args.push('--add-dir', dir);
    }

    // 内核工具面（SPEC §10）+ 团队模板声明的额外 MCP 工具（SPEC §9.3；05 号票）。
    // Codex 没有 --mcp-config，每一个都走一条配置覆写。
    for (const server of httpServersOf(this.spec.mcpConfig)) {
      args.push('-c', `mcp_servers.${server.name}.url="${server.url}"`);
    }

    if (resuming) {
      // `codex exec resume <id> [PROMPT]`：prompt 位是必需的，`-` 表示从 stdin 读
      args.push('-');
    }
    // 新会话则**省略** prompt 位——实测缺省即从 stdin 读。两条路径都只用实测过的写法。

    const child = spawnCli({
      command: this.config.command,
      args: [...this.config.commandArgs, ...args],
      // SPEC §2 约束 4：一律用建 Agent 时记下的 cwd，绝不用内核进程的当前目录。
      // Codex 的 `exec resume` 没有 `-C` 旗标，进程 cwd 是唯一通道，两条路径因此一致。
      cwd: this.spec.cwd,
      env: this.config.env,
      installHint: installHint(),
    });

    // **进程真的起来了才算一个回合。** 早一行加的话，首条消息若因 CLI 被卸载而
    // spawn 失败，turnCount 就已经是 1 了；下一条消息的 firstTurnOfThisProcess 变成
    // false，而此时又还没拿到 thread id（resuming 也是 false）——于是开出一个
    // **没有平台协议层**的新会话，Worker 从此不知道要 ack、要写 result.md、要 submit。
    this.turnCount += 1;

    this.config.onLog?.(
      `拉起 Codex：cwd=${this.spec.cwd} 第 ${this.turnCount} 回合` +
        (resuming ? `（resume ${this.threadIdValue}）` : '（新会话）'),
    );

    // 平台协议层（SPEC §9.2）：Codex 没有 --append-system-prompt，只能拼进首个回合的
    // prompt。判据是"这段会话是不是新开的"而**不是**"这个进程是不是第一次起"——
    // 休眠再唤醒时会新建一个 CodexSession，回合计数从零开始，但 CLI 侧的会话是续上的，
    // 协议层已经在上下文里。按进程计数判会在每次唤醒时重发一遍几千 token 的协议层。
    const prompt =
      firstTurnOfThisProcess && !resuming && this.spec.appendSystemPrompt
        ? `${this.spec.appendSystemPrompt}\n\n---\n\n${text}`
        : text;
    child.stdin?.end(prompt);
    return child;
  }

  /** 能力缺口与降级只报一次，报在第一个回合，免得每回合刷屏。 */
  private notifyDegradations(): void {
    if (this.notifiedDegradation) return;
    this.notifiedDegradation = true;

    const { degradation, unsupported } = this.config.permission;
    if (degradation !== null) {
      this.emit({ kind: 'error', message: degradation, detail: 'sandbox_unavailable_on_platform' });
    }
    if (unsupported.length > 0) {
      this.emit({
        kind: 'error',
        message:
          `Codex 不支持以下审批策略字段，本次已忽略：${unsupported.join('、')}。` +
          `（Codex 没有 --allowedTools/--disallowedTools 的等价物；execpolicy 的 .rules 是` +
          `命令级白名单，语义对不上，不拿它硬凑。）` +
          `注意逐操作审批 approvalTool **不在这条"忽略"名单里**——那一项会直接拒绝拉起，` +
          `见 buildPermissionArgs 里的第二个执法点。`,
        detail: 'permission_policy_unsupported',
      });
    }
    if (this.spec.mcpConfig !== undefined && mcpUrlOf(this.spec.mcpConfig) === null) {
      this.emit({
        kind: 'error',
        message:
          `内核给了 MCP 配置，但里面没有可用的 HTTP 端点，Codex 侧无法注入工具面。` +
          `该 Agent 将无法提交任务或发消息。`,
        detail: 'mcp_not_injected',
      });
    }
  }

  /** 跟完一个回合：读流、等退出、判定这是"正常收尾"还是"会话挂了"。 */
  private async driveTurn(child: ChildProcess): Promise<void> {
    const startedAt = Date.now();
    /**
     * 见过回合终结行（`turn.completed` / `turn.failed`）没有——它才是"回合跑完了"的
     * 权威判据。由归一化器**显式回调**告知，不从事件 kind 反推：`rate_limit` 既可能
     * 由终结行产出，也可能来自回合中途的一条错误行，反推会把中途的额度告警当成收尾，
     * 之后进程真崩了却被判成"正常结束"，`exited` 永不兑现。
     */
    let sawTerminal = false;
    const normalize = createCodexNormalizer({
      turnDurationMs: () => Date.now() - startedAt,
      onTurnTerminal: () => {
        sawTerminal = true;
      },
    });
    const split = createLineSplitter();

    const handleLine = (line: string): void => {
      for (const event of normalize(line)) {
        if (event.kind === 'session') this.threadIdValue = event.sessionId;
        this.emit(event);
      }
    };

    child.stdout?.setEncoding('utf8');
    child.stdout?.on('data', (chunk: string) => {
      for (const line of split(chunk)) handleLine(line);
    });
    child.stderr?.setEncoding('utf8');
    child.stderr?.on('data', (chunk: string) => {
      this.stderrTail = (this.stderrTail + chunk).slice(-STDERR_TAIL_LIMIT);
    });

    const exit = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
      child.on('close', (code, signal) => resolve({ code, signal }));
      child.on('error', (error) => {
        this.emit({ kind: 'error', message: `Codex 子进程错误：${error.message}`, detail: 'spawn_error' });
        resolve({ code: null, signal: null });
      });
    });
    for (const line of split.flush()) handleLine(line);

    this.child = null;
    this.running = false;
    // stop() 也要报真实的退出码：往事件日志里写死 code=0 等于说"它干净地退了"，
    // 而实际可能是被强杀的。日志说谎比日志缺失更贵。
    this.lastExit = exit;

    if (this.stopping || this.settled) return;

    if (sawTerminal) {
      // **正常的回合结束。绝不能兑现 exited** —— 监督者把 exited 兑现（intentional=false）
      // 一律理解成"崩了，该 resume 重试"，于是每个正常回合都会触发一次重试，
      // 几轮就把重试上限烧穿、把 Agent 标成异常（见 adapters/types.ts 的约定）。
      //
      // 注意判据是"见过终结事件"而**不是**退出码：`turn.failed` 那条路退出码是 1，
      // 但那是**这一轮**失败（模型拒绝、参数不对），会话还在、还能 resume，
      // 拿它去触发崩溃重试只会再失败一次。成败认权威字段，不认退出码。
      this.established = this.threadIdValue !== null;
      this.pump();
      return;
    }

    // 没等到终结事件 = 回合中途进程没了（被杀、崩溃、认证在建流之前就失败）。
    // 这才是监督者该按崩溃处理、走 resume 重试的情形。
    this.resolveExitOnce({
      code: exit.code,
      signal: exit.signal,
      intentional: false,
      stderrTail: this.stderrTail.trim(),
    });
  }

  private resolveExitOnce(exit: SessionExit): void {
    if (this.settled) return;
    this.settled = true;
    // 队列里没跑的消息不能默默消失。队首那条还有人等着 promise，直接拒绝；
    // 其余的早就"入队即受理"了，只能经事件日志说出来——否则就是一批被静默吃掉的派单。
    const dropped = this.pending.splice(0, this.pending.length);
    let silentlyDropped = 0;
    for (const item of dropped) {
      if (item.rejected !== undefined) {
        item.rejected(
          new CoagentError('precondition_failed', `Agent ${this.agentId} 的 Codex 会话已结束，排队中的消息未能投递`),
        );
      } else {
        silentlyDropped += 1;
      }
    }
    if (silentlyDropped > 0) {
      this.emit({
        kind: 'error',
        message: `Codex 会话结束时还有 ${silentlyDropped} 条已受理的消息没来得及投递，它们不会被自动重投。`,
        detail: 'queued_messages_dropped',
      });
    }
    this.resolveExit(exit);
  }

  /**
   * 优雅终止（SPEC §6 休眠路径）。
   *
   * 一次性形态里没有"关掉 stdin 让它自然收尾"这一步——stdin 在起进程时就已经关了。
   * 所以策略是：给正在跑的回合一小段时间自己跑完，超时就**精确按 pid 杀掉整棵进程树**
   * （见 spawn.ts 的 terminateProcessTreeAndWait：只杀这一个 pid 及其子孙，且确认退出）。
   */
  async stop(options: { timeoutMs?: number; force?: boolean } = {}): Promise<SessionExit> {
    if (this.settled) return this.exited;
    this.stopping = true;

    const finish = (): Promise<SessionExit> => {
      this.child = null;
      this.resolveExitOnce({
        // 报**真实**的退出码（没起过进程时是 null）。写死 0 等于在事件日志里说
        // "它干净地退了"，而它可能是被强杀的——日志说谎比日志缺失更贵。
        code: this.lastExit?.code ?? null,
        signal: this.lastExit?.signal ?? null,
        intentional: true,
        stderrTail: this.stderrTail.trim(),
      });
      return this.exited;
    };

    const child = this.child;
    if (child === null) return finish();

    const closed = new Promise<void>((resolve) => child.on('close', () => resolve()));
    const graceMs = options.timeoutMs ?? DEFAULT_STOP_GRACE_MS;

    if (options.force === true) {
      await terminateProcessTreeAndWait(child, closed, {
        exitTimeoutMs: options.timeoutMs ?? this.config.killGraceMs,
        ...(this.config.processTreeKiller === undefined
          ? {}
          : { kill: this.config.processTreeKiller }),
        failureMessage: `Agent ${this.agentId} 的进程树在强制终止后仍未退出。`,
        details: { agentId: this.agentId },
      });
      return finish();
    }

    if ((await raceWithTimeout(closed, graceMs)) === 'timeout') {
      await terminateProcessTreeAndWait(child, closed, {
        exitTimeoutMs: this.config.killGraceMs,
        ...(this.config.processTreeKiller === undefined
          ? {}
          : { kill: this.config.processTreeKiller }),
        failureMessage: `Agent ${this.agentId} 的进程树在最终升级后仍未退出。`,
        details: { agentId: this.agentId },
      });
    }
    return finish();
  }
}

/**
 * 等一个 promise，超时就返回 'timeout'——**并且把定时器清掉**。
 *
 * 裸写 `Promise.race([p, new Promise(r => setTimeout(r, ms))])` 的问题是：p 先赢时
 * 那个定时器还挂在事件循环上。每个 Agent 停一次就吊住若干秒，`coagent daemon stop`
 * 要为此白等。
 */
async function raceWithTimeout(promise: Promise<unknown>, timeoutMs: number): Promise<'done' | 'timeout'> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise.then(() => 'done' as const),
      new Promise<'timeout'>((resolve) => {
        timer = setTimeout(() => resolve('timeout'), timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/** 从内核给的 MCP 配置里取出 HTTP 端点（Codex 只吃 url，不吃 Claude 那份 JSON 文件）。 */
function mcpUrlOf(mcpConfig: Record<string, unknown> | undefined): string | null {
  if (mcpConfig === undefined) return null;
  const servers = (mcpConfig as { mcpServers?: Record<string, unknown> }).mcpServers;
  if (servers === undefined) return null;
  const entry = servers[MCP_SERVER_NAME] as { url?: unknown } | undefined;
  return typeof entry?.url === 'string' ? entry.url : null;
}

/**
 * 配置里**全部** HTTP server（内核工具面 + 团队模板声明的额外工具，05 号票）。
 *
 * 只认它一家去读 `MCP_SERVER_NAME` 是不够的：模板作者在 team.yaml 里给某个成员
 * 声明了额外 MCP 工具之后，Claude 那边走 `--mcp-config` 文件会自动带上，
 * 而 Codex 这边如果只传内核那一条，那些工具就**静默消失**——同一份模板在两家 CLI
 * 上行为不同，且不报错。这正是本项目明令禁止的形态。
 */
function httpServersOf(
  mcpConfig: Record<string, unknown> | undefined,
): Array<{ name: string; url: string }> {
  if (mcpConfig === undefined) return [];
  const servers = (mcpConfig as { mcpServers?: Record<string, unknown> }).mcpServers;
  if (servers === undefined) return [];
  return Object.entries(servers)
    .map(([name, value]) => ({ name, url: (value as { url?: unknown })?.url }))
    .filter((entry): entry is { name: string; url: string } => typeof entry.url === 'string');
}

export function createCodexAdapter(options: CodexAdapterOptions = {}): CliAdapter {
  const command = options.command ?? 'codex';
  const commandArgs = options.commandArgs ?? [];
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  // 默认 bypass：07 号票的 worktree 弱隔离（SPEC §2 约束 1 给"无沙箱"配的补偿手段）
  // 已落地，按票面回写标记撤销 21 号票顺带修·甲的默认闸门。
  // refuse-create 档保留：它是"我不接受无沙箱的 Codex"的唯一表达方式，
  // 判据见 windowsSandboxRefusal。
  const windowsSandbox = options.windowsSandbox ?? 'bypass';
  const ignoreUserConfig = options.ignoreUserConfig ?? false;

  return {
    vendor: 'codex',
    capabilities: codexCapabilities(platform),

    /**
     * 探测可用性。**只跑 `--version` 与 `login status`，绝不发起模型调用**——
     * 订阅额度按账号共享且耗尽是一等故障态（SPEC §2 约束 2），探测烧额度不可接受。
     *
     * 这里同时是**创建闸门**：监督者 `create()` 在建记录之前调它，就是为了让
     * "这家用不了"的判断都落在建记录之前（先建后失败会留下一条永远起不来的 Agent，
     * 还占着名字让用户改完配置重试时撞重名）。所以 Windows 上的沙箱拒绝
     * （见 {@link windowsSandboxRefusal}）也归这里。
     */
    async probe(): Promise<AdapterProbe> {
      // 策略拒绝排在最前面：它不依赖本机装没装 codex，也不该为此起任何进程。
      const refusal = windowsSandboxRefusal({ platform, windowsSandbox });
      if (refusal !== null) return { available: false, version: null, reason: refusal };

      if (resolveExecutable(command, env) === null) {
        return {
          available: false,
          version: null,
          reason: `找不到可执行文件 "${command}"（Codex CLI 未安装或不在 PATH 上）。${installHint()}`,
        };
      }

      // execCli 而不是 execFile：Windows 上 codex 是 .cmd 垫片，execFile 会直接 ENOENT
      // （看着像"没装"，其实是探测方式不对）。见 spawn.ts 的说明。
      let versionOutput: string;
      try {
        const result = await execCli({
          command,
          args: [...commandArgs, '--version'],
          env: env as NodeJS.ProcessEnv,
        });
        if (result.code !== 0) {
          return {
            available: false,
            version: null,
            reason: `执行 "${command} --version" 退出码 ${result.code}：${result.stderr.trim() || result.stdout.trim()}`,
          };
        }
        versionOutput = result.stdout;
      } catch (error) {
        return {
          available: false,
          version: null,
          reason: `执行 "${command} --version" 失败：${error instanceof Error ? error.message : String(error)}`,
        };
      }
      const version = parseCodexVersion(versionOutput);

      // 登录态也是"能不能用"的一部分（AdapterProbe 的 reason 明确列了"未登录"）。
      // `codex login status` 是本地查询，不发模型请求。判不出来就不拦——
      // 宁可放行后在第一条消息上失败，也不要因为文案变了就把一台好机器判成不可用。
      const loggedOut = await execCli({
        command,
        args: [...commandArgs, 'login', 'status'],
        env: env as NodeJS.ProcessEnv,
      })
        .then(
          (result) =>
            result.code !== 0 &&
            /not logged in|no credentials|please run .*login/i.test(`${result.stdout}\n${result.stderr}`),
        )
        .catch(() => false);

      if (loggedOut) {
        return {
          available: false,
          version,
          reason: `Codex CLI 已安装（${version ?? '版本未知'}）但未登录。请先执行 \`codex login\`。`,
        };
      }
      return { available: true, version, reason: null };
    },

    /**
     * 起一段会话。
     *
     * 一次性形态下这里**不起进程**——进程在第一条消息到达时才起。所以
     * `pid` 与 `sessionId` 此刻都是 null，这是合法状态（见 adapters/types.ts）。
     */
    async start(spec: AgentSpawnSpec, sink: NormalizedEventSink): Promise<AgentSession> {
      if (!fs.existsSync(spec.cwd)) {
        throw new CoagentError(
          'precondition_failed',
          `Agent 的工作目录不存在：${spec.cwd}。Codex 的 \`exec resume\` 默认按 cwd 过滤会话，续接必须回原目录。`,
          { details: { cwd: spec.cwd } },
        );
      }

      const permission = buildPermissionArgs(spec.permission, { platform, windowsSandbox });
      // 降级要在**建 Agent 那一刻**就出现在守护进程日志里。归一化的 error 事件要等
      // 第一条消息才发（见 notifyDegradations），而做"要不要建这个 Codex Worker"
      // 这个决定的人，正是在这一刻。
      if (permission.degradation !== null) options.onLog?.(permission.degradation);

      return new CodexSession(spec, sink, {
        command,
        commandArgs,
        env: env as NodeJS.ProcessEnv,
        permission,
        ignoreUserConfig,
        ...(options.processTreeKiller === undefined
          ? {}
          : { processTreeKiller: options.processTreeKiller }),
        killGraceMs: options.killGraceMs ?? KILL_GRACE_MS,
        ...(options.onLog !== undefined ? { onLog: options.onLog } : {}),
      });
    },
  };
}
