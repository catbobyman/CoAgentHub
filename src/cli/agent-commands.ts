import path from 'node:path';
import type { Command } from 'commander';
import { CoagentError, EXIT_OK } from '../shared/errors.js';
import { parseTargetRef } from '../shared/ids.js';
import type { KernelEvent } from '../kernel/events/types.js';
import { printProgress, printResult, printStreamItem, runCommand, type OutputOptions } from './output.js';
import {
  addScriptOptions,
  remainingRequestTimeoutMs,
  resolveAutoStart,
  scriptOptions,
} from './options.js';
import { renderAgentDetail, renderAgentTable, renderEventLine, type AgentView } from './agent-render.js';
import { watchEvents, type WatchFilter } from './watch.js';
import type { ApiClient } from './api-client.js';
import type { DaemonState } from '../kernel/daemon-state.js';
import {
  assertAgentRoleOption,
  assertAgentStateOption,
  assertVendorOption,
} from './option-values.js';

/**
 * `coagent agent …` / `say` / `watch` 的命令面（SPEC §13）。
 *
 * 沿用 01 号票的 CLI 纪律：每个命令经 runCommand 包裹、输出一律走 output.ts、
 * 访问内核一律经 api-client。这里不含任何业务逻辑——判断都在内核里，
 * CLI 只做参数解析与渲染。
 */

export interface AgentCommandContext {
  /** 保证守护进程在跑，并给出访问内核的客户端与守护状态。 */
  connect: (
    out: OutputOptions,
    autoStart: boolean,
  ) => Promise<{ client: ApiClient; state: DaemonState }>;
}

interface AgentListResponse {
  agents: AgentView[];
  count: number;
}

interface AgentLogsResponse {
  agentId: string;
  events: KernelEvent[];
  count: number;
}

/**
 * 解析 `agent:<id 或名称>` 目标。
 *
 * 也接受不带前缀的裸名称——`coagent say agent:foo` 与 `coagent agent show foo`
 * 两种写法在同一个 CLI 里共存，强求前缀只会让人反复试错。
 * 但**前缀写错了必须报错**（如 `task:foo` 传给 say agent 的位置），
 * 那是拼错而不是简写，静默当成名称会让人以为消息发出去了。
 */
export function resolveAgentRef(raw: string): string {
  if (!raw.includes(':')) return raw;
  const target = parseTargetRef(raw);
  if (target.type !== 'agent') {
    throw new CoagentError(
      'invalid_request',
      `这里只接受 agent 目标，实得 "${raw}"。`,
      { details: { ref: raw, type: target.type } },
    );
  }
  return target.id;
}

type SayTarget = { type: 'agent' | 'task' | 'conversation' | 'team'; id: string };

/** `say` 的目标类型是纯语法，可在任何守护进程探测之前确定。 */
export function resolveSayTarget(raw: string): SayTarget {
  if (!raw.includes(':')) return { type: 'agent', id: raw };
  const target = parseTargetRef(raw);
  if (
    target.type !== 'agent' &&
    target.type !== 'task' &&
    target.type !== 'conversation' &&
    target.type !== 'team'
  ) {
    throw new CoagentError(
      'invalid_request',
      `say 只接受 agent、task、conversation 或 team 目标，实得 "${raw}"。`,
      { details: { ref: raw, type: target.type } },
    );
  }
  return { type: target.type, id: target.id };
}

/** 经 Agent 详情端点把 id/名称便利别名收敛成规范 id，供筛选条件复用。 */
export async function resolveAgentId(client: ApiClient, raw: string): Promise<string> {
  const agent = await client.get<{ id: string }>(
    `/api/agents/${encodeURIComponent(resolveAgentRef(raw))}`,
  );
  return agent.id;
}

/**
 * `coagent watch` 支持的目标类型。
 *
 * `project` 由 08 号票加入：项目活动流本来就是同一条事件流按 project_id 的投影
 * （SPEC §7），少了它人就只能一个任务一个任务地旁听，看不到项目全貌。
 *
 * `team` 由 06 号票加入，同款理由——SPEC §7 的会话组织是"人机频道 / **每团队频道** /
 * 任务线程"三条，而团队频道恰恰是三层协调唯一能一眼看全的视图：Manager 派给
 * Leader、Leader 派给两个 Worker、逐个验收、总产出交回，全部带着同一个 team_id。
 * 内核侧本来就齐了（事件带 team_id、`GET /api/events?teamId=`、WS 过滤器都在），
 * 缺的只是人的入口——缺着的症状是"平台说有团队频道，人却没有任何办法看它"。
 */
