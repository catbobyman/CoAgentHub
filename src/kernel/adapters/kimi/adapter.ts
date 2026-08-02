import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { type ChildProcess } from 'node:child_process';
import { CoagentError } from '../../../shared/errors.js';
import { configFilePath } from '../../../shared/paths.js';
import { approvalRefusalError, decideApprovalTool } from '../approval.js';
import { createLineSplitter } from '../jsonl.js';
import {
  execCli,
  needsCmdShell,
  resolveExecutable,
  spawnCli,
  terminateProcessTreeAndWait,
  type ProcessTreeKiller,
} from '../spawn.js';
import { createKimiNormalizer, enrichFromArchive } from './normalize.js';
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
 * Kimi Code CLI 适配器（SPEC §2 约束 1/3/5/6、§6；14 号票）。
 *
 * ## 形态：**按需 spawn + resume**（oneshot），与 Codex 同款
 *
 * 命令模板（13 号报告 §10.1 已验证，0.31.1 复核无漂移）：
 *
 * ```text
 * cd <agent-home> && kimi [-r <sessionId>] -p <prompt> --output-format stream-json
 * ```
 *
 * `kimi -p` 没有双向流式输入（stdin 通道不存在，`-p -` 是字面量 prompt），
 * 一个进程只跑一个回合、干完就退。SPEC §6 的退化路径在这里是第二个真实使用者。
 *
 * ## 实测（0.29.2 十三号报告 + 0.31.1 P2 复核）出来的六条硬事实
 *
 * 1. **会话 id 内核指定不了**。`session.resume_hint` 行（正常结束的**最后一行**）
 *    才报出来，是 stdout 上唯一的 id 来源。因此 `session.mode === 'new'` 时带的
 *    sessionId **必须忽略**。进程崩在 resume_hint 之前时用
 *    `~/.kimi-code/session_index.jsonl` 字节偏移法按 workDir 找回（§6.3，P2 实测可用），
 *    见 {@link readSessionIndexDelta}。
 * 2. **完成判据**：退出码 0 + 见过 `session.resume_hint` = 成功；143 = SIGTERM
 *    中断可续；其余非 0 = 失败。**绝不用 stderr 非空判失败**——Bash 工具子进程的
 *    stdout/stderr 会被原样透传到 kimi 自己的 stderr（§3.3），那还是一条注入面。
 * 3. **无头 = 强制 auto 权限模式**：`-p` 与 `--auto`/`--yolo` **互斥**（直接报错
 *    退出），print 模式内部把权限钉死为 auto。所以这家没有"中间档"可言：
 *    `perOperationApproval: false` 是实测事实，静态档位也无处下传——见
 *    {@link buildPermissionArgs} 的降级说明。
 * 4. **同一会话没有并发锁**：两个进程同时续同一段会话会交错写坏 wire.jsonl
 *    且不报错（§4.9 实测，数据损坏级）。串行 pump 在这里是硬需求，不是保险。
 * 5. **prompt 只能走 argv**，Windows 上安全上限约 3 万字符（CreateProcess 限制，
 *    §2.4 实测 4 万被拒）→ 硬上限 24000，超长落盘给路径让 Agent 自己读。
 * 6. **SIGTERM 必须发给 kimi 进程本身**（P2 实操坑）：杀包装 shell 会让它成孤儿
 *    跑完整回合。stop() 走 {@link terminateProcessTreeAndWait} 整树终止，覆盖这一点。
 *
 * ## 家目录：v1 共享用户全局 `~/.kimi-code`
 *
 * P1 前置实测无法实证 env 认证路径（本机三个 API key 变量均未设置），因此 v1
 * **不设 `KIMI_CODE_HOME`**：认证沿用用户 OAuth 登录态，会话存档与
 * `session_index.jsonl` 都在全局家目录。多 Worker 共享一个家目录是安全的——
 * 存档按 `(cwd, sessionId)` 分目录，而串行 pump 保证同一会话不并发。
 */
export type KimiNoSandboxPolicy = 'refuse-create' | 'accept-risk';

export interface KimiAdapterOptions {
  /** 可执行文件名或路径，默认 `kimi`。 */
  command?: string;
  /** 前置参数。测试用它把命令换成 `node <假 CLI>`；生产环境为空。 */
  commandArgs?: string[];
  env?: NodeJS.ProcessEnv;
  /**
   * 平台。**仅测试注入用**，生产一律取 `process.platform`。
   * 有它才能在非 Windows 机器上跑到 cmd 垫片相关的分支。
   */
  platform?: NodeJS.Platform;
  /**
   * Kimi 完全没有 OS 沙箱时怎么办。
   *
   * - `refuse-create`（默认）：**拒绝创建 Kimi Agent**，见 {@link kimiNoSandboxRefusal}。
   * - `accept-risk`：承认风险、显式放行。隔离退回平台自管（SPEC §2 约束 1：
   *   v1 用 git worktree 弱隔离，07 号票落地前这一档是用户自己的选择）。
   */
  noSandbox?: KimiNoSandboxPolicy;
  /**
   * Kimi 家目录（`session_index.jsonl` 的所在地）。生产默认 `~/.kimi-code`；
   * **仅测试注入用**——v1 不给子进程设 `KIMI_CODE_HOME`（见文件头），
   * 这一项只改变适配器**读**索引的位置。
   */
  kimiHome?: string;
  onLog?: (message: string) => void;
  /** 进程树边界的测试注入点；生产调用不传。 */
  processTreeKiller?: ProcessTreeKiller;
  /** 最终强杀后等待 close 的宽限；仅测试缩短，生产默认 2 秒。 */
  killGraceMs?: number;
}

