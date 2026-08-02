import type { Command } from 'commander';
import { CoagentError, EXIT_OK, EXIT_REJECTED } from '../shared/errors.js';
import { parseTargetRef } from '../shared/ids.js';
import { printProgress, printResult, runCommand, type OutputOptions } from './output.js';
import {
  addScriptOptions,
  hasExplicitOption,
  requestDeadlineAt,
  requestTimeoutMs,
  resolveAutoStart,
  scriptOptions,
} from './options.js';
import {
  renderInboxDetail,
  renderInboxTable,
  renderTaskDetail,
  renderTaskTable,
  resultStatusLabel,
  taskStatusLabel,
  taskWaitTimeoutMessage,
  type InboxItemView,
  type TaskView,
} from './task-render.js';
import { resolveProjectId, resolveProjectRef } from './project-commands.js';
import { resolveTeamRef } from './team-commands.js';
import { resolveAgentId, resolveAgentRef } from './agent-commands.js';
import { isSettledStatus } from '../kernel/tasks/state-machine.js';
import { CONVERSATION_EVENT_TYPES } from '../kernel/tasks/events.js';
import { APPROVAL_EVENT_TYPES } from '../kernel/approvals/service.js';
import type { ApiClient } from './api-client.js';
import type { DaemonState } from '../kernel/daemon-state.js';
import {
  ACTOR_HUMAN,
  actorForAgent,
  agentIdOfActor,
  type KernelEvent,
} from '../kernel/events/types.js';
import { assertTaskOrderOption, assertTaskStatusOption, readableCwdRealpath } from './option-values.js';

/**
 * `--wait` 停下来之后，人该做什么。
 *
 * "已提交"有两种完全不同的含义，必须分开说：派单方是 Agent 时它正在验收，
 * 人什么都不用做；没有派单方 Agent 时那就是在等人。混成一句话会让人
 * 要么白等，要么以为自己该去点什么。
 */
function nextStepHint(task: TaskView): string {
  if (task.status !== 'submitted') return `查看：coagent watch task:${task.id} --since 0`;
  if (agentIdOfActor(task.delegatedBy) !== null) {
    return `派单方正在验收，不用你操作。旁听：coagent watch task:${task.id} --since 0`;
  }
  return task.requiresHumanAcceptance
    ? `等你验收：coagent inbox approve task:${task.id}`
    : `查看：coagent watch task:${task.id} --since 0`;
}

/** `--wait` 结束时那句话里的动词。 */
function settledLabel(status: string): string {
  switch (status) {
    case 'blocked':
      return '阻塞';
    case 'completed':
      return '完成';
    case 'cancelled':
      return '撤单';
    case 'paused':
      return '暂停';
    default:
      return '提交';
  }
}

/**
 * `coagent do` 与 `coagent inbox …`（SPEC §13）。
 *
 * 沿用 01/02 号票的 CLI 纪律：命令经 runCommand 包裹、输出走 output.ts、
 * 访问内核走 api-client。**这里没有任何业务判断**——派给谁、能不能验收、
 * 状态怎么迁移全在内核，CLI 只解析参数与渲染。
 */

export interface TaskCommandContext {
  connect: (
    out: OutputOptions,
    autoStart: boolean,
  ) => Promise<{ client: ApiClient; state: DaemonState }>;
}

/**
 * 任务命令接受裸 id 作为便利写法；一旦调用方显式写了 `<type>:<id>`，
 * 类型就必须是 task。把 `agent:w1` 静默当成任务 id 会把用法错误伪装成未找到，
 * 脚本也就无法用 exit 2 / exit 3 区分“命令写错”与“对象已不存在”。
 */
export function resolveTaskRef(raw: string): string {
  if (!raw.includes(':')) return raw;
  const target = parseTargetRef(raw);
  if (target.type !== 'task') {
    throw new CoagentError(
      'invalid_request',
      `这里只接受 task 目标，实得 "${raw}"。`,
      { details: { ref: raw, type: target.type } },
    );
  }
  return target.id;
}

/**
 * Inbox 动作接受条目裸 id，或用 `task:<id>` 让内核查找该任务对应的待办。
 * 显式写了其他对象类型就是本地用法错误，必须在 daemon 探测前拒绝。
 */
function resolveInboxRef(raw: string): string {
  if (!raw.includes(':')) return raw;
  const target = parseTargetRef(raw);
  if (target.type !== 'task') {
    throw new CoagentError(
      'invalid_request',
      `Inbox 条目只接受裸条目 id 或 task 目标，实得 "${raw}"。`,
      { details: { ref: raw, type: target.type } },
    );
  }
  return `task:${target.id}`;
}

