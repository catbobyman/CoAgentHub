#!/usr/bin/env node
/**
 * `coagent` CLI 入口（SPEC §13）。
 *
 * 职责边界：CLI 是薄客户端——它只做三件事，
 *   1. 解析参数、决定输出形态（--json / --quiet）；
 *   2. 保证守护进程在运行（必要时拉起）；
 *   3. 调 Kernel REST API，把结果渲染成人类可读或机器可读输出。
 * 绝不直连数据库、绝不在 CLI 里放业务逻辑——GUI 与 CLI 必须看到同一份真相
 * （SPEC §13：与 GUI 共享同一套 Kernel API）。
 *
 * 后续票（尤其 19 号「CLI 完整命令面」）在这里加命令时请沿用：
 *   - 每个命令都经 runCommand() 包裹，异常统一转中文错误 + 稳定退出码；
 *   - 输出一律走 output.ts 的 printResult / printProgress，不要 console.log；
 *   - 通用脚本选项经 addScriptOptions() 挂载，读取时用 scriptOptions()，
 *     这样 `coagent --json status` 与 `coagent status --json` 两种写法都成立；
 *   - 访问内核一律经 api-client.ts，不要裸写 fetch。
 */
import { realpathSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { Command, CommanderError } from 'commander';
import { CoagentError, EXIT_OK, EXIT_USAGE } from '../shared/errors.js';
import { loadConfig, type KernelConfig } from '../shared/config.js';
import { readKernelTokenOrThrow } from '../shared/kernel-token.js';
import { VERSION } from '../shared/version.js';
import {
  printProgress,
  printResult,
  reportError,
  runCommand,
  type OutputOptions,
} from './output.js';
import {
  addGlobalProtocolOptions,
  addScriptOptions,
  applyWorkspaceOption,
  remainingRequestTimeoutMs,
  requestDeadlineAt,
  requestTimeoutMs,
  resolveAutoStart,
  scriptOptions,
  validateProtocolOptionScope,
} from './options.js';
import {
  daemonBaseUrl,
  probeDaemon,
  readLogTail,
  startDaemon,
  stopDaemon,
  ensureDaemon,
} from './daemon-control.js';
import { createApiClient, type KernelStatus } from './api-client.js';
import { formatDuration, formatFields, type Field } from './format.js';
import { registerAgentCommands } from './agent-commands.js';
import { registerProjectCommands } from './project-commands.js';
import { registerSpaceCommands } from './space-commands.js';
import { registerTaskCommands } from './task-commands.js';
import { registerTeamCommands } from './team-commands.js';
import { registerEmergencyCommand } from './emergency-commands.js';
import { registerGuiCommand } from './gui-commands.js';
import { taskStatusLabel } from './task-render.js';
import { projectStatusLabel } from './project-render.js';
import { enterManagerChat } from './interactive.js';
import type { DaemonState } from '../kernel/daemon-state.js';

function daemonSummaryFields(state: DaemonState, uptimeSec?: number): Field[] {
  const fields: Field[] = [
    ['pid', String(state.pid)],
    ['地址', daemonBaseUrl(state)],
    ['版本', state.version],
  ];
  if (uptimeSec !== undefined) fields.push(['已运行', formatDuration(uptimeSec)]);
  fields.push(['PostgreSQL', state.pgContainer ? `${state.pgUrl}（容器 ${state.pgContainer}）` : state.pgUrl]);
  // 数据实际落在哪必须显式展示：bind 失败时内核会回退到具名卷，
  // 此时数据并不在 ~/.coagenthub/pgdata，用户照配置去备份会备到空目录。
  if (state.pgStorage) {
    fields.push([
      '数据位置',
      state.pgStorage.mode === 'bind'
        ? state.pgStorage.source
        : `Docker 具名卷 ${state.pgStorage.source}`,
    ]);
  }
  fields.push(['日志', state.logFile]);
  return fields;
}

/**
 * 内核替用户做过的决定，附在摘要之后。
 *
 * 单独成块而不是塞进字段表：这些是整句的解释（"你配的端口被系统保留了，
 * 已改用 45432 并写回配置"），压进 `标签  值` 的两列里会被截得看不懂。
 * 不显示它的话，用户看到的就只是一个与自己配置对不上的端口，且毫无线索。
 */
function daemonNoticeBlock(state: DaemonState): string {
  const notices = state.notices ?? [];
  if (notices.length === 0) return '';
  return `\n\n本次启动内核替你做了这些决定：\n${notices.map((n) => `  · ${n}`).join('\n')}`;
}

/**
 * 保证守护进程在跑，并给出访问内核的客户端。
 *
 * 所有需要访问内核的命令都从这里拿客户端——命令处理器里不该再各写一遍
 * loadConfig → ensureDaemon → createApiClient 这串固定动作。
 */
async function connectToKernel(
  out: OutputOptions,
  autoStart: boolean,
): Promise<{ client: ReturnType<typeof createApiClient>; state: DaemonState }> {
  const config = loadConfig();
  const timeoutMs = remainingRequestTimeoutMs(out);
  const deadlineAt = requestDeadlineAt(out);
  const state = await ensureDaemon(config, {
    autoStart,
    ...(timeoutMs === undefined ? {} : { timeoutMs }),
    onProgress: (message) => printProgress(message, out),
  });
  // 令牌在 ensureDaemon **之后**读：文件由守护进程在启动时生成，首次启动时
  // 这一行之前它还不存在。读不到就抛可自诊断的错（见 readKernelTokenOrThrow）。
  const token = readKernelTokenOrThrow(config.paths);
  const requestBudgetMs = remainingRequestTimeoutMs(out);
  return {
    client: createApiClient(state, {
      token,
      ...(requestBudgetMs === undefined ? {} : { timeoutMs: requestBudgetMs }),
      ...(deadlineAt === undefined ? {} : { deadlineAt }),
    }),
    state,
  };
}

function notRunningError(): CoagentError {
  return new CoagentError(
    'precondition_failed',
    '守护进程未运行。请执行 `coagent daemon start` 启动它。',
  );
}

// ---------------------------------------------------------------------------
// daemon 子命令
// ---------------------------------------------------------------------------

function registerDaemonCommands(program: Command): void {
  const daemon = program
    .command('daemon')
    .description('守护进程控制（start / stop / restart / status / logs）');

  addScriptOptions(daemon.command('start'))
    .description('启动守护进程；已在运行则幂等返回')
    .option('--timeout <秒>', '等待就绪的上限秒数（首次需拉取 PostgreSQL 镜像，默认 600）')
    .action(async (_options, command: Command) => {
      const out = scriptOptions(command);
      await runCommand(out, async () => {
        const config = loadConfig();
        const state = await startOrReuseDaemon(config, remainingRequestTimeoutMs(out), out, {
          deadlineAt: requestDeadlineAt(out),
        });
        return state.exitCode;
      });
    });

  addScriptOptions(daemon.command('stop'))
    .description('停止守护进程（未运行时为无操作）')
    .option('--stop-db', '同时停止 PostgreSQL 容器（默认保留，下次启动更快）')
    .action(async (_options, command: Command) => {
      const out = scriptOptions(command);
      await runCommand(out, async () => {
        const config = loadConfig();
        const timeoutMs = requestTimeoutMs(out);
        const result = await stopDaemon(config, {
          stopDatabase: Boolean(command.opts().stopDb),
          ...(timeoutMs === undefined ? {} : { timeoutMs }),
        });

        /**
         * 数据库的去向必须每次都说清楚。
         *
         * 默认不停容器是有意的（见 daemon-control.ts 的 stopDatabase 注释），
         * 但"有意"不等于"可以不告诉用户"——否则 `daemon stop` 之后还有一个
         * 容器在后台占着内存，用户却以为全停了。
         */
        const databaseNote = (): string => {
          if (result.databaseStopped) return `PostgreSQL 容器 ${result.pgContainer} 已停止。`;
          if (result.pgContainer) {
            return (
              `PostgreSQL 容器 ${result.pgContainer} 仍在运行（保留它是为了下次启动更快，数据也随时可访问）。\n` +
              `要一并停掉：coagent daemon stop --stop-db`
            );
          }
          return '';
        };

        const withNote = (head: string): string => {
          // 停机过程里的降级（读不到令牌/优雅停机超时 → 强杀）与数据库去向同等重要，
          // 一并附在后面，别让它只留在返回值里
          const lines = [head, ...result.notices.map((n) => `注意：${n}`)];
          const note = databaseNote();
          if (note) lines.push(note);
          return lines.join('\n');
        };

        if (!result.wasRunning) {
          // 幂等：停一个本来就没跑的东西不是错误，给清晰提示即可
          printResult(
            {
              stopped: false,
              reason: 'not_running',
              pgContainer: result.pgContainer,
              databaseStopped: result.databaseStopped,
            },
            () => withNote('守护进程未运行，无需停止。'),
            out,
          );
          return EXIT_OK;
        }

        printResult(
          {
            stopped: true,
            pid: result.pid,
            pgContainer: result.pgContainer,
            databaseStopped: result.databaseStopped,
            // 脚本也要拿得到降级原因（与 daemon start 的 notices 同款理由）
            notices: result.notices,
          },
          () => withNote(`守护进程已停止（pid ${result.pid}）。`),
          out,
        );
        return EXIT_OK;
      });
    });

  addScriptOptions(daemon.command('restart'))
    .description('重启守护进程')
    .option('--timeout <秒>', '等待就绪的上限秒数（默认 600）')
    .action(async (_options, command: Command) => {
      const out = scriptOptions(command);
      await runCommand(out, async () => {
        const config = loadConfig();
        const remainingMs = (): number | undefined => remainingRequestTimeoutMs(out);
        const stopTimeoutMs = remainingMs();
        const stopped = await stopDaemon(config, {
          ...(stopTimeoutMs === undefined ? {} : { timeoutMs: stopTimeoutMs }),
        });
        printProgress(stopped.wasRunning ? '已停止旧的守护进程，正在重新启动…' : '守护进程原本未运行，直接启动…', out);
        const started = await startOrReuseDaemon(config, remainingMs(), out, {
          forceStart: true,
          deadlineAt: requestDeadlineAt(out),
        });
        return started.exitCode;
      });
    });

  addScriptOptions(daemon.command('status'))
    .description('查看守护进程状态')
    .action(async (_options, command: Command) => {
      const out = scriptOptions(command);
      await runCommand(out, async () => {
        const config = loadConfig();
        const probe = await probeDaemon(config, requestTimeoutMs(out));
        if (!probe.running || !probe.state) throw notRunningError();

        const state = probe.state;
        printResult(
          {
            status: 'running',
            pid: state.pid,
            host: state.host,
            port: state.port,
            version: state.version,
            startedAt: state.startedAt,
            uptimeSec: probe.health?.uptimeSec ?? null,
            pgContainer: state.pgContainer,
            pgUrl: state.pgUrl,
            pgStorage: state.pgStorage ?? null,
            notices: state.notices ?? [],
            logFile: state.logFile,
          },
          () =>
            `守护进程：运行中\n${formatFields(daemonSummaryFields(state, probe.health?.uptimeSec))}` +
            daemonNoticeBlock(state),
          out,
        );
        return EXIT_OK;
      });
    });

  addScriptOptions(daemon.command('logs'))
    .description('输出守护进程日志尾部')
    .option('-n, --lines <行数>', '输出最后 N 行', '200')
    .action(async (_options, command: Command) => {
      const out = scriptOptions(command);
      await runCommand(out, async () => {
        if (requestTimeoutMs(out) !== undefined) {
          throw new CoagentError(
            'invalid_request',
            'daemon logs 不执行网络请求或等待操作，不支持 --timeout',
          );
        }
        const config = loadConfig();
        const lines = Number(command.opts().lines);
        if (!Number.isInteger(lines) || lines < 1) {
          throw new CoagentError('invalid_request', `--lines 必须是正整数，实得 "${command.opts().lines}"`);
        }
        const tail = readLogTail(config.paths.daemonLogFile, lines);
        if (tail.length === 0) {
          throw new CoagentError(
            'not_found',
            `暂无守护进程日志（${config.paths.daemonLogFile}）。守护进程可能从未启动过。`,
            { details: { logFile: config.paths.daemonLogFile } },
          );
        }
        // 日志是"结果"而非"进度"，按 SPEC §13 走 stdout，便于 `coagent daemon logs | grep`
        printResult({ logFile: config.paths.daemonLogFile, lines: tail }, () => tail.join('\n'), {
          ...out,
          // 日志本身就是用户要的内容，--quiet 不该把它吞掉
          quiet: false,
        });
        return EXIT_OK;
      });
    });
}

/**
 * 幂等地保证守护进程在运行，并渲染结果。
 *
 * `daemon start` 的幂等语义在这里落地：已在运行就原样报告、退出码 0、不碰已有进程
 * （01 票验收项：重复 start 幂等）。
 */
async function startOrReuseDaemon(
  config: KernelConfig,
  timeoutMs: number | undefined,
  out: OutputOptions,
  options: { forceStart?: boolean; deadlineAt?: number } = {},
): Promise<{ state: DaemonState; exitCode: number }> {
  const remainingMs = (): number | undefined => {
    if (options.deadlineAt === undefined || timeoutMs === undefined) return timeoutMs;
    const remaining = Math.ceil(options.deadlineAt - Date.now());
    if (remaining <= 0) {
      throw new CoagentError('timeout', `启动守护进程总时限已耗尽（${timeoutMs} 毫秒）。`, {
        details: { timeoutMs, deadlineAt: options.deadlineAt, phase: 'start' },
      });
    }
    return Math.min(timeoutMs, remaining);
  };
  if (!options.forceStart) {
    const probe = await probeDaemon(config, remainingMs());
    if (probe.running && probe.state) {
      const state = probe.state;
      printResult(
        { started: false, alreadyRunning: true, pid: state.pid, host: state.host, port: state.port },
        () => `守护进程已在运行（pid ${state.pid}，${daemonBaseUrl(state)}）。`,
        out,
      );
      return { state, exitCode: EXIT_OK };
    }
  }

  printProgress('正在启动 CoAgenthub 守护进程…', out);
  const startTimeoutMs = remainingMs();
  const state = await startDaemon({
    config,
    ...(startTimeoutMs !== undefined ? { timeoutMs: startTimeoutMs } : {}),
    onProgress: (message) => printProgress(message, out),
  });

  printResult(
    {
      started: true,
      alreadyRunning: false,
      pid: state.pid,
      host: state.host,
      port: state.port,
      // 脚本也要拿得到：--json 的使用者同样需要知道端口被换过、容器被重建过
      notices: state.notices ?? [],
    },
    () =>
      `守护进程已启动（pid ${state.pid}）。\n${formatFields(daemonSummaryFields(state))}` +
      daemonNoticeBlock(state),
    out,
  );
  return { state, exitCode: EXIT_OK };
}

// ---------------------------------------------------------------------------
// status
// ---------------------------------------------------------------------------

function renderStatus(status: KernelStatus, state: DaemonState): string {
  const fields: Field[] = [
    ['pid', String(status.daemon.pid)],
    ['地址', daemonBaseUrl(state)],
    ['版本', status.daemon.version],
    ['已运行', formatDuration(status.daemon.uptimeSec)],
    ['事件总数', `${status.events.latestSeq} 条（最新 seq）`],
    ['实时订阅', `${status.subscribers.websocket} 个 WebSocket 连接`],
  ];
  // Manager 在不在决定了 `coagent do` 走哪条路，必须写在摘要里（SPEC §13：不静默）
  if (status.manager) {
    fields.push([
      'Manager',
      status.manager.present
        ? `${status.manager.name}（${status.manager.vendor}，${status.manager.state}）`
        : '未创建（coagent manager init）',
    ]);
  }
  if (status.projects) {
    const projects = status.projects;
    const byStatus = Object.entries(projects.byStatus ?? {})
      .map(([key, count]) => `${projectStatusLabel(key)} ${count}`)
      .join('、');
    fields.push([
      '项目',
      projects.total === 0 ? '暂无（coagent project create <名称>）' : `${projects.total} 个（${byStatus}）`,
    ]);
  }
  // 工作台摘要要先说"有没有事等你处理"——收件箱是人在这个平台上的主要入口
  if (status.tasks) {
    const tasks = status.tasks;
    const byStatus = Object.entries(tasks.byStatus ?? {})
      .map(([key, count]) => `${taskStatusLabel(key)} ${count}`)
      .join('、');
    fields.push(['任务', tasks.total === 0 ? '暂无' : `${tasks.total} 个（${byStatus}）`]);
    fields.push([
      '收件箱',
      tasks.inbox === 0 ? '无待处理' : `${tasks.inbox} 条待处理（coagent inbox list）`,
    ]);
  }
  if (status.postgres) {
    const pg = status.postgres;
    const detail = pg.container ? `${pg.url}（容器 ${pg.container}，${pg.detail ?? pg.state ?? '状态未知'}）` : pg.url;
    fields.push(['PostgreSQL', detail]);
    if (pg.storage) {
      fields.push([
        '数据位置',
        pg.storage.mode === 'bind' ? pg.storage.source : `Docker 具名卷 ${pg.storage.source}`,
      ]);
    }
  }
  return `CoAgenthub 工作台\n\n守护进程：运行中\n${formatFields(fields)}`;
}

function registerStatusCommand(program: Command): void {
  addScriptOptions(program.command('status'))
    .description('查看工作台摘要（守护未运行时自动拉起）')
    .option('--no-daemon-start', '守护进程未运行时不自动拉起，直接报前置依赖错误')
    .action(async (_options, command: Command) => {
      const out = scriptOptions(command);
      await runCommand(out, async () => {
        await printWorkspaceStatus(out, resolveAutoStart(command));
        return EXIT_OK;
      });
    });
}

async function printWorkspaceStatus(
  out: OutputOptions,
  autoStart: boolean,
): Promise<{
  status: KernelStatus;
  client: ReturnType<typeof createApiClient>;
}> {
  const { client, state } = await connectToKernel(out, autoStart);
  const status = await client.get<KernelStatus>('/api/status');
  printResult(status, () => renderStatus(status, state), out);
  return { status, client };
}

// ---------------------------------------------------------------------------
// 顶层
// ---------------------------------------------------------------------------

export function buildProgram(): Command {
  const program = new Command();

  program
    .name('coagent')
    .description('CoAgenthub —— 单机、单用户的多 Agent 协作平台')
    .version(VERSION, '-v, --version', '输出版本号')
    .helpOption('-h, --help', '显示帮助')
    .addHelpCommand(false)
    .showSuggestionAfterError(false);

  addGlobalProtocolOptions(program);
  program.hook('preAction', (_thisCommand, actionCommand) => {
    validateProtocolOptionScope(actionCommand);
    applyWorkspaceOption(actionCommand);
  });

  registerDaemonCommands(program);
  registerStatusCommand(program);
  registerAgentCommands(program, { connect: connectToKernel });
  registerProjectCommands(program, { connect: connectToKernel });
  registerSpaceCommands(program, { connect: connectToKernel });
  registerTaskCommands(program, { connect: connectToKernel });
  registerTeamCommands(program, { connect: connectToKernel });
  registerEmergencyCommand(program, { connect: connectToKernel });
  registerGuiCommand(program, { connect: connectToKernel });

  /**
   * 裸 `coagent`：工作台摘要（SPEC §13）。
   *
   * SPEC 里裸 coagent 还要接着进一个交互式的 Manager 对话；真正的交互式壳
   * （读一行、发一行、渲染回复）属于 19 号票的 CLI 完整命令面。
   * 这里先把入口指清楚：有没有 Manager、下一步该敲什么命令。
   */
  program.action(async (_options, command: Command) => {
    const out = scriptOptions(command);
    await runCommand(out, async () => {
      // 有残留操作数 = 拼错了子命令。不静默当成参数吞掉（SPEC §13：不静默猜测）。
      // 经 runCommand 抛出而不是直接写 stderr，--json 下才拿得到结构化错误信封。
      // Commander 已经把真正的 option 从 args 中拿走；这里剩下的每一项都是 operand，
      // 包括 `--` 之后形似 option 的字面值。裸命令不接受 operand，不能因为它以 `-`
      // 开头就静默忽略，否则一个拼错参数会继续触发 daemon 自动启动。
      const leftover = command.args;
      if (leftover.length > 0) {
        throw new CoagentError(
          'invalid_request',
          `未知命令 "${leftover[0]}"。运行 \`coagent --help\` 查看可用命令。`,
          { details: { command: leftover[0] } },
        );
      }
      const { status, client } = await printWorkspaceStatus(
        out,
        resolveAutoStart(command),
      );
      await enterManagerChat({ client, status, output: out });
      return EXIT_OK;
    });
  });

  return program;
}

/**
 * 参数解析失败 / 帮助 / 版本的统一出口。
 *
 * commander 默认给未知命令退出码 1，与"运行时失败"混为一谈；这里改回 2
 * （SPEC §13：用法错误有独立于失败的稳定退出码）。
 */
function exitCodeForCommanderError(error: CommanderError): number {
  if (
    error.code === 'commander.version' ||
    error.code === 'commander.help' ||
    error.code === 'commander.helpDisplayed'
  ) {
    return EXIT_OK;
  }
  return EXIT_USAGE;
}

function enableExitOverride(command: Command): void {
  command.exitOverride();
  for (const child of command.commands) enableExitOverride(child);
}

function requestedOutputOptions(argv: string[]): OutputOptions {
  const optionTerminator = argv.indexOf('--');
  const optionArgv = optionTerminator === -1 ? argv : argv.slice(0, optionTerminator);
  return {
    json: optionArgv.includes('--json'),
    jsonl: optionArgv.includes('--jsonl'),
    quiet: optionArgv.includes('--quiet'),
  };
}

export async function main(argv: string[]): Promise<number> {
  const requestedOutput = requestedOutputOptions(argv);
  if (requestedOutput.json && requestedOutput.jsonl) {
    // 两种机器协议都能消费单行 JSON；在 Commander 解析前拒绝，避免缺参等后续
    // 解析错误抢先，令调用方误以为格式组合有效。
    return reportError(
      new CoagentError('invalid_request', '选项 --json 与 --jsonl 不能同时使用'),
      requestedOutput,
    );
  }

  const program = buildProgram();
  enableExitOverride(program);
  let commanderStderr = '';
  program.configureOutput({
    writeOut: (str) => process.stdout.write(str),
    writeErr: (str) => {
      commanderStderr += str;
    },
  });

  try {
    await program.parseAsync(argv, { from: 'user' });
  } catch (error) {
    if (error instanceof CommanderError) {
      const exitCode = exitCodeForCommanderError(error);
      const out = requestedOutputOptions(argv);
      if (
        exitCode !== EXIT_OK &&
        error.code !== 'commander.conflictingOption' &&
        (out.json || out.jsonl)
      ) {
        const message = (commanderStderr.trim() || error.message).replace(/^error:\s*/i, '');
        return reportError(new CoagentError('invalid_request', message), out);
      }
      if (commanderStderr) process.stderr.write(commanderStderr);
      return exitCode;
    }
    throw error;
  }
  // 命令处理器经 runCommand 把结果写在 process.exitCode 上，这里回收
  return Number(process.exitCode ?? EXIT_OK);
}

/**
 * 只有**被当作入口执行**时才跑，被 import 时不跑。
 *
 * 没有这道判断的话，任何 `import('src/cli/index.ts')` 都会就地执行一次 CLI——
 * 而裸 `coagent` 的默认动作是"打印工作台摘要"，它会**自动拉起用户真实的守护进程**
 * 与真实的 PostgreSQL 容器。测试里 import 它来检查命令树（见
 * test/unit/cli-variadic-options.test.ts）就会碰用户的真实环境，
 * 而 test/helpers/cli-env.ts 的隔离契约完全拦不住这条路——它拦的是子进程的环境变量。
 *
 * 这不是假想：本票收尾时就这么误启过一次本机的真实守护进程。
 *
 * **两边都要先解符号链接再比**。Node 的 ESM 加载器默认解析符号链接，所以
 * `import.meta.url` 恒为真实路径；而 `process.argv[1]` 是命令行给什么就是什么。
 * `npm link`（以及 pnpm 的软链式安装）把 `node_modules/coagenthub` 做成指向源码目录的
 * 链接，于是 npm 生成的 shim 会用链接路径调起本文件——argv[1] 是
 * `C:\…\npm\node_modules\coagenthub\dist\cli\index.js`，`import.meta.url` 却是
 * `D:\Project4work\CoAgenthub\dist\cli\index.js`，两者连盘符都不同，守卫恒假。
 * 症状极隐蔽：**任何命令都静默退出 0，连 `--help` 都不打印一个字**。
 * 2026-08-03 实机验证时撞出——README 里"从源码运行"教的正是 `npm link`，
 * 而测试全部走真实路径调用，一条也复现不了。
 */
const invokedAsEntry = ((): boolean => {
  const entry = process.argv[1];
  if (entry === undefined) return false;
  // realpathSync 会在路径不存在时抛（如 `node --eval`），那种情况下退回原路径比较
  let resolved: string;
  try {
    resolved = realpathSync(entry);
  } catch {
    resolved = entry;
  }
  return pathToFileURL(resolved).href === import.meta.url;
})();

if (invokedAsEntry) {
  main(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code;
    },
    (error) => {
      // 兜底：任何漏网异常也只出中文一行，绝不打堆栈
      process.stderr.write(`错误：${(error as Error)?.message ?? String(error)}\n`);
      process.exitCode = 1;
    },
  );
}