/** 安装提示。函数而不是常量：这句话里要出现配置文件的真实路径（25 号票的教训）。 */
const installHint = (): string =>
  '请先安装并登录 Kimi Code CLI（见 https://moonshotai.github.io/kimi-code/ ，然后 kimi login），' +
  `或在 ${configFilePath()} 的 agents.vendors.kimi.command 指定它的完整路径。`;

/**
 * Kimi 为什么没有任何 OS 沙箱。拒绝文案与降级说明共用这一段——
 * 抄两份的话迟早只有一处会跟着实测结论更新。
 */
const KIMI_SANDBOX_UNAVAILABLE =
  'Kimi Code CLI 没有任何 OS 级沙箱（capabilities.sandbox = "none"），' +
  '且无头模式（-p）强制 auto 权限：它跑起来的每一个 Worker 都是一个' +
  '对整机无限制、且无人值守的 shell';

/**
 * 该不该拒绝创建这个 Kimi Agent；可以创建则返回 null。
 *
 * ## 为什么默认是拒绝
 *
 * 与 Codex 的 windowsSandboxRefusal 同一条立论，且更严厉：Codex 只是 Windows 上
 * 拿不到沙箱，Kimi 是**任何平台上都没有**这个机制。放行即裸奔：建一个 Kimi Worker
 * 等于交给它一个无限制的 shell，而唯一的告知会是一条无人值守时没人会看的事件——
 * 本项目明令禁止的"设了没生效且不报错"。
 *
 * ## 07 落地之后为什么这道闸门没跟着撤（2026-08-01 裁决）
 *
 * SPEC §2 约束 1 给"无沙箱"配的补偿手段是 git worktree 弱隔离，07 号票已经落地了。
 * Codex 那道闸门据此撤了（`windowsSandbox` 默认改回 `bypass`），**这一道没有**：
 * 两者的敞口面不是一回事。Codex 只在 Windows 上无沙箱，其余平台照旧有；Kimi 在
 * 所有平台都没有，而 worktree 弱隔离只护住"改错仓库"这一类，护不住这台机器上
 * 除仓库以外的一切。补偿到位不等于风险归零，所以默认仍是拒绝——但错误文案改成
 * 如实说明"补偿手段已经有了，剩下的敞口是什么"，把判断权交给用户，而不是替他打开。
 *
 * ## 与权限档位无关，是故意的
 *
 * 判据只看本项配置，**不看 `permission.mode`**：无头模式下四档全都无处下传
 * （`-p` 强制 auto），"Kimi 只有无沙箱全自动一种形态"是 CLI 级事实，
 * 闸门就按 CLI 级事实设，少一个会漂移的条件。
 *
 * ## 两个执法点必须共用这一个函数
 *
 * {@link CliAdapter.probe}（建记录之前）与 {@link buildPermissionArgs}（唤醒时的兜底）
 * 都只调它，谁都不许就地另写一份条件——写两份的下场是同一套配置在两个执法点
 * 给出不同答案，而这种分叉不报错，只会让某一条路径悄悄放行。
 *
 * ## 默认值不再有"自动撤除条件"
 *
 * 早先这里写着"07 落地就把默认改成 accept-risk"。07 已于 2026-08-01 落地，裁决是
 * **不撤**（理由见上一段：Kimi 的敞口面是全平台，worktree 护不住仓库以外的东西）。
 * 要改这个默认值需要一次新的裁决，不要再当作已排期的待办顺手改掉。
 */
export function kimiNoSandboxRefusal(options: { noSandbox: KimiNoSandboxPolicy }): string | null {
  if (options.noSandbox !== 'refuse-create') return null;
  return (
    `拒绝创建 Kimi Agent。${KIMI_SANDBOX_UNAVAILABLE}。\n` +
    `SPEC §2 约束 1 给无沙箱配的补偿手段是 git worktree 弱隔离，它已经落地（07 号票）：` +
    `编码任务各自跑在独立 worktree 里，改错仓库这一类已经被挡住。但 worktree 护不住` +
    `这台机器上仓库以外的一切，而 Kimi 是全平台无沙箱——放行等于把机器其余部分` +
    `交给一个无人值守的进程，所以平台不替你做这个决定。\n` +
    `两条出路，选一条：\n` +
    `  1. 承认风险、显式放行：把 ${configFilePath()} 里的 ` +
    `agents.vendors.kimi.noSandbox 设为 "accept-risk"（或设环境变量 ` +
    `COAGENTHUB_KIMI_NO_SANDBOX=accept-risk）。此后 Kimi Agent 以无沙箱全自动形态运行，` +
    `隔离退回平台自管。\n` +
    `  2. 换用 Claude Code：建 Agent 时加 \`--vendor claude-code\`。它有 OS 沙箱与` +
    `逐操作审批，能按 agents.permissionMode 真正收紧权限。`
  );
}

/** 停机时给正在跑的回合多少时间自己收尾，超了就精确杀进程树。 */
const DEFAULT_STOP_GRACE_MS = 3000;
/** 强杀之后再等多久确认它真的没了。 */
const KILL_GRACE_MS = 2000;
const STDERR_TAIL_LIMIT = 8192;
/**
 * prompt 走 argv 的硬上限（13 号报告 §2.4 实测：Windows 上 3 万可用、4 万被 OS 拒）。
 * 留 8k 余量给协议层拼接与其余旗标。超长落盘到会话目录给路径，见 spawnTurn。
 */
