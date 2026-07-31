import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import type { ChildProcess } from 'node:child_process';
import { CoagentError } from '../../../shared/errors.js';
import { configFilePath } from '../../../shared/paths.js';
import { createLineSplitter } from '../jsonl.js';
import {
  resolveExecutable,
  spawnCli,
  terminateProcessTreeAndWait,
  type ProcessTreeKiller,
} from '../spawn.js';
import { normalizeClaudeCodeLine } from './normalize.js';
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
 * Claude Code 适配器（SPEC §2 约束 4/5/6、§6）。
 *
 * 形态是**常驻交互进程**：一个 `claude -p --input-format stream-json` 进程贯穿多个
 * 回合，消息以 NDJSON 从 stdin 注入，事件以 NDJSON 从 stdout 出来。这是 SPEC §6
 * 的首选形态，Claude Code 的双向流式接口也足够健壮，因此这一家不需要走
 * "退化为按需 spawn+resume"那条路（12/14 号票大概率需要，接口已为此留好）。
 */

/** Claude Code 的能力矩阵。三家里它最全——正因如此，别家的缺口必须显式表达。 */
const CAPABILITIES: AdapterCapabilities = {
  processModel: 'resident',
  resume: 'session-id',
  /** SPEC §2 约束 4：会话按项目目录作用域，resume 必须回原 cwd。 */
  sessionScopedToCwd: true,
  /** SPEC §2 约束 5：三家里唯一支持运行中逐操作审批回调的。 */
  perOperationApproval: true,
  interrupt: true,
  sandbox: 'os-level',
  /** SPEC §2 约束 2：只有它能从事件流直接读到额度信号。 */
  rateLimitSignal: 'events',
  mcpInjection: 'config-file',
  subagentAttribution: true,
  /** `--add-dir`。任务目录不在 cwd 这棵树下，没有它 Worker 干不成任何活。 */
  additionalDirectories: 'flag',
};

export interface ClaudeCodeAdapterOptions {
  /** 可执行文件名或路径，默认 `claude`。 */
  command?: string;
  /**
   * 前置参数。测试用它把命令换成 `node <假 CLI>`；生产环境为空。
   * 独立于 args 是为了让"换个可执行文件"不必重写参数构造逻辑。
   */
  commandArgs?: string[];
  /** 提示词与 MCP 配置的临时文件落地目录。 */
  scratchDir: string;
  env?: NodeJS.ProcessEnv;
  /** 显式声明设置来源，见 buildArgs 里关于版本陷阱的注释。 */
  settingSources?: string;
  onLog?: (message: string) => void;
  /** 进程树边界的测试注入点；生产调用不传。 */
  processTreeKiller?: ProcessTreeKiller;
  /** 最终强杀后等待 close 的宽限；仅测试缩短，生产默认 3 秒。 */
  killGraceMs?: number;
  /** OS 信号语义的测试注入点；生产调用不传。 */
  platform?: NodeJS.Platform;
}

/**
 * 安装提示。**函数而不是常量**（25 号票）：这句话里要出现配置文件的**真实**路径，
 * 而 `COAGENTHUB_HOME` 可以把数据根挪走——模块加载时求值会把第一次读到的值冻死。
 */
const installHint = (): string =>
  `请先安装并登录 Claude Code（https://code.claude.com），或在 ${configFilePath()} 的 ` +
  'agents.vendors.claudeCode.command 指定它的完整路径。';

/** 优雅终止的默认宽限：关 stdin 之后等多久才升级到信号。 */
const DEFAULT_STOP_TIMEOUT_MS = 10_000;
/** SIGTERM 之后再等多久升级到强杀。 */
const KILL_GRACE_MS = 3000;
const STDERR_TAIL_LIMIT = 8192;

/**
 * 静态审批模式 → Claude Code 的 `--permission-mode`。
 *
 * `default` 刻意返回 null：2.1.220 的 `--permission-mode` 取值里**没有** `default`
 * 这一项（可选值是 acceptEdits / auto / bypassPermissions / manual / dontAsk / plan），
 * 传进去会被 CLI 直接拒绝。想要默认行为就是"不传这个 flag"。
 */