/** `task list --delegated-by` 接受 human 或 Agent id/名称；显式错前缀是本地用法错误。 */
function resolveDelegatedByRef(
  raw: string,
): { type: 'human' } | { type: 'agent'; ref: string } {
  const trimmed = raw.trim();
  if (trimmed === ACTOR_HUMAN) return { type: 'human' };
  return { type: 'agent', ref: resolveAgentRef(trimmed) };
}

function taskReviewMode(command: Command): boolean | undefined {
  const raw = command.opts().review;
  if (raw === undefined) return undefined;
  if (raw === 'human') return true;
  if (raw === 'auto') return false;
  throw new CoagentError(
    'invalid_request',
    `--review 只能是 human 或 auto，实得 "${String(raw)}"`,
  );
}

/** `--reason` 是人类措辞，REST/领域层统一存成 note。 */
function taskActionNote(command: Command): string | undefined {
  const opts = command.opts();
  if (opts.note !== undefined && opts.reason !== undefined) {
    throw new CoagentError('invalid_request', '选项 --note 与 --reason 不能同时使用');
  }
  const value = opts.note ?? opts.reason;
  return value === undefined ? undefined : String(value);
}

interface StartWorkResponse {
  conversation: { id: string; title: string };
  /** manager 模式下为 null：任务要等 Manager 判断可以开工才物化（SPEC §4） */
  task: TaskView | null;
  routing: { mode: 'manager' | 'direct'; agentId: string; agentName: string; reason: string };
}

interface ConversationDetail {
  id: string;
  title: string;
  participants: string[];
  links: Array<{ targetType: string; targetId: string }>;
}

interface InboxListResponse {
  items: InboxItemView[];
  count: number;
}

interface TaskListResponse {
  tasks: TaskView[];
  nextCursor: string | null;
}

interface ApprovalRejection {
  outcome: 'rejected';
  itemId: string;
  note: string | null;
  conversationId: string;
}

function approvalRejectionFrom(
  event: KernelEvent,
  conversationId: string,
): ApprovalRejection | null {
  if (
    event.type !== APPROVAL_EVENT_TYPES.decided ||
    event.payload.outcome !== 'rejected'
  ) {
    return null;
  }
  return {
    outcome: 'rejected',
    itemId:
      typeof event.payload.targetEventId === 'string'
        ? event.payload.targetEventId
        : event.id,
    note: typeof event.payload.note === 'string' ? event.payload.note : null,
    conversationId,
  };
}

async function readConversationProgress(
  client: ApiClient,
  conversationId: string,
  since: number,
  out: OutputOptions,
): Promise<{ cursor: number; rejection: ApprovalRejection | null }> {
  const pageSize = 1000;
  let cursor = since;
  for (;;) {
    const pageStart = cursor;
    const thread = await client.get<{ events: KernelEvent[] }>(
      `/api/conversations/${encodeURIComponent(conversationId)}/events?since=${cursor}&limit=${pageSize}`,
    );
    for (const event of thread.events) {
      cursor = Math.max(cursor, event.seq);
      const rejection = approvalRejectionFrom(event, conversationId);
      if (rejection !== null) return { cursor, rejection };
      if (
        event.type === CONVERSATION_EVENT_TYPES.message &&
        agentIdOfActor(event.actor) !== null
      ) {
        printProgress(`Manager：${String(event.payload.text ?? '')}`, out);
      }
    }
    if (thread.events.length < pageSize) return { cursor, rejection: null };
    if (cursor <= pageStart) {
      throw new CoagentError(
        'internal',
        `会话 ${conversationId} 的事件分页没有推进游标，拒绝继续循环`,
        { details: { conversationId, cursor, pageSize } },
      );
    }
  }
}

/**
 * 收件箱 approve/reject 的两种响应形态（15 号票）。
 *
 * 收件箱里有两族条目，同一个动作对它们的含义不同：任务验收条目推的是状态机，
 * 逐操作审批条目放行的是一个**正挂着的操作**。内核用 `kind: 'approval'` 区分，
 * CLI 照着渲染——渲染成同一句话的话，人会以为自己刚验收了一个任务。
 */
interface InboxTaskActionResponse {
  kind?: undefined;
  item: InboxItemView;
  task: TaskView;
}

interface InboxApprovalActionResponse {
  kind: 'approval';
  item: InboxItemView;
  outcome: 'approved' | 'rejected';
  note: string | null;
  /** true = 已经没有在飞的操作在等这个答复（内核重启过，或它早已超时收口） */
  stale: boolean;
  message: string;
}

type InboxActionResponse = InboxTaskActionResponse | InboxApprovalActionResponse;