const WATCHABLE = ['agent', 'task', 'conversation', 'project', 'team'] as const;
type WatchableType = (typeof WATCHABLE)[number];

/**
 * 解析 `coagent watch <目标>`。
 *
 * 不带前缀的裸名按 agent 处理（沿用 02 号票的便利别名约定）；带了前缀就必须是
 * 支持的类型，**写错前缀一律报错**——静默当成别的东西会让人对着一条永远不来
 * 事件的流干等。
 */
export function resolveWatchTarget(raw: string): { type: WatchableType; id: string } {
  if (!raw.includes(':')) return { type: 'agent', id: raw };
  const target = parseTargetRef(raw);
  if (!(WATCHABLE as readonly string[]).includes(target.type)) {
    throw new CoagentError(
      'invalid_request',
      `暂不支持旁听 ${target.type} 目标。当前可用：${WATCHABLE.map((t) => `${t}:<id>`).join(' / ')}。`,
      { details: { ref: raw, type: target.type } },
    );
  }
  return { type: target.type as WatchableType, id: target.id };
}

function encodeRef(ref: string): string {
  return encodeURIComponent(ref);
}

/**
 * 把目标解析成订阅过滤器，顺带确认它真的存在。
 *
 * 过滤器就是 SPEC §7 的投影维度——`watch task:<id>` 与 GUI 的 A 型时间流用的是
 * 同一个字段过滤同一条流，不是另一份日志。
 */
async function describeWatchTarget(
  client: ApiClient,
  target: { type: WatchableType; id: string },
): Promise<{ filter: WatchFilter; label: string }> {
  switch (target.type) {
    case 'agent': {
      const agent = await client.get<AgentView>(`/api/agents/${encodeRef(target.id)}`);
      return { filter: { agentId: agent.id }, label: `agent:${agent.name}` };
    }
    case 'task': {
      const task = await client.get<{ id: string; title: string }>(
        `/api/tasks/${encodeRef(target.id)}`,
      );
      return { filter: { taskId: task.id }, label: `task:${task.id}（${task.title}）` };
    }
    case 'conversation': {
      const conversation = await client.get<{ id: string; title: string }>(
        `/api/conversations/${encodeRef(target.id)}`,
      );
      return {
        filter: { conversationId: conversation.id },
        label: `conversation:${conversation.id}（${conversation.title}）`,
      };
    }
    case 'project': {
      // 项目活动流 = 同一条事件流按 project_id 的投影（SPEC §7）：
      // 这里旁听到的与 `coagent project show` 的「最近活动」是同一批行
      const project = await client.get<{ id: string; name: string }>(
        `/api/projects/${encodeRef(target.id)}`,
      );
      return { filter: { projectId: project.id }, label: `project:${project.id}（${project.name}）` };
    }
    case 'team': {
      // 团队频道 = 同一条事件流按 team_id 的投影（SPEC §7）。**过滤值是团队名**，
      // 不是某个 tem_ 前缀的 id：团队是文件资产，目录名就是它的主键，
      // events.team_id 与 tasks.team_id 存的一直都是这个名字。
      // 先打一次 REST 是为了"团队不存在时立刻报 not_found"，而不是让人对着一条
      // 永远不来事件的流干等——与另外四档同一条纪律。
      const team = await client.get<{ name: string; title: string }>(
        `/api/teams/${encodeRef(target.id)}`,
      );
      return { filter: { teamId: team.name }, label: `team:${team.name}（${team.title}）` };
    }
  }
}