function mapPermissionMode(mode: PermissionPolicy['mode']): string | null {
  switch (mode) {
    case 'accept-edits':
      return 'acceptEdits';
    case 'plan':
      return 'plan';
    case 'bypass':
      return 'bypassPermissions';
    case 'default':
      return null;
  }
}

interface BuiltInvocation {
  args: string[];
  /** 本次注入了哪些 MCP server，用于事后校验是否真的连上了 */
  expectedMcpServers: string[];
  tempFiles: string[];
}

/**
 * 构造命令行。
 *
 * ## 版本陷阱（SPEC §2 约束 6）
 *
 * `--bare` 将成为 `-p` 的默认行为，届时 hooks / plugins / MCP / CLAUDE.md 的自动发现
 * 全部关闭。**所以这里凡是我们依赖的东西一律显式传参，绝不依赖默认值**：
 * MCP 配置显式给文件、设置来源显式声明、系统提示词显式追加。
 * 这样 CLI 哪天翻转默认值，我们的行为不变。
 *
 * ### 一个显式传参**挡不住**的残余风险
 *
 * 2.1.220 的 `--bare` 帮助原文还有一句：该模式下 Anthropic 的认证**只认
 * `ANTHROPIC_API_KEY` 或 `--settings` 里的 apiKeyHelper，OAuth 与 keychain 一律不读**。
 * 如果默认值真的翻转到 bare，靠订阅登录态（Pro/Max OAuth）跑的 Worker 会集体认证失败，
 * 而平台的定位正是"复用各 CLI 自己的登录态"（SPEC §1.2）。
 *
 * 这一条目前**没有可用的对策**：CLI 没有 `--no-bare` 之类的反向开关。能做的只有
 * 早发现——认证失败会以 `is_api_error_message` 的助手消息出现，已被归一化成
 * `error` 事件（见 normalize.ts），会立刻出现在 `coagent agent logs` 里而不是
 * 伪装成 Agent 的发言。真翻转时应当在此处补 apiKeyHelper 或 `--settings` 通道。
 *
 * ## 自由文本一律走文件
 *
 * 提示词与 MCP 配置写进临时文件再传路径，而不是塞进 argv。原因见 spawn.ts：
 * Windows 上 npm 垫片要经 cmd.exe，argv 里的 `&` `%` `|` 无法安全转义。
 * Claude Code 本身是原生 exe 走不到那条路，但这条纪律要对三家一致，
 * 否则 12/14 号票会在 Codex/Kimi 上踩到同一个坑。
 */