/** 审批条目与任务条目的公共渲染分叉，approve 与 reject 共用，免得两处措辞分家。 */
function renderInboxAction(result: InboxActionResponse, taskLines: () => string): string {
  if (result.kind === 'approval') {
    return (
      `${result.outcome === 'approved' ? '已放行' : '已拒绝'}：${result.item.title}\n` +
      `  ${result.message}` +
      (result.stale ? '' : `\n  条目 ${result.item.id}`)
    );
  }
  return taskLines();
}


/**
 * 等 Manager 把会话物化成任务（SPEC §4、§14）。
 *
 * 澄清可能要好几个回合，所以这里**同时播报 Manager 的发言**：
 * 只等不播的话，`do --wait` 在 Manager 提问时会表现为长时间无输出后超时，
 * 而人根本不知道对面在等他回答。
 */
async function waitForMaterialization(
  client: ApiClient,
  conversationId: string,
  deadlineAt: number,
  out: OutputOptions,
): Promise<
  | { kind: 'materialized'; task: TaskView }
  | { kind: 'rejected'; rejection: ApprovalRejection }
  | { kind: 'timeout' }
> {
  let cursor = 0;
  for (;;) {
    // 先观察对象状态，再读事件：若拒绝恰好在状态读取前后落库，后一次事件读取
    // 一定能看见它；反过来先读事件再读 settled 状态会在两次请求之间漏掉拒绝。
    const detail = await client.get<ConversationDetail>(
      `/api/conversations/${encodeURIComponent(conversationId)}`,
    );
    const link = detail.links.find((candidate) => candidate.targetType === 'task');
    const progress = await readConversationProgress(
      client,
      conversationId,
      cursor,
      out,
    );
    cursor = progress.cursor;
    if (progress.rejection !== null) {
      return { kind: 'rejected', rejection: progress.rejection };
    }
    if (link) {
      return {
        kind: 'materialized',
        task: await client.get<TaskView>(`/api/tasks/${encodeURIComponent(link.targetId)}`),
      };
    }
    const remaining = deadlineAt - Date.now();
    if (remaining <= 0) return { kind: 'timeout' };
    await new Promise((resolve) => setTimeout(resolve, Math.min(500, remaining)));
  }
}

async function waitForTask(
  client: ApiClient,
  taskId: string,
  conversationId: string,
  deadlineAt: number,
  out: OutputOptions,
): Promise<
  | { kind: 'settled'; task: TaskView }
  | { kind: 'rejected'; rejection: ApprovalRejection }
> {
  let lastStatus = '';
  let cursor = 0;
  for (;;) {
    // 与物化等待同款顺序：先取状态、后把关联事件追到最新，再决定能否成功收口。
    const task = await client.get<TaskView>(`/api/tasks/${encodeURIComponent(taskId)}`);
    const progress = await readConversationProgress(
      client,
      conversationId,
      cursor,
      out,
    );
    cursor = progress.cursor;
    if (progress.rejection !== null) {
      return { kind: 'rejected', rejection: progress.rejection };
    }
    if (task.status !== lastStatus) {
      lastStatus = task.status;
      printProgress(`任务状态：${taskStatusLabel(task.status)}`, out);
    }
    if (isSettledStatus(task.status)) return { kind: 'settled', task };
    const remaining = deadlineAt - Date.now();
    if (remaining <= 0) {
      throw new CoagentError('timeout', taskWaitTimeoutMessage(task), {
        details: { taskId, status: task.status },
      });
    }
    await new Promise((resolve) => setTimeout(resolve, Math.min(500, remaining)));
  }
}

function finishRejected(
  started: StartWorkResponse,
  task: TaskView | null,
  rejection: ApprovalRejection,
  out: OutputOptions,
): number {
  printResult(
    { ...started, task, approval: rejection },
    () =>
      `审批被拒，等待已停止。\n` +
      `  条目 ${rejection.itemId}` +
      (rejection.note ? `\n  理由 ${rejection.note}` : '') +
      `\n\nAgent 仍可在原会话里换一种做法；旁听：` +
      `coagent watch conversation:${rejection.conversationId}`,
    out,
  );
  return EXIT_REJECTED;
}