export function registerAgentCommands(program: Command, ctx: AgentCommandContext): void {
  const { connect } = ctx;

  // -------------------------------------------------------------------------
  // manager（SPEC §5：Workspace 单例）
  // -------------------------------------------------------------------------

  const manager = program
    .command('manager')
    .description('Manager：Workspace 单例，人机频道的对面（status / init）');

  addScriptOptions(manager.command('status', { isDefault: true }))
    .description('查看 Manager 是否就绪')
    .action(async (_options, command: Command) => {
      const out = scriptOptions(command);
      await runCommand(out, async () => {
        const { client } = await connect(out, resolveAutoStart(command));
        const found = await client.get<AgentView>('/api/manager');
        printResult(
          found,
          () =>
            `Manager 已就绪。\n${renderAgentDetail(found)}\n\n` +
            `派活给它：coagent do "…"\n` +
            `直接跟它说话：coagent say agent:${found.name} "…"`,
          out,
        );
        return EXIT_OK;
      });
    });

  addScriptOptions(manager.command('init'))
    .description('创建 Manager（幂等：已存在就原样返回，不改它的配置）')
    .option(
      '--vendor <厂商>',
      'CLI 厂商：claude-code / codex / kimi；默认 claude-code（唯一支持审批回调的）',
    )
    .option('--cwd <目录>', '工作目录；默认 ~/.coagenthub/manager')
    .option('--model <模型>', '指定模型，默认用 CLI 自己的默认')
    .option('--prompt <提示词>', '身份提示词，追加在平台协议层之后')
    .option('--no-start', '只登记不拉起进程（建成休眠态，来消息时再唤醒）')
    .action(async (_options, command: Command) => {
      const out = scriptOptions(command);
      await runCommand(out, async () => {
        const opts = command.opts();
        const vendor = assertVendorOption(opts.vendor);
        const { client } = await connect(out, resolveAutoStart(command));
        printProgress('正在准备 Manager…', out);
        const created = await client.post<AgentView & { created: boolean }>('/api/manager', {
          ...(vendor !== undefined ? { vendor } : {}),
          ...(opts.cwd ? { cwd: path.resolve(String(opts.cwd)) } : {}),
          ...(opts.model ? { model: String(opts.model) } : {}),
          ...(opts.prompt ? { systemPrompt: String(opts.prompt) } : {}),
          ...(opts.start === false ? { autoStart: false } : {}),
        });
        printResult(
          created,
          () =>
            `${created.created ? 'Manager 已创建' : 'Manager 早已存在（幂等返回）'}。\n` +
            `${renderAgentDetail(created)}\n\n` +
            `现在 \`coagent do "…"\` 会先交给它澄清需求，开始执行时才物化任务。`,
          out,
        );
        return EXIT_OK;
      });
    });

  const agent = program
    .command('agent')
    .description('Agent 管理（create / list / show / logs / sleep / wake / disable / enable）');

  addScriptOptions(agent.command('create'))
    .description('注册一个 CLI Agent 并拉起进程')
    .argument('<名称>', '便利别名，可用于 `coagent say agent:<名称>`')
    .option('--vendor <厂商>', 'CLI 厂商：claude-code / codex / kimi', 'claude-code')
    .option('--cwd <目录>', 'Agent 的工作目录；会话按此目录作用域，resume 必回这里', '.')
    .option('--role <角色>', 'manager / leader / worker', 'worker')
    .option('--model <模型>', '指定模型，默认用 CLI 自己的默认')
    .option('--prompt <提示词>', '追加到 CLI 默认系统提示词之后的身份提示词')
    .option('--no-start', '只登记不拉起进程（建成休眠态，来消息时再唤醒）')
    .action(async (name: string, _options, command: Command) => {
      const out = scriptOptions(command);
      await runCommand(out, async () => {
        const opts = command.opts();
        const vendor = assertVendorOption(opts.vendor);
        const role = assertAgentRoleOption(opts.role);
        const { client } = await connect(out, resolveAutoStart(command));
        printProgress(`正在拉起 ${vendor} Agent「${name}」…`, out);

        const created = await client.post<AgentView>('/api/agents', {
          name,
          vendor,
          // 相对路径在这里就地解析成绝对路径：cwd 要落库供日后 resume 用
          // （SPEC §2 约束 4），存相对路径的话内核换个工作目录就找不着了。
          cwd: path.resolve(String(opts.cwd)),
          role,
          ...(opts.model ? { model: opts.model } : {}),
          ...(opts.prompt ? { systemPrompt: opts.prompt } : {}),
          autoStart: opts.start !== false,
        });

        printResult(
          created,
          () =>
            `Agent 已创建。\n${renderAgentDetail(created)}\n\n` +
            `跟它说话：coagent say agent:${created.name} "..."\n` +
            `旁听它干活：coagent watch agent:${created.name}`,
          out,
        );
        return EXIT_OK;
      });
    });

  addScriptOptions(agent.command('list'))
    .description('列出全部 Agent')
    .option('--state <状态>', '按状态过滤：active / sleeping / disabled / error')
    .option('--role <角色>', '按角色过滤：manager / leader / worker')
    .option('--vendor <厂商>', '按 CLI 厂商过滤')
    .action(async (_options, command: Command) => {
      const out = scriptOptions(command);
      await runCommand(out, async () => {
        const opts = command.opts();
        const state = assertAgentStateOption(opts.state);
        const role = assertAgentRoleOption(opts.role);
        const vendor = assertVendorOption(opts.vendor);
        const { client } = await connect(out, resolveAutoStart(command));
        const params = new URLSearchParams();
        if (state !== undefined) params.set('state', state);
        if (role !== undefined) params.set('role', role);
        if (vendor !== undefined) params.set('vendor', vendor);
        const query = params.toString();
        const body = await client.get<AgentListResponse>(`/api/agents${query ? `?${query}` : ''}`);
        printResult(body, () => renderAgentTable(body.agents), out);
        return EXIT_OK;
      });
    });

  addScriptOptions(agent.command('show'))
    .description('查看单个 Agent 的详情')
    .argument('<Agent>', 'id 或名称')
    .action(async (ref: string, _options, command: Command) => {
      const out = scriptOptions(command);
      await runCommand(out, async () => {
        const agentRef = resolveAgentRef(ref);
        const { client } = await connect(out, resolveAutoStart(command));
        const found = await client.get<AgentView>(`/api/agents/${encodeRef(agentRef)}`);
        printResult(found, () => renderAgentDetail(found), out);
        return EXIT_OK;
      });
    });

  addScriptOptions(agent.command('logs'))
    .description('输出该 Agent 的事件流历史')
    .argument('<Agent>', 'id 或名称')
    .option('-n, --lines <条数>', '最多输出多少条事件', '50')
    .action(async (ref: string, _options, command: Command) => {
      const out = scriptOptions(command);
      await runCommand(out, async () => {
        const limit = Number(command.opts().lines);
        if (!Number.isInteger(limit) || limit < 1) {
          throw new CoagentError('invalid_request', `--lines 必须是正整数，实得 "${command.opts().lines}"`);
        }
        const agentRef = resolveAgentRef(ref);
        const { client } = await connect(out, resolveAutoStart(command));
        const body = await client.get<AgentLogsResponse>(
          `/api/agents/${encodeRef(agentRef)}/logs?limit=${limit}&order=desc`,
        );
        // 服务端按 desc 取最近 N 条，展示时翻回时间顺序（和 `daemon logs` 一样从旧到新读）
        const events = [...body.events].reverse();
        printResult(
          { ...body, events },
          () =>
            events.length === 0
              ? '该 Agent 还没有事件。'
              : events.map(renderEventLine).join('\n'),
          { ...out, quiet: false },
        );
        return EXIT_OK;
      });
    });

  addScriptOptions(agent.command('sleep'))
    .description('优雅休眠：停掉进程但保留会话，来消息时自动唤醒')
    .argument('<Agent>', 'id 或名称')
    .action(async (ref: string, _options, command: Command) => {
      const out = scriptOptions(command);
      await runCommand(out, async () => {
        const agentRef = resolveAgentRef(ref);
        const { client } = await connect(out, resolveAutoStart(command));
        const updated = await client.post<AgentView>(
          `/api/agents/${encodeRef(agentRef)}/sleep`,
        );
        printResult(updated, () => `Agent「${updated.name}」已休眠，会话已存档，来消息会自动唤醒。`, out);
        return EXIT_OK;
      });
    });

  addScriptOptions(agent.command('wake'))
    .description('唤醒 Agent 并 resume 原会话；异常态的 Agent 也从这里恢复')
    .argument('<Agent>', 'id 或名称')
    .action(async (ref: string, _options, command: Command) => {
      const out = scriptOptions(command);
      await runCommand(out, async () => {
        const agentRef = resolveAgentRef(ref);
        const { client } = await connect(out, resolveAutoStart(command));
        const updated = await client.post<AgentView>(
          `/api/agents/${encodeRef(agentRef)}/wake`,
        );
        printResult(updated, () => `Agent「${updated.name}」已唤醒。\n${renderAgentDetail(updated)}`, out);
        return EXIT_OK;
      });
    });

  addScriptOptions(agent.command('disable'))
    .description('显式停用：停掉进程，且**消息不再唤醒它**（与 sleep 的区别就在这一句）')
    .argument('<Agent>', 'id 或名称')
    .option('--reason <说明>', '为什么停用，会进事件日志')
    .action(async (ref: string, _options, command: Command) => {
      const out = scriptOptions(command);
      await runCommand(out, async () => {
        const opts = command.opts();
        const agentRef = resolveAgentRef(ref);
        const { client } = await connect(out, resolveAutoStart(command));
        const updated = await client.post<AgentView>(
          `/api/agents/${encodeRef(agentRef)}/disable`,
          opts.reason ? { reason: String(opts.reason) } : {},
        );
        printResult(
          updated,
          () =>
            `Agent「${updated.name}」已停用。派单与消息都不会再唤醒它（会当场报错，不会静默排队）。\n` +
            `要让它重新可用：coagent agent enable ${updated.name}`,
          out,
        );
        return EXIT_OK;
      });
    });

  addScriptOptions(agent.command('enable'))
    .description('解除停用。默认落回休眠态，来消息时自动唤醒；--start 立刻拉起进程')
    .argument('<Agent>', 'id 或名称')
    .option('--start', '立刻拉起进程（默认只是解除停用，等消息再唤醒）')
    .action(async (ref: string, _options, command: Command) => {
      const out = scriptOptions(command);
      await runCommand(out, async () => {
        const opts = command.opts();
        const agentRef = resolveAgentRef(ref);
        const { client } = await connect(out, resolveAutoStart(command));
        const updated = await client.post<AgentView>(
          `/api/agents/${encodeRef(agentRef)}/enable`,
          opts.start ? { start: true } : {},
        );
        printResult(
          updated,
          () =>
            `Agent「${updated.name}」已启用（状态 ${updated.state}）。\n` +
            (opts.start
              ? renderAgentDetail(updated)
              : '它现在是休眠态——下一条定向消息会把它唤醒并 resume 回原会话原目录。'),
          out,
        );
        return EXIT_OK;
      });
    });

  // -------------------------------------------------------------------------
  // say / watch
  // -------------------------------------------------------------------------

  addScriptOptions(program.command('say'))
    .description(
      '给目标发一条消息（agent:<id 或名称> / task:<任务 id> / conversation:<会话 id> / team:<团队名>）',
    )
    .argument('<目标>', '形如 agent:worker-1 / task:tsk_042 / conversation:cnv_007 / team:core')
    .argument('<消息>', '消息正文')
    .option('--interrupt', '立即打断当前回合（默认排队，回合结束后注入）；agent 与 task 目标有效')
    .option('--mention <Agent>', '团队频道中定向点名一位成员并唤醒（可用 id 或名称）')
    .option('--coordinator', '团队频道中请该团队的协调者处理')
    .action(async (target: string, text: string, _options, command: Command) => {
      const out = scriptOptions(command);
      await runCommand(out, async () => {
        const opts = command.opts();
        const interrupt = Boolean(opts.interrupt);
        const mentionRaw = opts.mention === undefined ? undefined : String(opts.mention);
        const coordinator = Boolean(opts.coordinator);
        const resolvedTarget = resolveSayTarget(target);
        if (mentionRaw !== undefined && coordinator) {
          throw new CoagentError(
            'invalid_request',
            '--mention 与 --coordinator 是团队频道的两种定向档位，不能同时使用。',
          );
        }
        if (resolvedTarget.type !== 'team' && (mentionRaw !== undefined || coordinator)) {
          throw new CoagentError(
            'invalid_request',
            '--mention 与 --coordinator 只对 team:<团队名> 目标有效，不会对其他目标静默忽略。',
          );
        }
        if (resolvedTarget.type === 'team' && interrupt) {
          throw new CoagentError(
            'invalid_request',
            '--interrupt 对团队频道无效：频道没有“当前回合”。' +
              '请用默认发布档、--mention <Agent> 或 --coordinator。',
          );
        }
        if (resolvedTarget.type === 'conversation' && interrupt) {
          throw new CoagentError(
            'invalid_request',
            '--interrupt 对会话目标无效：人机频道是"说了等回"的形态，' +
              '打断一个正在组织回答的 Manager 没有意义。' +
              '要打断某个正在干活的 Agent，用 `coagent say agent:<名称> "…" --interrupt`；' +
              '要打断一件事上的所有人，用 `coagent say task:<任务 id> "…" --interrupt`。',
          );
        }
        // mention 也是纯本地目标语法；前缀写错不值得启动或探测守护进程。
        const mention = mentionRaw === undefined ? undefined : resolveAgentRef(mentionRaw);
        const { client } = await connect(out, resolveAutoStart(command));

        if (resolvedTarget.type === 'team') {
          const result = await client.post<{
            team: string;
            eventId: string;
            mode: 'publish' | 'mention' | 'coordinator';
            deliveredTo: string[];
            undelivered: Array<{ agentId: string; reason: string }>;
            recipient?: string;
            resolution?: 'team_leader' | 'team_has_no_leader_fallback_manager';
          }>(`/api/teams/${encodeRef(resolvedTarget.id)}/messages`, {
            text,
            ...(mention !== undefined ? { mention } : {}),
            ...(coordinator ? { coordinator: true } : {}),
          });
          printResult(
            result,
            () => {
              const lines = [`消息已发布到团队 ${result.team} 频道。`];
              if (result.mode === 'publish') {
                lines.push('发布档不会投递或唤醒任何 Agent。');
              } else if (result.deliveredTo.length > 0) {
                if (result.mode === 'coordinator') {
                  lines.push(
                    `已请协调者 ${result.recipient ?? result.deliveredTo[0]} 处理。` +
                      (result.resolution ? `解析依据：${result.resolution}。` : ''),
                  );
                } else {
                  lines.push(`已定向投递并唤醒：${result.deliveredTo.join('、')}。`);
                }
              } else {
                lines.push('本条未能唤醒目标 Agent。');
              }
              for (const failed of result.undelivered) {
                lines.push(`⚠ ${failed.agentId} 没收到：${failed.reason}`);
              }
              lines.push(`继续查看频道：coagent watch team:${result.team}`);
              return lines.join('\n');
            },
            out,
          );
          return EXIT_OK;
        }

        /**
         * 人往**任务线程**插话（15 号票；SPEC §7 人类介入原语之首）。
         *
         * 与 `say agent:` 的区别不是"少打一个字"：这条消息进任务线程，
         * 线程上的**每一位**（派单方 + 承接方）都收得到。只对承接方说的话，
         * 派单方会拿着旧的验收标准去验收，而它完全不知道标准变过。
         *
         * 21 号票的设计文档 §6.2 记着一条缺口：v1 没有任何 CLI/REST 能让人往任务
         * 线程发消息，于是"人发起消息重开因果链"那条内核能力在产品面上没有落点。
         * 这个分支就是那个落点。
         */
        if (resolvedTarget.type === 'task') {
          const taskId = resolvedTarget.id;
          const result = await client.post<{
            taskId: string;
            deliveredTo: string[];
            undelivered: Array<{ agentId: string; reason: string }>;
            interrupt: boolean;
          }>(`/api/tasks/${encodeRef(taskId)}/messages`, {
            text,
            ...(interrupt ? { interrupt: true } : {}),
          });
          printResult(
            result,
            () => {
              const lines: string[] = [];
              lines.push(
                result.deliveredTo.length === 0
                  ? `消息已记进任务 ${result.taskId} 的线程，但这条线程上没有在线的 Agent 成员。`
                  : `消息已投给任务 ${result.taskId} 线程上的 ${result.deliveredTo.length} 个 Agent` +
                    `（${result.deliveredTo.join('、')}）。`,
              );
              if (result.interrupt) {
                lines.push('已**打断**它们当前的回合——被打断的那一步没有做完，消息里已经如实告知。');
              } else {
                lines.push('按排队语义投递：正在跑回合的成员会在这一回合结束后收到（要立即打断加 --interrupt）。');
              }
              // 没投出去的必须逐条说：它与"投出去了还没回"在任何视图里长得一模一样
              for (const failed of result.undelivered) {
                lines.push(`⚠ ${failed.agentId} 没收到：${failed.reason}`);
              }
              lines.push(`看它们怎么回：coagent watch task:${result.taskId}`);
              return lines.join('\n');
            },
            out,
          );
          return EXIT_OK;
        }

        // 人机频道（SPEC §4）：说给会话，由内核转投给线程上的 Agent 参与者。
        // 与 `say agent:` 的区别不只是投给谁——会话消息会留在人机频道的时间流里，
        // 而直接投给 Agent 的消息只属于那个 Agent 的流。
        if (resolvedTarget.type === 'conversation') {
          const conversationId = resolvedTarget.id;
          const result = await client.post<{ conversationId: string; deliveredTo: string[] }>(
            `/api/conversations/${encodeRef(conversationId)}/messages`,
            { text },
          );
          printResult(
            result,
            () =>
              result.deliveredTo.length === 0
                ? `消息已记进会话 ${result.conversationId}，但这条会话上没有 Agent 参与者，没人会回。`
                : `消息已投给会话 ${result.conversationId} 上的 ${result.deliveredTo.length} 个 Agent。\n` +
                  `看它怎么回：coagent watch conversation:${result.conversationId}`,
            out,
          );
          return EXIT_OK;
        }

        const result = await client.post<{ agentId: string; state: string }>(
          `/api/agents/${encodeRef(resolvedTarget.id)}/messages`,
          { text, ...(interrupt ? { interrupt: true } : {}) },
        );
        printResult(
          result,
          () => `消息已投递给 ${target}。用 \`coagent watch ${target}\` 看它怎么回。`,
          out,
        );
        return EXIT_OK;
      });
    });

  addScriptOptions(program.command('watch'))
    .description('实时旁听目标的事件流（Ctrl-C 结束）')
    .argument(
      '<目标>',
      '形如 agent:worker-1 / task:tsk_042 / conversation:cnv_007 / project:prj_003 / team:core-team',
    )
    .option('--since <游标>', '从该 seq 之后补投历史；给 0 则从头看起')
    .option('--max-events <条数>', '收满这么多条就退出，便于脚本化')
    .option('--timeout <秒>', '最多监听这么久后退出')
    .action(async (target: string, _options, command: Command) => {
      const out = scriptOptions(command);
      // watch 的 --json 与 --jsonl 都是逐条流协议；事件已经逐条压成单行，
      // 收尾错误也必须沿用同一 framing，不能突然切回 pretty JSON 多行对象。
      const streamErrorOut: OutputOptions = out.json
        ? { ...out, json: false, jsonl: true }
        : out;
      await runCommand(streamErrorOut, async () => {
        const opts = command.optsWithGlobals();
        const watched = resolveWatchTarget(target);
        const since = opts.since === undefined ? undefined : Number(opts.since);
        if (since !== undefined && (!Number.isInteger(since) || since < 0)) {
          throw new CoagentError('invalid_request', `--since 必须是非负整数，实得 "${opts.since}"`);
        }
        const maxEvents = opts.maxEvents === undefined ? undefined : Number(opts.maxEvents);
        if (maxEvents !== undefined && (!Number.isInteger(maxEvents) || maxEvents < 1)) {
          throw new CoagentError('invalid_request', `--max-events 必须是正整数，实得 "${opts.maxEvents}"`);
        }
        // 上述目标与数值参数都是纯本地语法；通过后才值得探测/自动拉起守护进程。
        const { client, state } = await connect(out, resolveAutoStart(command));
        // 对象不存在时应当立刻报 not_found（退出码 3），而不是订阅一条永远不来事件的流。
        const { filter, label } = await describeWatchTarget(client, watched);
        const timeoutMs = remainingRequestTimeoutMs(out);

        printProgress(`正在监听 ${label} 的事件流，Ctrl-C 结束…`, out);

        const controller = new AbortController();
        const onSigint = (): void => controller.abort();
        process.once('SIGINT', onSigint);

        try {
          await watchEvents({
            state,
            // WS 面与 REST 同源同鉴权（23 号票）：令牌从客户端对象取，不再读一遍文件
            token: client.kernelToken,
            filter,
            since,
            maxEvents,
            ...(timeoutMs !== undefined ? { timeoutMs } : {}),
            signal: controller.signal,
            onEvent: (event) => {
              // 事件是"结果"，走 stdout（SPEC §13），这样 `coagent watch … --jsonl | jq` 成立
              printStreamItem(event, () => renderEventLine(event), out);
            },
          });
        } finally {
          process.removeListener('SIGINT', onSigint);
        }
        return EXIT_OK;
      });
    });
}