function buildInvocation(
  spec: AgentSpawnSpec,
  options: { scratchDir: string; settingSources: string; sessionId: string },
): BuiltInvocation {
  const args: string[] = [];
  const tempFiles: string[] = [];

  // 无头 + 双向 NDJSON 流。--verbose 是 stream-json 出全量事件的前提。
  args.push('--print');
  args.push('--input-format', 'stream-json');
  args.push('--output-format', 'stream-json');
  args.push('--verbose');

  // 会话：要么续原会话，要么以我们指定的 id 开新会话。
  // 预先指定 id（而不是等 system/init 回报）是有意的——实测 init 要等第一条消息
  // 之后才发，进程若在此之前崩掉，我们就永远不知道该 resume 谁，上下文直接断。
  args.push(spec.session.mode === 'resume' ? '--resume' : '--session-id', options.sessionId);

  args.push('--setting-sources', options.settingSources);

  const permissionMode = mapPermissionMode(spec.permission.mode);
  if (permissionMode !== null) args.push('--permission-mode', permissionMode);

  // cwd 之外的可访问目录（任务目录、worktree）。见 AgentSpawnSpec.additionalDirectories。
  for (const dir of spec.additionalDirectories ?? []) {
    args.push('--add-dir', dir);
  }

  if (spec.permission.disallowedTools?.length) {
    args.push('--disallowedTools', spec.permission.disallowedTools.join(','));
  }
  // 逐操作审批只有这一家支持（SPEC §2 约束 5）。别家的适配器收到这个字段
  // 必须显式报错或告警，不许假装生效。
  if (spec.permission.approvalTool) {
    args.push('--permission-prompt-tool', spec.permission.approvalTool);
  }

  if (spec.model) args.push('--model', spec.model);

  if (spec.appendSystemPrompt) {
    const file = path.join(options.scratchDir, `prompt-${spec.agentId}-${randomUUID()}.txt`);
    fs.writeFileSync(file, spec.appendSystemPrompt, 'utf8');
    tempFiles.push(file);
    args.push('--append-system-prompt-file', file);
  }

  let expectedMcpServers: string[] = [];
  if (spec.mcpConfig) {
    const file = path.join(options.scratchDir, `mcp-${spec.agentId}-${randomUUID()}.json`);
    fs.writeFileSync(file, JSON.stringify(spec.mcpConfig), 'utf8');
    tempFiles.push(file);
    args.push('--mcp-config', file);
    // 只用我们注入的这一份：用户机器上的 .mcp.json 不该悄悄进 Worker 的工具面
    args.push('--strict-mcp-config');
    const servers = (spec.mcpConfig as { mcpServers?: Record<string, unknown> }).mcpServers;
    expectedMcpServers = servers ? Object.keys(servers) : [];
  }

  /**
   * 内核工具面**自动进 allowedTools**。
   *
   * 这不是放宽安全策略，而是修一个逻辑上说不通的状态：这些工具是平台自己
   * 刚刚经 `--mcp-config` 注入进去的，注入完再要求"等人批准"——而无头模式下
   * 压根没有人在场——等于平台把自己的控制通道锁死。实测症状是
   * 「Claude requested permissions to use mcp__coagenthub__ack_task, but you
   * haven't granted it yet.」，任务状态机一步也走不动，最终表现为 `do --wait` 超时。
   *
   * 授权范围严格限于我们注入的那几个 server（`mcp__<server>` 是 CLI 认的整服授权
   * 写法），用户机器上别的 MCP 已被 `--strict-mcp-config` 挡在门外。
   * 文件读写、Bash 之类的**内建**工具不在此列，仍受 permission.mode 管辖。
   */
  const allowedTools = [
    ...(spec.permission.allowedTools ?? []),
    ...expectedMcpServers.map((name) => `mcp__${name}`),
  ];
  if (allowedTools.length > 0) {
    args.push('--allowedTools', [...new Set(allowedTools)].join(','));
  }

  return { args, expectedMcpServers, tempFiles };
}

class ClaudeCodeSession implements AgentSession {
  readonly agentId: string;
  readonly vendor = 'claude-code' as const;

  private child: ChildProcess | null = null;
  private currentSessionId: string;
  private stderrTail = '';
  private stopping = false;
  private settled = false;
  private resolveExit!: (exit: SessionExit) => void;
  readonly exited: Promise<SessionExit>;

  constructor(
    spec: AgentSpawnSpec,
    private readonly sink: NormalizedEventSink,
    private readonly invocation: BuiltInvocation,
    child: ChildProcess,
    sessionId: string,
    private readonly termination: {
      kill?: ProcessTreeKiller;
      graceMs: number;
      platform: NodeJS.Platform;
    },
  ) {
    this.agentId = spec.agentId;
    this.currentSessionId = sessionId;
    this.child = child;
    this.exited = new Promise<SessionExit>((resolve) => {
      this.resolveExit = resolve;
    });
    this.wire(child);
  }

  get pid(): number | null {
    return this.child?.pid ?? null;
  }

  get sessionId(): string {
    return this.currentSessionId;
  }

  private emit(event: NormalizedEvent): void {
    // 一个订阅者抛错不能拖垮整条流（与 EventLog.emit 同款纪律）
    try {
      this.sink(event);
    } catch {
      /* 由上层的 onError 负责，这里不能让读流循环挂掉 */
    }
  }

  private wire(child: ChildProcess): void {
    const split = createLineSplitter();

    child.stdout?.setEncoding('utf8');
    child.stdout?.on('data', (chunk: string) => {
      for (const line of split(chunk)) this.handleLine(line);
    });

    child.stderr?.setEncoding('utf8');
    child.stderr?.on('data', (chunk: string) => {
      this.stderrTail = (this.stderrTail + chunk).slice(-STDERR_TAIL_LIMIT);
    });

    const finish = (code: number | null, signal: NodeJS.Signals | null): void => {
      if (this.settled) return;
      this.settled = true;
      for (const line of split.flush()) this.handleLine(line);
      this.child = null;
      this.cleanupTempFiles();
      this.resolveExit({
        code,
        signal,
        intentional: this.stopping,
        stderrTail: this.stderrTail.trim(),
      });
    };

    child.on('close', finish);
    child.on('error', (error) => {
      this.emit({ kind: 'error', message: `子进程错误：${error.message}`, detail: null });
      finish(null, null);
    });
  }