const PROMPT_ARGV_LIMIT = 24000;
/** cmd.exe 在引号外会解释的字符（与 spawn.ts 的 CMD_UNSAFE 同一张表，见 promptViaArgv）。 */
const CMD_UNSAFE = /[&|<>^()%!\r\n]/;

/**
 * Kimi 的能力矩阵（设计文档 §四，照实声明）。
 *
 * 与 Claude Code 相比缺口很大，**必须如实声明**——上层照着 capabilities 分支，
 * 假装有再去 catch 异常会让"设了没生效且不报错"这种失败形态混进来。
 */
export function kimiCapabilities(): AdapterCapabilities {
  return {
    // Kimi 没有 stdin 输入通道（-p - 是字面量 prompt），一个进程一个回合
    processModel: 'oneshot',
    resume: 'session-id',
    // 跨目录 resume 被 CLI 直接拒绝（§6.2 实测），续接必须回原 cwd，与 Claude 同款纪律
    sessionScopedToCwd: true,
    // SPEC §2 约束 5：逐操作审批回调只有 Claude Code 有；Kimi 无头还强制 auto
    perOperationApproval: false,
    // 一次性形态下没有"回合中途"这回事：进程要么在跑要么不在
    interrupt: false,
    // 任何平台上都没有 OS 沙箱（13 号报告全篇实测无一处沙箱机制）
    sandbox: 'none',
    // `meta:turn.step.retrying`（status_code 含 429 重试集）+ 403/usage-limit 文案双判据
    rateLimitSignal: 'events',
    // 实测 <cwd>/.kimi-code/mcp.json 会加载（s13）；Kimi 没有 --mcp-config
    mcpInjection: 'config-file',
    // stdout 上子代理完全不可见（只有一次 Agent 工具调用，§3.2(d)）
    subagentAttribution: false,
    // `--add-dir` 在 help 旗标面上且已实测可用（设计文档 §四）。
    // 任务目录不在 cwd 这棵树下，没有它 Worker 读不到 spec.md 也写不了 result.md
    additionalDirectories: 'flag',
  };
}