export function registerTaskCommands(program: Command, ctx: TaskCommandContext): void {
  const { connect } = ctx;

  // -------------------------------------------------------------------------
  // do
  // -------------------------------------------------------------------------

  addScriptOptions(program.command('do'))
    .description('交给团队去做一件事：先建会话，与 Manager 澄清，开始执行时才物化任务')
    .argument('<诉求>', '你要做的事')
    .option('--agent <Agent>', '指定 Worker（id 或名称）；给了就不经 Manager 澄清，直接派给它')
    .option('--title <标题>', '任务标题，默认取诉求首行')
    .option('--project <项目>', '归属项目：项目 id、项目名，或 project:<…>')
    .option('--node <节点>', '对应项目 plan.md 里的节点 id；strict 项目直派时必填')
    .option('--team <团队 id>', '归属团队')
    .option('--direct', '绕过 Manager，由内核直接派给 Worker')
    .option('--review <方式>', '验收方式：human（关单前要你放行）/ auto（派单方验收即关单）')
    .option('--wait', '等到任务提交/阻塞再返回（默认派完就返回）')
    .option('--no-wait', '明确选择派完就返回')
    .option('--detach', '派完就返回（默认行为，写出来是为了脚本可读）')
    .option('--timeout <秒>', '--wait 的等待上限秒数，默认 600')
    .action(async (request: string, _options, command: Command) => {
      const out = scriptOptions(command);
      await runCommand(out, async () => {
        const opts = command.optsWithGlobals();
        const explicitlyWait = hasExplicitOption(command, '--wait');
        const explicitlyNoWait =
          hasExplicitOption(command, '--no-wait') || hasExplicitOption(command, '--detach');
        if (explicitlyWait && explicitlyNoWait) {
          throw new CoagentError(
            'invalid_request',
            '--wait 与 --no-wait/--detach 互斥，只能选择一种等待方式。',
          );
        }
        const wait = opts.wait === true && !opts.detach;
        const waitTimeoutMs = requestTimeoutMs(out) ?? 600_000;
        const commandDeadline = requestDeadlineAt(out);
        const review = opts.review === undefined ? undefined : String(opts.review);
        if (review !== undefined && review !== 'human' && review !== 'auto') {
          throw new CoagentError(
            'invalid_request',
            `--review 只能是 human 或 auto，实得 "${opts.review}"`,
          );
        }

        // 带类型前缀的引用是纯本地语法；拼错类型时不应先探测或拉起 daemon。
        const agentRef =
          opts.agent === undefined ? undefined : resolveAgentRef(String(opts.agent));
        const projectRef =
          opts.project === undefined ? undefined : resolveProjectRef(String(opts.project));
        const teamRef =
          opts.team === undefined ? undefined : resolveTeamRef(String(opts.team));

        const { client } = await connect(out, resolveAutoStart(command));
        const started = await client.post<StartWorkResponse>('/api/work', {
          request,
          // daemon 的 cwd 是它自己的安装/启动目录，不能拿来猜用户当前站在哪个仓库。
          // 现存目录 realpath 后再上送，repos.yaml 的符号链接/大小写别名只在内核收敛一次。
          cwd: readableCwdRealpath(),
          ...(opts.title ? { title: String(opts.title) } : {}),
          ...(agentRef === undefined ? {} : { agent: agentRef }),
          // 前缀在这里剥掉，id 与名称原样透传给内核解析（SPEC §13：名称仅作便利别名）
          ...(projectRef === undefined ? {} : { projectId: projectRef }),
          ...(opts.node === undefined ? {} : { nodeId: String(opts.node) }),
          ...(teamRef === undefined ? {} : { teamId: teamRef }),
          ...(opts.direct ? { direct: true } : {}),
          ...(review !== undefined ? { requiresHumanAcceptance: review === 'human' } : {}),
        });

        // SPEC §13：必须显示路由到哪与原因，不静默猜测
        printProgress(
          started.routing.mode === 'manager'
            ? `路由：交给 Manager ${started.routing.agentName}（${started.routing.reason}）`
            : `路由：派给 ${started.routing.agentName}（${started.routing.reason}）`,
          out,
        );

        if (!wait) {
          printResult(
            started,
            () =>
              started.task === null
                ? `已交给 Manager，等它澄清后才会物化任务。\n` +
                  `  会话 ${started.conversation.id}（${started.conversation.title}）\n\n` +
                  `旁听人机频道：coagent watch conversation:${started.conversation.id} --since 0\n` +
                  `回它的话：coagent say conversation:${started.conversation.id} "…"`
                : `已派单。\n${renderTaskDetail(started.task)}\n\n` +
                  `旁听：coagent watch task:${started.task.id}\n` +
                  `验收：任务提交后进收件箱，用 \`coagent inbox list\` 查看`,
            out,
          );
          return EXIT_OK;
        }

        // 显式 --timeout 从命令 action 开始就是总预算；默认 10 分钟则保持原有
        // “工作已创建后开始等待”的语义。
        const deadline = commandDeadline ?? Date.now() + waitTimeoutMs;
        const waitClient = client.withDeadline(deadline);
        let task = started.task;
        if (task === null) {
          printProgress('等 Manager 澄清并物化任务…', out);
          const materialized = await waitForMaterialization(
            waitClient,
            started.conversation.id,
            deadline,
            out,
          );
          if (materialized.kind === 'rejected') {
            return finishRejected(started, null, materialized.rejection, out);
          }
          if (materialized.kind === 'timeout') {
            throw new CoagentError(
              'timeout',
              `等待 Manager 物化任务超时；它可能正在等你回答澄清问题。` +
                `查看：coagent watch conversation:${started.conversation.id} --since 0`,
              {
                details: {
                  conversationId: started.conversation.id,
                  taskId: null,
                },
              },
            );
          }
          task = materialized.task;
          printProgress(`Manager 已物化任务 ${task.id}（派给 ${task.assigneeAgentId ?? '?'}）`, out);
        }

        const waited = await waitForTask(
          waitClient,
          task.id,
          started.conversation.id,
          deadline,
          out,
        );
        if (waited.kind === 'rejected') {
          return finishRejected(started, task, waited.rejection, out);
        }
        const settled = waited.task;
        printResult(
          { ...started, task: settled },
          () =>
            `任务已${settledLabel(settled.status)}。\n${renderTaskDetail(settled)}\n\n` +
            nextStepHint(settled),
          out,
        );
        return EXIT_OK;
      });
    });

  // -------------------------------------------------------------------------
  // task（确定性控制平面，SPEC §13）
  // -------------------------------------------------------------------------

  const task = program
    .command('task')
    .description('任务的确定性控制平面（list / show / create / assign / reassign / pause / resume / cancel / retry）');

  addScriptOptions(task.command('list', { isDefault: true }))
    .description('列出任务；结果按 keyset 游标分页')
    .option('--status <状态>', '按任务状态过滤')
    .option('--agent <Agent id>', '按执行者 Agent id 过滤')
    .option('--delegated-by <派单方>', '按派单方过滤，如 human / agent:<id>')
    .option('--after <任务>', 'keyset 游标：上一页返回的 task:<id>')
    .option('--order <顺序>', '按 id 排序：asc / desc', 'desc')
    .option('--limit <条数>', '本页最多几条（1-1000）', '50')
    .action(async (_options, command: Command) => {
      const out = scriptOptions(command);
      await runCommand(out, async () => {
        const opts = command.optsWithGlobals();
        const limit = Number(opts.limit);
        if (!Number.isInteger(limit) || limit < 1 || limit > 1000) {
          throw new CoagentError(
            'invalid_request',
            `--limit 必须是 1-1000 的整数，实得 "${opts.limit}"`,
          );
        }
        const status = assertTaskStatusOption(opts.status);
        const order = assertTaskOrderOption(opts.order) ?? 'desc';
        const afterId = opts.after === undefined ? undefined : resolveTaskRef(String(opts.after));
        const agentRef =
          opts.agent === undefined ? undefined : resolveAgentRef(String(opts.agent));
        const projectRef =
          opts.project === undefined ? undefined : resolveProjectRef(String(opts.project));
        const delegatedByRef =
          opts.delegatedBy === undefined
            ? undefined
            : resolveDelegatedByRef(String(opts.delegatedBy));

        const params = new URLSearchParams({ limit: String(limit), order });
        if (status !== undefined) params.set('status', status);
        if (opts.team) params.set('teamId', resolveTeamRef(String(opts.team)));
        if (afterId !== undefined) params.set('afterId', afterId);

        const { client } = await connect(out, resolveAutoStart(command));
        if (agentRef !== undefined) {
          params.set('assigneeAgentId', await resolveAgentId(client, agentRef));
        }
        if (projectRef !== undefined) {
          params.set('projectId', await resolveProjectId(client, projectRef));
        }
        if (delegatedByRef?.type === 'human') {
          params.set('delegatedBy', ACTOR_HUMAN);
        } else if (delegatedByRef?.type === 'agent') {
          params.set(
            'delegatedBy',
            actorForAgent(await resolveAgentId(client, delegatedByRef.ref)),
          );
        }
        const body = await client.get<TaskListResponse>(`/api/tasks?${params.toString()}`);
        printResult(body, () => renderTaskTable(body.tasks, body.nextCursor), out);
        return EXIT_OK;
      });
    });

  addScriptOptions(task.command('show'))
    .description('查看任务详情与任务目录中的 spec / result')
    .argument('<任务>', '任务 id，也接受 task:<任务 id>')
    .action(async (ref: string, _options, command: Command) => {
      const out = scriptOptions(command);
      await runCommand(out, async () => {
        const taskId = resolveTaskRef(ref);
        const { client } = await connect(out, resolveAutoStart(command));
        const found = await client.get<TaskView>(`/api/tasks/${encodeURIComponent(taskId)}`);
        printResult(found, () => renderTaskDetail(found), out);
        return EXIT_OK;
      });
    });

  addScriptOptions(task.command('create'))
    .description('只建立未指派任务现场；不会启动或投递给 Agent')
    .argument('<标题>', '任务标题')
    .requiredOption('--spec <文本>', '任务需求正文（原样写入 spec.md）')
    .option('--review <方式>', '验收方式：human / auto')
    .action(async (title: string, _options, command: Command) => {
      const out = scriptOptions(command);
      await runCommand(out, async () => {
        const opts = command.optsWithGlobals();
        const spec = String(opts.spec);
        if (title.trim() === '') {
          throw new CoagentError('invalid_request', '任务标题不能为空或只包含空白字符。');
        }
        if (spec.trim() === '') {
          throw new CoagentError('invalid_request', '任务需求正文不能为空或只包含空白字符。');
        }
        const requiresHumanAcceptance = taskReviewMode(command);
        const projectRef =
          opts.project === undefined ? undefined : resolveProjectRef(String(opts.project));
        const teamRef =
          opts.team === undefined ? undefined : resolveTeamRef(String(opts.team));
        const { client } = await connect(out, resolveAutoStart(command));
        const created = await client.post<TaskView>('/api/tasks', {
          title,
          spec,
          ...(projectRef === undefined ? {} : { projectId: projectRef }),
          ...(teamRef === undefined ? {} : { teamId: teamRef }),
          ...(requiresHumanAcceptance !== undefined ? { requiresHumanAcceptance } : {}),
        });
        printResult(
          created,
          () =>
            `已建立待指派任务：${created.title}\n` +
            `  任务 ${created.id} → ${taskStatusLabel(created.status)}\n` +
            `  现场 ${created.dir}\n\n` +
            `下一步：coagent task assign task:${created.id} --agent <Agent 名称>`,
          out,
        );
        return EXIT_OK;
      });
    });

  addScriptOptions(task.command('assign'))
    .description('把 unassigned 任务首次指派给一个 Agent')
    .argument('<任务>', '任务 id，也接受 task:<任务 id>')
    .requiredOption('--agent <Agent>', '执行者 Agent id 或名称')
    .option('--note <说明>', '指派说明，会随完整任务现场投递')
    .option('--reason <理由>', '--note 的人类友好别名')
    .action(async (ref: string, _options, command: Command) => {
      const out = scriptOptions(command);
      await runCommand(out, async () => {
        const note = taskActionNote(command);
        const taskId = resolveTaskRef(ref);
        const assignee = resolveAgentRef(String(command.opts().agent));
        const { client } = await connect(out, resolveAutoStart(command));
        const assigned = await client.post<TaskView>(
          `/api/tasks/${encodeURIComponent(taskId)}/assign`,
          {
            assignee,
            ...(note === undefined ? {} : { note }),
          },
        );
        printResult(
          assigned,
          () =>
            `已指派：${assigned.title}\n` +
            `  任务 ${assigned.id} → ${assigned.assigneeAgentId ?? '（无执行者）'}\n` +
            `  状态 ${taskStatusLabel(assigned.status)}`,
          out,
        );
        return EXIT_OK;
      });
    });

  addScriptOptions(task.command('pause'))
    .description('暂停任务；恢复前 Worker 不再继续推进')
    .argument('<任务>', '任务 id，也接受 task:<任务 id>')
    .option('--note <说明>', '暂停说明，会记进任务线程')
    .option('--reason <理由>', '--note 的人类友好别名')
    .action(async (ref: string, _options, command: Command) => {
      const out = scriptOptions(command);
      await runCommand(out, async () => {
        const note = taskActionNote(command);
        const taskId = resolveTaskRef(ref);
        const { client } = await connect(out, resolveAutoStart(command));
        const paused = await client.post<TaskView>(
          `/api/tasks/${encodeURIComponent(taskId)}/pause`,
          note === undefined ? {} : { note },
        );
        printResult(
          paused,
          () => `已暂停：${paused.title}\n  任务 ${paused.id} → ${taskStatusLabel(paused.status)}`,
          out,
        );
        return EXIT_OK;
      });
    });

  addScriptOptions(task.command('resume'))
    .description('恢复暂停任务，并把完整现场重新投递给 Worker')
    .argument('<任务>', '任务 id，也接受 task:<任务 id>')
    .option('--note <说明>', '恢复说明，会记进任务线程')
    .option('--reason <理由>', '--note 的人类友好别名')
    .action(async (ref: string, _options, command: Command) => {
      const out = scriptOptions(command);
      await runCommand(out, async () => {
        const note = taskActionNote(command);
        const taskId = resolveTaskRef(ref);
        const { client } = await connect(out, resolveAutoStart(command));
        const resumed = await client.post<TaskView>(
          `/api/tasks/${encodeURIComponent(taskId)}/resume`,
          note === undefined ? {} : { note },
        );
        printResult(
          resumed,
          () => `已恢复：${resumed.title}\n  任务 ${resumed.id} → ${taskStatusLabel(resumed.status)}`,
          out,
        );
        return EXIT_OK;
      });
    });

  addScriptOptions(task.command('retry'))
    .description('重试 blocked 任务，并把完整现场重新投递给 Worker')
    .argument('<任务>', '任务 id，也接受 task:<任务 id>')
    .option('--note <说明>', '重试说明，会记进任务线程')
    .option('--reason <理由>', '--note 的人类友好别名')
    .action(async (ref: string, _options, command: Command) => {
      const out = scriptOptions(command);
      await runCommand(out, async () => {
        const note = taskActionNote(command);
        const taskId = resolveTaskRef(ref);
        const { client } = await connect(out, resolveAutoStart(command));
        const retried = await client.post<TaskView>(
          `/api/tasks/${encodeURIComponent(taskId)}/retry`,
          note === undefined ? {} : { note },
        );
        printResult(
          retried,
          () => `已重试：${retried.title}\n  任务 ${retried.id} → ${taskStatusLabel(retried.status)}`,
          out,
        );
        return EXIT_OK;
      });
    });

  addScriptOptions(task.command('reassign'))
    .description('改派任务给另一位 Worker；沿用原任务目录与验收链')
    .argument('<任务>', '任务 id，也接受 task:<任务 id>')
    .requiredOption('--agent <Agent>', '新的执行者 Agent id 或名称')
    .option('--note <说明>', '改派说明，会记进任务线程')
    .option('--reason <理由>', '--note 的人类友好别名')
    .action(async (ref: string, _options, command: Command) => {
      const out = scriptOptions(command);
      await runCommand(out, async () => {
        const note = taskActionNote(command);
        const taskId = resolveTaskRef(ref);
        const assignee = resolveAgentRef(String(command.opts().agent));
        const { client } = await connect(out, resolveAutoStart(command));
        const reassigned = await client.post<TaskView>(
          `/api/tasks/${encodeURIComponent(taskId)}/reassign`,
          {
            assignee,
            ...(note === undefined ? {} : { note }),
          },
        );
        printResult(
          reassigned,
          () =>
            `已改派：${reassigned.title}\n` +
            `  任务 ${reassigned.id} → ${reassigned.assigneeAgentId ?? '（无执行者）'}\n` +
            `  状态 ${taskStatusLabel(reassigned.status)}`,
          out,
        );
        return EXIT_OK;
      });
    });

  addScriptOptions(task.command('cancel'))
    .description('撤销一个任务：进终态并通知执行者停手')
    .argument('<任务>', '任务 id，或 task:<任务 id>')
    .requiredOption('--reason <理由>', '撤单理由（必填：事后只有这句话能解释这活为什么没了）')
    .action(async (ref: string, _options, command: Command) => {
      const out = scriptOptions(command);
      await runCommand(out, async () => {
        const taskId = resolveTaskRef(ref);
        const { client } = await connect(out, resolveAutoStart(command));
        const cancelled = await client.post<TaskView>(
          `/api/tasks/${encodeURIComponent(taskId)}/cancel`,
          { reason: String(command.opts().reason) },
        );
        printResult(
          cancelled,
          () =>
            `已撤单：${cancelled.title}\n` +
            `  任务 ${cancelled.id} → ${taskStatusLabel(cancelled.status)}\n` +
            `  已做出来的东西留在 ${cancelled.dir}`,
          out,
        );
        return EXIT_OK;
      });
    });

  // -------------------------------------------------------------------------
  // inbox
  // -------------------------------------------------------------------------

  const inbox = program
    .command('inbox')
    .description('收件箱：待你处理的事（list / show / approve / reject）');

  addScriptOptions(inbox.command('list', { isDefault: true }))
    .description('列出待处理条目')
    .option('--all', '连已处理的一并列出')
    .action(async (_options, command: Command) => {
      const out = scriptOptions(command);
      await runCommand(out, async () => {
        const { client } = await connect(out, resolveAutoStart(command));
        const query = command.opts().all ? '?includeResolved=true' : '';
        const body = await client.get<InboxListResponse>(`/api/inbox${query}`);
        printResult(body, () => renderInboxTable(body.items), out);
        return EXIT_OK;
      });
    });

  addScriptOptions(inbox.command('show'))
    .description('查看条目详情，含任务与 Worker 提交的结果')
    .argument('<条目>', '条目 id，或 task:<任务 id>')
    .action(async (ref: string, _options, command: Command) => {
      const out = scriptOptions(command);
      await runCommand(out, async () => {
        const inboxRef = resolveInboxRef(ref);
        const { client } = await connect(out, resolveAutoStart(command));
        // 条目 id 与 `task:<任务 id>` 两种写法仍由内核解析（GUI 也走同一条）；
        // CLI 只提前拒绝显然不属于 Inbox 的对象类型。
        const item = await client.get<InboxItemView>(`/api/inbox/${encodeURIComponent(inboxRef)}`);
        printResult(item, () => renderInboxDetail(item), out);
        return EXIT_OK;
      });
    });

  addScriptOptions(inbox.command('approve'))
    .description('放行：任务验收通过，置为已完成')
    .argument('<条目>', '条目 id，或 task:<任务 id>')
    .option('--note <说明>', '验收意见，会记进任务线程')
    .option('--force', '结果不算成功时仍强行放行（默认拒绝）')
    .action(async (ref: string, _options, command: Command) => {
      const out = scriptOptions(command);
      await runCommand(out, async () => {
        const opts = command.opts();
        const inboxRef = resolveInboxRef(ref);
        const { client } = await connect(out, resolveAutoStart(command));
        const result = await client.post<InboxActionResponse>(
          `/api/inbox/${encodeURIComponent(inboxRef)}/approve`,
          {
            ...(opts.note ? { note: String(opts.note) } : {}),
            ...(opts.force ? { force: true } : {}),
          },
        );
        printResult(
          result,
          () =>
            renderInboxAction(
              result,
              () =>
                `已验收通过：${(result as InboxTaskActionResponse).task.title}\n` +
                `  任务 ${(result as InboxTaskActionResponse).task.id} → ${taskStatusLabel((result as InboxTaskActionResponse).task.status)}\n` +
                `  结果 ${(result as InboxTaskActionResponse).task.resultStatus ? resultStatusLabel((result as InboxTaskActionResponse).task.resultStatus!) : '（无）'}\n` +
                `  产出在 ${(result as InboxTaskActionResponse).task.dir}`,
            ),
          out,
        );
        return EXIT_OK;
      });
    });

  addScriptOptions(inbox.command('dismiss'))
    .description('划掉：把内核观察者的提醒标成看过了（只对 notification.observer.* 开放）')
    .argument('<条目>', '条目 id')
    .option('--note <说明>', '划掉的理由，可省')
    .action(async (ref: string, _options, command: Command) => {
      const out = scriptOptions(command);
      await runCommand(out, async () => {
        const opts = command.opts();
        const inboxRef = resolveInboxRef(ref);
        const { client } = await connect(out, resolveAutoStart(command));
        const result = await client.post<{ item: InboxItemView }>(
          `/api/inbox/${encodeURIComponent(inboxRef)}/dismiss`,
          { ...(opts.note ? { note: String(opts.note) } : {}) },
        );
        printResult(result, () => `已划掉：${result.item.title}`, out);
        return EXIT_OK;
      });
    });

  addScriptOptions(inbox.command('reject'))
    .description('打回：待验收的回炉重做，被阻塞的解除阻塞重派；两种都把意见投给 Worker')
    .argument('<条目>', '条目 id，或 task:<任务 id>')
    .requiredOption('--reason <理由>', '打回理由 / 解除阻塞的说明（必填：不说为什么的返工只会原样再来一遍）')
    .action(async (ref: string, _options, command: Command) => {
      const out = scriptOptions(command);
      await runCommand(out, async () => {
        const inboxRef = resolveInboxRef(ref);
        const { client } = await connect(out, resolveAutoStart(command));
        const result = await client.post<InboxActionResponse>(
          `/api/inbox/${encodeURIComponent(inboxRef)}/reject`,
          { reason: String(command.opts().reason) },
        );
        printResult(
          result,
          () =>
            renderInboxAction(
              result,
              () =>
                `已打回重做：${(result as InboxTaskActionResponse).task.title}\n` +
                `  任务 ${(result as InboxTaskActionResponse).task.id} → ${taskStatusLabel((result as InboxTaskActionResponse).task.status)}（第 ${(result as InboxTaskActionResponse).task.revisionCount} 次返工）\n` +
                `  意见已投递给执行者，旁听：coagent watch task:${(result as InboxTaskActionResponse).task.id}`,
            ),
          out,
        );
        return EXIT_OK;
      });
    });
}