  private handleLine(line: string): void {
    for (const event of normalizeClaudeCodeLine(line)) {
      if (event.kind === 'session') {
        this.currentSessionId = event.sessionId;
        this.checkInjectedCapabilities(event.mcpServers);
      }
      this.emit(event);
    }
  }

  /**
   * 校验我们注入的东西真的生效了（SPEC §2 约束 6 的落地点）。
   *
   * `--bare` 成为默认之后，MCP 若没显式注入就会静默消失——Agent 照样能跑，
   * 只是没有内核工具面，表现为"Worker 干完活但从不 submit_task"，
   * 排查起来极其昂贵。所以在这里当场比对并报错误事件。
   */
  private checkInjectedCapabilities(reportedMcpServers: string[]): void {
    const missing = this.invocation.expectedMcpServers.filter(
      (name) => !reportedMcpServers.includes(name),
    );
    if (missing.length === 0) return;
    this.emit({
      kind: 'error',
      message:
        `已注入 MCP 服务 ${missing.join('、')}，但 CLI 报告它们未连接。` +
        `该 Agent 将无法使用内核工具面（提交任务、发消息等）。` +
        `请检查 Claude Code 版本与 --mcp-config 支持情况。`,
      detail: 'mcp_not_connected',
    });
  }

  private cleanupTempFiles(): void {
    for (const file of this.invocation.tempFiles) {
      fs.rmSync(file, { force: true });
    }
  }

  private writeLine(payload: unknown): Promise<void> {
    const child = this.child;
    if (child === null || child.stdin === null || child.stdin.destroyed) {
      throw new CoagentError('precondition_failed', `Agent ${this.agentId} 的会话进程已不在，无法注入消息`);
    }
    return new Promise((resolve, reject) => {
      child.stdin!.write(JSON.stringify(payload) + '\n', (error) =>
        error ? reject(error) : resolve(),
      );
    });
  }

  async send(message: AgentInboundMessage): Promise<void> {
    if (message.interrupt) {
      // 双向流式控制帧。init 的 capabilities 里 interrupt_receipt_v1 即此能力的自报。
      await this.writeLine({
        type: 'control_request',
        request_id: `int_${randomUUID()}`,
        request: { subtype: 'interrupt' },
      });
    }
    await this.writeLine({
      type: 'user',
      message: { role: 'user', content: [{ type: 'text', text: message.text }] },
    });
  }

  /**
   * 优雅终止：关 stdin → 等自然收尾 → SIGTERM → SIGKILL。
   *
   * 每一级都有上限。"关了 stdin 就一定会退"是不能假设的——CLI 可能正卡在一个
   * 网络请求上。没有升级路径的话，`coagent daemon stop` 会永远挂住。
   */
  async stop(options: { timeoutMs?: number; force?: boolean } = {}): Promise<SessionExit> {
    if (this.settled) return this.exited;
    this.stopping = true;
    const child = this.child;
    if (child === null) return this.exited;

    if (options.force === true) {
      await terminateProcessTreeAndWait(child, this.exited, {
        exitTimeoutMs: options.timeoutMs ?? this.termination.graceMs,
        ...(this.termination.kill === undefined ? {} : { kill: this.termination.kill }),
        failureMessage: `Agent ${this.agentId} 的进程树在强制终止后仍未退出。`,
        details: { agentId: this.agentId },
      });
      return this.exited;
    }

    const timeoutMs = options.timeoutMs ?? DEFAULT_STOP_TIMEOUT_MS;
    child.stdin?.end();

    if ((await raceWithTimeout(this.exited, timeoutMs)) !== 'timeout') return this.exited;

    // Windows 的 SIGTERM 不是可捕获的优雅信号，而是直接 TerminateProcess；先杀父进程
    // 会让 taskkill /T 再也枚举不到它的工具子孙。Windows 因此直接进入整树强杀；
    // POSIX 才保留一段 SIGTERM 宽限。
    if (this.termination.platform !== 'win32') {
      child.kill('SIGTERM');
      if ((await raceWithTimeout(this.exited, this.termination.graceMs)) !== 'timeout') {
        return this.exited;
      }
    }

    // spawnCli 在 POSIX 上把 CLI 建成独立进程组；最终升级必须覆盖同组的工具子进程。
    // 普通 stop 与急停共享同一条“强杀 + close 确认”边界，不能在 taskkill 非零/卡住时
    // 永久等 this.exited，更不能把未退出的会话伪装成已停。
    await terminateProcessTreeAndWait(child, this.exited, {
      exitTimeoutMs: this.termination.graceMs,
      ...(this.termination.kill === undefined ? {} : { kill: this.termination.kill }),
      failureMessage: `Agent ${this.agentId} 的进程树在最终升级后仍未退出。`,
      details: { agentId: this.agentId },
    });
    return this.exited;
  }
}