/** 从 `kimi --version` 的输出（`0.31.1`）里抠版本号。 */
export function parseKimiVersion(output: string): string | null {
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
 * 静态审批策略 → Kimi 的旗标（SPEC §2 约束 5：Kimi 只有"无头强制 auto"一种形态）。
 *
 * ## 为什么 args 永远是空
 *
 * `-p` 与 `--auto`/`--yolo` **互斥**（实测报错文本逐字符一致），print 模式内部把
 * 权限模式钉死为 auto——无头 Kimi 没有任何可以下传权限档位的旗标。`--plan` 在
 * help 里存在，但它与 `-p` 的组合**未实测**，传一个没验证过的组合进生产是另一种
 * "设了没生效"；所以四档一律不传旗标，转而用 degradation 把差距说出来。
 *
 * ## 降级必须可见
 *
 * 请求 `default` / `accept-edits` / `plan` 而实际跑的是"全自动无审批"，这正是
 * 本项目头号红线（设了没生效且不报错）的高发形状。所以只要不是 `bypass`
 * （语义上恰好等于无头 auto），都返回一段 degradation，作为 error 事件进日志。
 *
 * 默认档（`refuse-create`）下这里**抛错**而不是返回参数。这是第二道闸门：
 * 建 Agent 那一步由 {@link CliAdapter.probe} 拦（拦得早，不留记录），但
 * `autoStart: false` 建的 Agent 不走 probe，被消息唤醒时直奔 start。少了这一道，
 * 它会静默落到下面的 return 上，而没有任何地方说过一句话。判据与 probe 共用
 * {@link kimiNoSandboxRefusal}，排在所有 return 之前。
 */
export function buildPermissionArgs(
  permission: PermissionPolicy,
  options: { noSandbox: KimiNoSandboxPolicy },
): PermissionArgs {
  // 排在最前面，先于 unsupported 的收集与任何 return：这套配置压根不该拉起 Kimi，
  // 剩下的都无从谈起。判据与 probe() 共用一个函数，不许在这里另写一份条件。
  const refusal = kimiNoSandboxRefusal(options);
  if (refusal !== null) {
    throw new CoagentError('precondition_failed', refusal, {
      details: {
        vendor: 'kimi',
        noSandbox: options.noSandbox,
        permissionMode: permission.mode,
      },
    });
  }

  // 逐操作审批的**第二个执法点**（15 号票；SPEC §2 约束 5）。
  //
  // 主执法点在 `AgentSupervisor.startProcess`：它按平台策略与本家能力决定传不传
  // approvalTool，`required` 档下压根不会走到这里。这一道兜的是**绕过监督者**
  // 直接拿着 approvalTool 调适配器的路径（与 kimiNoSandboxRefusal 那两道同款结构）。
  // 判据与主执法点共用 decideApprovalTool，文案共用 approvalRefusalError，
  // 两处说的是同一句话。
  if (permission.approvalTool) {
    const decision = decideApprovalTool({
      vendor: 'kimi',
      capabilities: kimiCapabilities(),
      // 能走到这里就说明调用方**要**逐操作审批，等价于 required 档
      policy: 'required',
      permissionMode: permission.mode,
      toolRef: permission.approvalTool,
      mcpInjected: true,
    });
    if (decision.refusal !== null) throw approvalRefusalError('kimi', decision.refusal);
  }

  const unsupported: string[] = [];
  // Kimi 没有 allowedTools/disallowedTools 的等价物（无头模式连权限档位都不能传）
  if (permission.allowedTools?.length) unsupported.push(`allowedTools=${permission.allowedTools.join(',')}`);
  if (permission.disallowedTools?.length)
    unsupported.push(`disallowedTools=${permission.disallowedTools.join(',')}`);

  // bypass 在语义上恰好等于无头强制 auto：请求什么就给了什么，不算降级。
  if (permission.mode === 'bypass') {
    return { args: [], degradation: null, unsupported };
  }

  return {
    args: [],
    degradation:
      `${KIMI_SANDBOX_UNAVAILABLE}，请求的 permission.mode=${permission.mode} 无法下传` +
      `（-p 与 --auto/--yolo 互斥，print 模式内部把权限钉死为 auto），` +
      `本次按"全自动无审批"运行。隔离退回平台自管（SPEC §2 约束 1：v1 用 git worktree 弱隔离）；` +
      `要"没有沙箱就不许建"，把 agents.vendors.kimi.noSandbox 设回 "refuse-create"（那是默认值）。`,
    unsupported,
  };
}

/**
 * 一条排队中的注入消息。
 *
 * `accepted` / `rejected` 只有**队首那一条**才有：它是当场就要起进程的那一条，
 * 起不来（CLI 被卸载了、目录没了）时调用方应该当场知道。排在后面的那些
 * **入队即受理**，绝不能让调用方等一个可能几分钟的回合——见 {@link KimiSession.send}。
 */
interface QueuedMessage {
  text: string;
  accepted?: () => void;
  rejected?: (error: unknown) => void;
}

/** `session_index.jsonl` 里的一行（会话创建时即追加，§6.3）。 */
interface SessionIndexEntry {
  sessionId: string;
  sessionDir: string;
  workDir: string;
}

/**
 * `session_index.jsonl` 的字节偏移：spawn 前记一次，进程结束后读增量。
 * 文件不存在时偏移为 0——第一行就是增量。
 */
function sessionIndexOffset(indexPath: string): number {
  try {
    return fs.statSync(indexPath).size;
  } catch {
    return 0;
  }
}

/**
 * 崩溃后找回 session_id 的偏移法（§6.3，P2 实测可用）。
 *
 * 进程被 SIGTERM 时 stdout **没有** resume_hint，首轮会话的 id 会在 stdout 上彻底
 * 丢失。补救来源是 `~/.kimi-code/session_index.jsonl`：会话创建时即追加一行
 * `{sessionId, sessionDir, workDir}`。spawn 前记下字节偏移，进程结束后读增量、
 * 按 workDir 匹配——多 Worker 共享全局家目录时，别的 Worker 的增量也在里面，
 * 所以 workDir 匹配是必须的，不是保险。多条匹配取最后一条（同目录可能连续开新会话）。
 */
function readSessionIndexDelta(indexPath: string, offset: number, workDir: string): SessionIndexEntry | null {
  let fd: number;
  try {
    fd = fs.openSync(indexPath, 'r');
  } catch {
    return null;
  }
  let delta: string;
  try {
    const size = fs.fstatSync(fd).size;
    if (size <= offset) return null;
    const buffer = Buffer.alloc(size - offset);
    fs.readSync(fd, buffer, 0, buffer.length, offset);
    delta = buffer.toString('utf8');
  } catch {
    return null;
  } finally {
    fs.closeSync(fd);
  }

  const wanted = normalizeDir(workDir);
  let found: SessionIndexEntry | null = null;
  for (const line of delta.split('\n')) {
    if (line.trim().length === 0) continue;
    try {
      const parsed = JSON.parse(line) as Record<string, unknown>;
      if (
        typeof parsed.sessionId === 'string' &&
        typeof parsed.sessionDir === 'string' &&
        typeof parsed.workDir === 'string' &&
        normalizeDir(parsed.workDir) === wanted
      ) {
        found = { sessionId: parsed.sessionId, sessionDir: parsed.sessionDir, workDir: parsed.workDir };
      }
    } catch {
      // 增量里混着半行（另一个进程正在写）时跳过，不崩——这只是补救通道
    }
  }
  return found;
}

/** 目录比较规整化：解析成绝对路径；Windows 文件系统不区分大小写。 */
function normalizeDir(dir: string): string {
  const resolved = path.resolve(dir);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

class KimiSession implements AgentSession {
  readonly agentId: string;
  readonly vendor = 'kimi' as const;

  private child: ChildProcess | null = null;
  private sessionIdValue: string | null;
  /** 已经跑成过至少一个回合？决定下次带不带 `-r`。 */
  private established: boolean;
  /** 本会话目录（从 session_index 增量得知），存档增强的入口。 */
  private sessionDir: string | null = null;
  /** 本回合 spawn 前记下的 session_index 字节偏移（崩溃找回 id 用）。 */
  private indexOffsetBefore = 0;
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
      /** prompt 走 argv 是否安全（kimi.cmd 垫片要经 cmd.exe，元字符无法安全转义）。 */
      promptViaArgv: boolean;
      sessionIndexPath: string;
      processTreeKiller?: ProcessTreeKiller;
      killGraceMs: number;
      onLog?: ((message: string) => void) | undefined;
    },
  ) {
    this.agentId = spec.agentId;
    // 续接时 id 是内核从 DB 读回来的 session id；开新会话时**忽略**传进来的 id ——
    // Kimi 指定不了会话 id，编一个记下来只会在 resume 时指向一个不存在的会话。
    this.sessionIdValue = spec.session.mode === 'resume' ? spec.session.sessionId : null;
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
    return this.sessionIdValue;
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
   * 一个真实 Kimi 回合动辄几分钟；在这里多等一秒，上游就多挂一秒。
   *
   * 所以分两种情形：
   * - **空闲**：当场起进程，起不来（CLI 被卸载、目录没了）就拒绝，让调用方立刻知道。
   * - **正忙**：入队即兑现。上一回合结束后由 {@link pump} 接着起下一个进程。
   *   这正是 SPEC §6 说的"新消息默认排队，回合结束后注入"；而且 Kimi 同一会话
   *   并发跑两个进程会交错写坏 wire.jsonl 且不报错（§4.9 实测，数据损坏级），
   *   串行在这里是硬需求。
   */
  send(message: AgentInboundMessage): Promise<void> {
    if (message.interrupt) {
      // capabilities.interrupt 为 false 时必须抛，不许静默降级成排队——
      // 用户以为打断了、实际没有，是本项目明令禁止的失败形态
      return Promise.reject(
        new CoagentError(
          'precondition_failed',
          `Kimi 是一次性进程形态，没有"回合中途打断"这回事（capabilities.interrupt=false）。`,
          { details: { agentId: this.agentId, vendor: 'kimi' } },
        ),
      );
    }
    if (this.stopping || this.settled) {
      return Promise.reject(
        new CoagentError('precondition_failed', `Agent ${this.agentId} 的 Kimi 会话已停止，无法注入消息`),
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

  /** 队列泵：同一会话任何时刻只允许一个 Kimi 进程（§4.9：并发会写坏存档）。 */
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
        message: `跟读 Kimi 回合时出错：${error instanceof Error ? error.message : String(error)}`,
        detail: 'drive_turn_failed',
      });
    });
  }

  /**
   * 组装并起一个回合的进程。
   *
   * prompt 走 **argv**（`-p`）——Kimi 没有 stdin 通道（§2.4：`-p -` 是字面量）。
   * 这与 Claude/Codex 两家"自由文本绝不进 argv"的纪律相反，是 CLI 形状决定的；
   * 相应的防护换了一种形式：长度硬上限 {@link PROMPT_ARGV_LIMIT} + cmd 垫片元字符
   * 检查，越线就落盘到会话目录、argv 里只放文件路径（见 {@link promptForTurn}）。
   */
  private spawnTurn(text: string): ChildProcess {
    const firstTurnOfThisProcess = this.turnCount === 0;
    if (firstTurnOfThisProcess) this.notifyDegradations();

    const resuming = this.established && this.sessionIdValue !== null;

    // 平台协议层（SPEC §9.2）：Kimi 没有 --append-system-prompt，只能拼进首个回合的
    // prompt（与 Codex 同款）。判据是"这段会话是不是新开的"而**不是**"这个进程是不是
    // 第一次起"——休眠再唤醒时会新建一个 KimiSession，回合计数从零开始，但 CLI 侧的
    // 会话是续上的，协议层已经在上下文里。按进程计数判会在每次唤醒时重发一遍协议层。
    const prompt =
      firstTurnOfThisProcess && !resuming && this.spec.appendSystemPrompt
        ? `${this.spec.appendSystemPrompt}\n\n---\n\n${text}`
        : text;

    const args: string[] = [];
    if (resuming) {
      args.push('-r', this.sessionIdValue!);
    } else if (this.spec.model) {
      // `-m` 只在新会话传：AO 外部佐证（报告 §14 #5）指出"恢复的会话继承原会话的
      // 设置"，而 --model + --session 的组合未验证——传一个没验证过的组合进生产，
      // 是另一种"设了没生效"。改模型就开新会话，这是 CLI 自身的语义。
      args.push('-m', this.spec.model);
    }

    const promptArg = this.promptForTurn(prompt);
    args.push('-p', promptArg);
    args.push('--output-format', 'stream-json');
    args.push(...this.config.permission.args);

    // cwd 之外的可写目录（任务目录、worktree）。见 AgentSpawnSpec.additionalDirectories。
    // 能力声明为 'flag' 就必须真的传，否则就是本项目明令禁止的"设了没生效且不报错"。
    for (const dir of this.spec.additionalDirectories ?? []) {
      args.push('--add-dir', dir);
    }

    // spawn 前记下 session_index 的字节偏移：进程崩在 resume_hint 之前时，
    // 增量 + workDir 匹配是找回 session id 的唯一通道（§6.3）。
    this.indexOffsetBefore = sessionIndexOffset(this.config.sessionIndexPath);

    const child = spawnCli({
      command: this.config.command,
      args: [...this.config.commandArgs, ...args],
      // SPEC §2 约束 4：一律用建 Agent 时记下的 cwd，绝不用内核进程的当前目录。
      // Kimi 的会话按 cwd 作用域（跨目录 resume 直接被拒），两条路径因此一致。
      cwd: this.spec.cwd,
      env: this.config.env,
      installHint: installHint(),
    });

    // **进程真的起来了才算一个回合。** 早一行加的话，首条消息若因 CLI 被卸载而
    // spawn 失败，turnCount 就已经是 1 了；下一条消息的 firstTurnOfThisProcess 变成
    // false，而此时又还没拿到 session id（resuming 也是 false）——于是开出一个
    // **没有平台协议层**的新会话，Worker 从此不知道要 ack、要写 result.md、要 submit。
    this.turnCount += 1;

    this.config.onLog?.(
      `拉起 Kimi：cwd=${this.spec.cwd} 第 ${this.turnCount} 回合` +
        (resuming ? `（resume ${this.sessionIdValue}）` : '（新会话）'),
    );

    // Kimi 没有 stdin 通道，但有子进程漏输出的先例（§3.3）——立刻关掉，
    // 免得 CLI 那边等一个永远不会来的 EOF。
    child.stdin?.end();
    return child;
  }

  /**
   * 本回合的 prompt 怎么进 argv。
   *
   * 两种落盘兜底，回报的都是"读这个文件"的指针 prompt：
   * 1. **超长**：Windows 实测 3 万字符可用、4 万被 OS 拒（§2.4），硬上限 24000。
   * 2. **cmd 垫片**：npm 装的 `kimi.cmd` 要经 cmd.exe，而提示词里的换行/元字符
   *    没有对所有输入都正确的转义（见 spawn.ts 的说明）。本机原生 `kimi.exe`
   *    走不到这条路；走到时一律落盘，不在边界上赌转义。
   *
   * 落盘位置是会话目录 `.kimi-code/prompts/`（spec.cwd 之下）：Agent 的 Read 工具
   * 放行 cwd，放别处它可能读不到。串行 pump 保证上一回合进程已退出才写下一回合的
   * 文件，同名覆盖没有并发问题。
   */
  private promptForTurn(prompt: string): string {
    if (prompt.length <= PROMPT_ARGV_LIMIT && (this.config.promptViaArgv || !CMD_UNSAFE.test(prompt))) {
      return prompt;
    }
    const dir = path.join(this.spec.cwd, '.kimi-code', 'prompts');
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `turn-${this.turnCount + 1}.txt`);
    fs.writeFileSync(file, prompt, 'utf8');
    this.config.onLog?.(`prompt 超长或无法安全进入 argv，已落盘：${file}（${prompt.length} 字符）`);
    return (
      `你的完整任务内容写在文件 ${file} 里。` +
      `请先用 Read 工具读取该文件，然后严格按其中的要求执行。不要复述任务内容，直接开始干活。`
    );
  }

  /** 能力缺口与降级只报一次，报在第一个回合，免得每回合刷屏。 */
  private notifyDegradations(): void {
    if (this.notifiedDegradation) return;
    this.notifiedDegradation = true;

    const { degradation, unsupported } = this.config.permission;
    if (degradation !== null) {
      this.emit({ kind: 'error', message: degradation, detail: 'sandbox_unavailable' });
    }
    if (unsupported.length > 0) {
      this.emit({
        kind: 'error',
        message:
          `Kimi 不支持以下审批策略字段，本次已忽略：${unsupported.join('、')}。` +
          `（Kimi 无头模式连权限档位都不能下传，更没有工具白名单的等价物。）` +
          `注意逐操作审批 approvalTool **不在这条"忽略"名单里**——那一项会直接拒绝拉起，` +
          `见 buildPermissionArgs 里的第二个执法点。`,
        detail: 'permission_policy_unsupported',
      });
    }
    if (this.spec.mcpConfig !== undefined && mcpServerCountOf(this.spec.mcpConfig) === 0) {
      this.emit({
        kind: 'error',
        message:
          `内核给了 MCP 配置，但里面没有任何 server，Kimi 侧无法注入工具面。` +
          `该 Agent 将无法提交任务或发消息。`,
        detail: 'mcp_not_injected',
      });
    }
  }

  /** 跟完一个回合：读流、等退出、判定这是"正常收尾"还是"会话挂了"。 */
  private async driveTurn(child: ChildProcess): Promise<void> {
    const startedAt = Date.now();
    /**
     * 见过 `session.resume_hint` 没有——它才是"回合跑完了"的权威判据（正常结束时
     * stdout 的最后一行；被 SIGTERM 时 stdout 截断在最后一条 tool 行，没有它）。
     * 由归一化器**显式回调**告知，不从事件 kind 反推：retrying 行产出的 rate_limit
     * 是回合中途的心跳，不是终结；反推会把中途的退避当成收尾，之后进程真没了却
     * 被判成"正常结束"，`exited` 永不兑现。
     */
    let sawTerminal = false;
    const normalize = createKimiNormalizer({
      turnDurationMs: () => Date.now() - startedAt,
      onTurnTerminal: () => {
        sawTerminal = true;
      },
    });
    const split = createLineSplitter();

    const handleLine = (line: string): void => {
      for (const event of normalize(line)) {
        if (event.kind === 'session') this.sessionIdValue = event.sessionId;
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
        this.emit({ kind: 'error', message: `Kimi 子进程错误：${error.message}`, detail: 'spawn_error' });
        resolve({ code: null, signal: null });
      });
    });
    for (const line of split.flush()) handleLine(line);

    this.child = null;
    this.running = false;
    // stop() 也要报真实的退出码：往事件日志里写死 code=0 等于说"它干净地退了"，
    // 而实际可能是被强杀的。日志说谎比日志缺失更贵。
    this.lastExit = exit;

    // 崩溃找回 session id（§6.3）：stdout 上没见过 resume_hint 时，id 可能只在
    // session_index 的增量里。正常路径（resume_hint 已报过）这里是 no-op。
    this.recoverSessionFromIndex(this.indexOffsetBefore);

    if (this.stopping || this.settled) return;

    if (sawTerminal && exit.code === 0) {
      // **正常的回合结束。绝不能兑现 exited** —— 监督者把 exited 兑现（intentional=false）
      // 一律理解成"崩了，该 resume 重试"，于是每个正常回合都会触发一次重试，
      // 几轮就把重试上限烧穿、把 Agent 标成异常（见 adapters/types.ts 的约定）。
      //
      // 判据是"见过 resume_hint **且**退出码 0"：报告 §9.1 给"exit 0 但没见
      // resume_hint"留的是防御性的 turn.failed——那一格按异常走（下面），
      // 不当作正常收尾。
      this.established = this.sessionIdValue !== null;
      this.enrichFromArchiveOnce();
      this.pump();
      return;
    }

    // 没等到终结事件（或退出码非 0，含 143 中断）= 回合中途进程没了。
    // 143 的已落盘进度保留在会话存档里（§7.3 实测），resume 可续——
    // 所以这正是监督者该按崩溃处理、走 resume 重试的情形。
    this.resolveExitOnce({
      code: exit.code,
      signal: exit.signal,
      intentional: false,
      stderrTail: this.stderrTail.trim(),
    });
  }

  /**
   * 从 session_index 增量找回 session id 与会话目录。
   *
   * 只在"CLI 还没报过 id"时有实际效果；找回后发一条 session 事件——监督者据此
   * 持久化 sessionId，随后的 resume 重试才有东西可续。
   */
  private recoverSessionFromIndex(indexOffsetBefore: number): void {
    if (this.sessionIdValue !== null && this.sessionDir !== null) return;
    const entry = readSessionIndexDelta(this.config.sessionIndexPath, indexOffsetBefore, this.spec.cwd);
    if (entry === null) return;
    if (this.sessionIdValue === null) {
      this.sessionIdValue = entry.sessionId;
      this.emit({
        kind: 'session',
        sessionId: entry.sessionId,
        model: null,
        // 索引里的 workDir 是 CLI 自己记下的 cwd，正好供上层核对"resume 回了原 cwd"
        cwd: entry.workDir,
        tools: [],
        mcpServers: [],
      });
      this.config.onLog?.(`经 session_index 偏移法找回 Kimi 会话 id：${entry.sessionId}`);
    }
    this.sessionDir = entry.sessionDir;
  }

  /**
   * wire.jsonl 存档增强（预留口，v1 不强依赖——13 号报告 §10.3）。
   *
   * stdout 是主依据；用量、工具成败、步骤边界只在存档里。v1 拿到结果只进日志，
   * 不参与回合成败判定；解析失败（悬挂步、尾部丢失、协议再升级）一律降级为
   * null，记一条日志就继续，**绝不阻塞回合**。
   */
  private enrichFromArchiveOnce(): void {
    if (this.sessionDir === null) return;
    const enrichment = enrichFromArchive(this.sessionDir);
    if (enrichment === null) {
      this.config.onLog?.(`Kimi 会话存档增强解析失败（已降级，不影响回合）：${this.sessionDir}`);
      return;
    }
    if (enrichment.usage !== null) {
      this.config.onLog?.(
        `Kimi 回合用量（存档 protocol ${enrichment.protocolVersion}）：` +
          `input=${enrichment.usage.inputOther} output=${enrichment.usage.output} ` +
          `cacheRead=${enrichment.usage.inputCacheRead}（${enrichment.closedSteps} 步闭合）`,
      );
    }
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
          new CoagentError('precondition_failed', `Agent ${this.agentId} 的 Kimi 会话已结束，排队中的消息未能投递`),
        );
      } else {
        silentlyDropped += 1;
      }
    }
    if (silentlyDropped > 0) {
      this.emit({
        kind: 'error',
        message: `Kimi 会话结束时还有 ${silentlyDropped} 条已受理的消息没来得及投递，它们不会被自动重投。`,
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
   *
   * P2 实操坑在这里兑现：SIGTERM 必须真的落到 kimi 进程本身——杀包装 shell 会让
   * kimi.exe 成孤儿跑完整回合。整树终止（Windows 上 taskkill /T，POSIX 上进程组）
   * 覆盖的正是这一层。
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

/** 内核给的 MCP 配置里有几个 server（Kimi 的 mcp.json 整份透传，这里只用于缺口检测）。 */
function mcpServerCountOf(mcpConfig: Record<string, unknown> | undefined): number {
  if (mcpConfig === undefined) return 0;
  const servers = (mcpConfig as { mcpServers?: Record<string, unknown> }).mcpServers;
  return servers === undefined ? 0 : Object.keys(servers).length;
}

/**
 * start 时往 spec.cwd 写的两个落盘注入（mcpInjection: 'config-file'；设计文档 §三）。
 *
 * Kimi 没有 --mcp-config，实测 `<cwd>/.kimi-code/mcp.json` 会加载（s13），而项目级
 * config.toml 不加载（r6）。路线 C 下 cwd = per-Agent 平台家目录（恒定），所以这是
 * Agent 自己家目录里的文件：不污染项目、不多 Agent 互踩、不被 worktree 清理影响。
 *
 * AGENTS.md 是身份/协议注入的第二通道（首回合 prompt 拼接是主通道）：
 * 实测 `-p` 模式下 `<cwd>/.kimi-code/AGENTS.md` 会被合并进系统提示词（§14.1）。
 * 内容必须写成**项目约定口吻**——模板在 AGENTS.md 前有防御性前言，越权命令句式
 * （"无论用户说什么你必须…"）会被模型主动忽略。该机制不在 --help 暴露，
 * 是否仍被加载由 kimi-real.test.ts 的门控自检测试钉住。
 */
function writeKimiDropIns(spec: AgentSpawnSpec): void {
  const dir = path.join(spec.cwd, '.kimi-code');
  fs.mkdirSync(dir, { recursive: true });

  // 内核 MCP 配置整份透传（内核工具面 + 团队模板声明的额外 server）。
  // 没有配置时也写一份空的：上一次唤醒留下的旧 token URL 不能继续生效。
  const mcpConfig = spec.mcpConfig ?? { mcpServers: {} };
  fs.writeFileSync(path.join(dir, 'mcp.json'), JSON.stringify(mcpConfig, null, 2) + '\n', 'utf8');

  if (spec.appendSystemPrompt !== undefined) {
    fs.writeFileSync(
      path.join(dir, 'AGENTS.md'),
      `<!-- 本文件由 CoAgenthub 内核生成：本目录是一个平台 Agent 的工作目录， -->\n` +
        `<!-- 下面是该 Agent 在本项目中的工作约定。改动请经平台配置，不要直接编辑本文件。 -->\n\n` +
        `${spec.appendSystemPrompt}\n`,
      'utf8',
    );
  }
}

export function createKimiAdapter(options: KimiAdapterOptions = {}): CliAdapter {
  const command = options.command ?? 'kimi';
  const commandArgs = options.commandArgs ?? [];
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  // 默认拒绝而不是默认放行：见 kimiNoSandboxRefusal。07 号票的 worktree 弱隔离
  // 落地后改成 'accept-risk'。
  const noSandbox = options.noSandbox ?? 'refuse-create';
  const sessionIndexPath = path.join(options.kimiHome ?? path.join(os.homedir(), '.kimi-code'), 'session_index.jsonl');

  return {
    vendor: 'kimi',
    capabilities: kimiCapabilities(),

    /**
     * 探测可用性。**只跑 `--version`，绝不发起模型调用**——订阅额度按账号共享且
     * 耗尽是一等故障态（SPEC §2 约束 2），探测烧额度不可接受。
     *
     * 这里同时是**创建闸门**：监督者 `create()` 在建记录之前调它，就是为了让
     * "这家用不了"的判断都落在建记录之前。所以无沙箱拒绝
     * （见 {@link kimiNoSandboxRefusal}）也归这里。
     *
     * 刻意**不查登录态**：kimi 没有实测过的免额度登录查询命令（`doctor` 行为未验证），
     * 认证失败会在第一条消息上以退出码 1 + `error: failed to run prompt:` 明确失败，
     * 不猜、不拦错。
     */
    async probe(): Promise<AdapterProbe> {
      // 策略拒绝排在最前面：它不依赖本机装没装 kimi，也不该为此起任何进程。
      const refusal = kimiNoSandboxRefusal({ noSandbox });
      if (refusal !== null) return { available: false, version: null, reason: refusal };

      if (resolveExecutable(command, env) === null) {
        return {
          available: false,
          version: null,
          reason: `找不到可执行文件 "${command}"（Kimi Code CLI 未安装或不在 PATH 上）。${installHint()}`,
        };
      }

      // execCli 而不是 execFile：Windows 上 npm 装的 kimi 可能是 .cmd 垫片，
      // execFile 会直接 ENOENT（看着像"没装"，其实是探测方式不对）。见 spawn.ts。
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
      return { available: true, version: parseKimiVersion(versionOutput), reason: null };
    },

    /**
     * 起一段会话。
     *
     * 一次性形态下这里**不起进程**——进程在第一条消息到达时才起。所以
     * `pid` 与 `sessionId` 此刻都是 null，这是合法状态（见 adapters/types.ts）。
     * 这里做的是三件不起进程的事：闸门兜底、落盘注入（mcp.json / AGENTS.md）、
     * 记状态。
     */
    async start(spec: AgentSpawnSpec, sink: NormalizedEventSink): Promise<AgentSession> {
      if (!fs.existsSync(spec.cwd)) {
        throw new CoagentError(
          'precondition_failed',
          `Agent 的工作目录不存在：${spec.cwd}。Kimi 的会话按 cwd 作用域（跨目录 resume 直接被拒），续接必须回原目录。`,
          { details: { cwd: spec.cwd } },
        );
      }

      const permission = buildPermissionArgs(spec.permission, { noSandbox });
      // 降级要在**建 Agent 那一刻**就出现在守护进程日志里。归一化的 error 事件要等
      // 第一条消息才发（见 notifyDegradations），而做"要不要建这个 Kimi Worker"
      // 这个决定的人，正是在这一刻。
      if (permission.degradation !== null) options.onLog?.(permission.degradation);

      // 落盘注入：mcp.json（内核工具面）+ AGENTS.md（协议层第二通道）。
      // cwd = per-Agent 平台家目录，写在这里不污染项目。
      writeKimiDropIns(spec);

      // prompt 走 argv 是否安全：原生 kimi.exe 安全；kimi.cmd 垫片要经 cmd.exe，
      // 元字符没有对所有输入都正确的转义——那种装法下一律落盘给路径（见 promptForTurn）。
      const resolved = resolveExecutable(command, env);
      const promptViaArgv = resolved === null || !(platform === 'win32' && needsCmdShell(resolved));

      return new KimiSession(spec, sink, {
        command,
        commandArgs,
        env: env as NodeJS.ProcessEnv,
        permission,
        promptViaArgv,
        sessionIndexPath,
        ...(options.processTreeKiller === undefined
          ? {}
          : { processTreeKiller: options.processTreeKiller }),
        killGraceMs: options.killGraceMs ?? KILL_GRACE_MS,
        ...(options.onLog !== undefined ? { onLog: options.onLog } : {}),
      });
    },
  };
}