async function raceWithTimeout(
  promise: Promise<unknown>,
  timeoutMs: number,
): Promise<'done' | 'timeout'> {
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

/** 从 `claude --version` 的输出里抠版本号。 */
export function parseClaudeVersion(output: string): string | null {
  const match = /(\d+\.\d+\.\d+)/.exec(output);
  return match ? match[1]! : null;
}

export function createClaudeCodeAdapter(options: ClaudeCodeAdapterOptions): CliAdapter {
  const command = options.command ?? 'claude';
  const commandArgs = options.commandArgs ?? [];
  const env = options.env ?? process.env;
  // 显式声明设置来源：--bare 成为默认之后设置不再自动加载（SPEC §2 约束 6）
  const settingSources = options.settingSources ?? 'user,project,local';

  return {
    vendor: 'claude-code',
    capabilities: CAPABILITIES,

    /**
     * 探测可用性。**只跑 `--version`，绝不发起任何模型调用**——
     * 订阅额度按账号共享且耗尽是一等故障态（SPEC §2 约束 2），
     * 探测烧额度是不可接受的。
     */
    async probe(): Promise<AdapterProbe> {
      if (resolveExecutable(command, env) === null) {
        return {
          available: false,
          version: null,
          reason: `找不到可执行文件 "${command}"（Claude Code 未安装或不在 PATH 上）。${installHint()}`,
        };
      }
      return new Promise((resolve) => {
        execFile(
          command,
          [...commandArgs, '--version'],
          { timeout: 20_000, windowsHide: true, env: env as NodeJS.ProcessEnv },
          (error, stdout) => {
            if (error) {
              resolve({
                available: false,
                version: null,
                reason: `执行 "${command} --version" 失败：${error.message}`,
              });
              return;
            }
            resolve({ available: true, version: parseClaudeVersion(String(stdout)), reason: null });
          },
        );
      });
    },

    async start(spec: AgentSpawnSpec, sink: NormalizedEventSink): Promise<AgentSession> {
      fs.mkdirSync(options.scratchDir, { recursive: true });
      if (!fs.existsSync(spec.cwd)) {
        throw new CoagentError(
          'precondition_failed',
          `Agent 的工作目录不存在：${spec.cwd}。Claude Code 的会话按项目目录作用域，resume 必须回原目录。`,
          { details: { cwd: spec.cwd } },
        );
      }

      // 没给 id 就当场定一个：会话 id 必须在进程起来之前就确定，
      // 否则进程在首条消息前崩掉就无从 resume（实测 init 晚于首条消息才发）。
      const sessionId = spec.session.sessionId ?? randomUUID();
      const invocation = buildInvocation(spec, {
        scratchDir: options.scratchDir,
        settingSources,
        sessionId,
      });

      options.onLog?.(
        `拉起 Claude Code：cwd=${spec.cwd} session=${sessionId}` +
          (spec.session.mode === 'resume' ? '（resume 原会话）' : '（新会话）'),
      );

      const child = spawnCli({
        command,
        args: [...commandArgs, ...invocation.args],
        cwd: spec.cwd,
        env: env as NodeJS.ProcessEnv,
        installHint: installHint(),
      });

      return new ClaudeCodeSession(spec, sink, invocation, child, sessionId, {
        ...(options.processTreeKiller === undefined
          ? {}
          : { kill: options.processTreeKiller }),
        graceMs: options.killGraceMs ?? KILL_GRACE_MS,
        platform: options.platform ?? process.platform,
      });
    },
  };
}
