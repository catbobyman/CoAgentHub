import type { Command } from 'commander';
import { CoagentError, EXIT_OK } from '../shared/errors.js';
import { printProgress, printResult, runCommand, type OutputOptions } from './output.js';
import { addScriptOptions, resolveAutoStart, scriptOptions } from './options.js';
import {
  renderInboxDetail,
  renderInboxTable,
  renderTaskDetail,
  resultStatusLabel,
  taskStatusLabel,
  type InboxItemView,
  type TaskView,
} from './task-render.js';
import { isSettledStatus } from '../kernel/tasks/state-machine.js';
import { CONVERSATION_EVENT_TYPES } from '../kernel/tasks/events.js';
import type { ApiClient } from './api-client.js';
import type { DaemonState } from '../kernel/daemon-state.js';
import { agentIdOfActor, type KernelEvent } from '../kernel/events/types.js';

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

interface InboxActionResponse {
  item: InboxItemView;
  task: TaskView;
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
  timeoutMs: number,
  out: OutputOptions,
): Promise<TaskView | null> {
  const deadline = Date.now() + timeoutMs;
  let cursor = 0;
  for (;;) {
    const thread = await client.get<{ events: KernelEvent[] }>(
      `/api/conversations/${encodeURIComponent(conversationId)}/events?since=${cursor}`,
    );
    for (const event of thread.events) {
      cursor = Math.max(cursor, event.seq);
      if (
        event.type === CONVERSATION_EVENT_TYPES.message &&
        agentIdOfActor(event.actor) !== null
      ) {
        printProgress(`Manager：${String(event.payload.text ?? '')}`, out);
      }
    }

    const detail = await client.get<ConversationDetail>(
      `/api/conversations/${encodeURIComponent(conversationId)}`,
    );
    const link = detail.links.find((l) => l.targetType === 'task');
    if (link) {
      return client.get<TaskView>(`/api/tasks/${encodeURIComponent(link.targetId)}`);
    }
    if (Date.now() >= deadline) return null;
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
}

/**
 * `--wait` 超时时说人话。
 *
 * 早先这里一律写"任务还在跑，继续旁听即可"，而实测最常见的超时形态恰恰**不是**
 * 还在跑：Worker 已经结束回合、只是没 ack / 没 submit（比如它读不到任务目录，
 * 于是回了一句"我被挡住了"就收工）。一句笃定的"还在跑"会把人引去干等，
 * 而真正该看的是那个 Agent 到底说了什么。
 *
 * 所以按状态分开措辞，并且**只陈述已知事实**：状态是什么、下一步该由谁动、
 * 去哪里看证据。平台没有回合级看门狗之前，这条消息就是人唯一的线索。
 */
function timeoutMessage(task: TaskView): string {
  const watch = `\`coagent watch task:${task.id}\``;
  const logs =
    task.assigneeAgentId === null
      ? '`coagent agent logs <Worker 名>`'
      : `\`coagent agent logs ${task.assigneeAgentId}\``;
  const head = `等待任务 ${task.id} 超时（状态仍是 ${taskStatusLabel(task.status)}）。`;

  if (task.status === 'assigned') {
    return (
      `${head}Worker 一直没有调 ack_task 认领。` +
      `它可能仍在思考，也可能这一回合已经结束却没认领（读不到任务目录、工具被拒等）。` +
      `用 ${logs} 看它这一回合到底做了什么，再决定是重派还是修环境。`
    );
  }
  if (task.status === 'in_progress') {
    return `${head}Worker 已接单但还没提交结果。用 ${watch} 继续旁听，或用 ${logs} 看它卡在哪一步。`;
  }
  return `${head}用 ${watch} 继续旁听。`;
}

async function waitForTask(
  client: ApiClient,
  taskId: string,
  timeoutMs: number,
  out: OutputOptions,
): Promise<TaskView> {
  const deadline = Date.now() + timeoutMs;
  let lastStatus = '';
  for (;;) {
    const task = await client.get<TaskView>(`/api/tasks/${encodeURIComponent(taskId)}`);
    if (task.status !== lastStatus) {
      lastStatus = task.status;
      printProgress(`任务状态：${taskStatusLabel(task.status)}`, out);
    }
    if (isSettledStatus(task.status)) return task;
    if (Date.now() >= deadline) {
      throw new CoagentError('timeout', timeoutMessage(task), {
        details: { taskId, status: task.status },
      });
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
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
    .option('--project <项目 id>', '归属项目')
    .option('--team <团队 id>', '归属团队')
    .option('--direct', '绕过 Manager，由内核直接派给 Worker')
    .option('--review <方式>', '验收方式：human（关单前要你放行）/ auto（派单方验收即关单）')
    .option('--wait', '等到任务提交/阻塞再返回（默认派完就返回）')
    .option('--detach', '派完就返回（默认行为，写出来是为了脚本可读）')
    .option('--timeout <秒>', '--wait 的等待上限秒数，默认 600')
    .action(async (request: string, _options, command: Command) => {
      const out = scriptOptions(command);
      await runCommand(out, async () => {
        const opts = command.opts();
        if (opts.wait && opts.detach) {
          throw new CoagentError('invalid_request', '--wait 与 --detach 互斥，只能给一个。');
        }
        const timeoutSec = opts.timeout === undefined ? 600 : Number(opts.timeout);
        if (!Number.isFinite(timeoutSec) || timeoutSec <= 0) {
          throw new CoagentError('invalid_request', `--timeout 必须是正数秒数，实得 "${opts.timeout}"`);
        }
        const review = opts.review === undefined ? undefined : String(opts.review);
        if (review !== undefined && review !== 'human' && review !== 'auto') {
          throw new CoagentError(
            'invalid_request',
            `--review 只能是 human 或 auto，实得 "${opts.review}"`,
          );
        }

        const { client } = await connect(out, resolveAutoStart(command));
        const started = await client.post<StartWorkResponse>('/api/work', {
          request,
          ...(opts.title ? { title: String(opts.title) } : {}),
          ...(opts.agent ? { agent: String(opts.agent) } : {}),
          ...(opts.project ? { projectId: String(opts.project) } : {}),
          ...(opts.team ? { teamId: String(opts.team) } : {}),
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

        if (!opts.wait) {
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

        const deadline = Date.now() + timeoutSec * 1000;
        let task = started.task;
        if (task === null) {
          printProgress('等 Manager 澄清并物化任务…', out);
          task = await waitForMaterialization(
            client,
            started.conversation.id,
            timeoutSec * 1000,
            out,
          );
          if (task === null) {
            // 不当成失败：Manager 很可能正在等人回答澄清问题，那是**正常**的中间态。
            // 报超时错误会让脚本以为出了故障，也会掩盖"该你说话了"这件事。
            printResult(
              started,
              () =>
                `Manager 还没有物化任务（多半在等你回答）。\n` +
                `  会话 ${started.conversation.id}\n\n` +
                `看它说了什么：coagent watch conversation:${started.conversation.id} --since 0\n` +
                `回它的话：coagent say conversation:${started.conversation.id} "…"`,
              out,
            );
            return EXIT_OK;
          }
          printProgress(`Manager 已物化任务 ${task.id}（派给 ${task.assigneeAgentId ?? '?'}）`, out);
        }

        const settled = await waitForTask(client, task.id, Math.max(deadline - Date.now(), 1), out);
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
    .description('任务的确定性控制平面（当前：cancel；19 号票补全其余子命令）');

  addScriptOptions(task.command('cancel'))
    .description('撤销一个任务：进终态并通知执行者停手')
    .argument('<任务>', '任务 id，或 task:<任务 id>')
    .requiredOption('--reason <理由>', '撤单理由（必填：事后只有这句话能解释这活为什么没了）')
    .action(async (ref: string, _options, command: Command) => {
      const out = scriptOptions(command);
      await runCommand(out, async () => {
        const { client } = await connect(out, resolveAutoStart(command));
        const taskId = ref.startsWith('task:') ? ref.slice('task:'.length) : ref;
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
        const { client } = await connect(out, resolveAutoStart(command));
        // 条目 id 与 `task:<任务 id>` 两种写法都由内核解析（GUI 也走同一条），
        // CLI 只负责原样透传
        const item = await client.get<InboxItemView>(`/api/inbox/${encodeURIComponent(ref)}`);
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
        const { client } = await connect(out, resolveAutoStart(command));
        const result = await client.post<InboxActionResponse>(
          `/api/inbox/${encodeURIComponent(ref)}/approve`,
          {
            ...(opts.note ? { note: String(opts.note) } : {}),
            ...(opts.force ? { force: true } : {}),
          },
        );
        printResult(
          result,
          () =>
            `已验收通过：${result.task.title}\n` +
            `  任务 ${result.task.id} → ${taskStatusLabel(result.task.status)}\n` +
            `  结果 ${result.task.resultStatus ? resultStatusLabel(result.task.resultStatus) : '（无）'}\n` +
            `  产出在 ${result.task.dir}`,
          out,
        );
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
        const { client } = await connect(out, resolveAutoStart(command));
        const result = await client.post<InboxActionResponse>(
          `/api/inbox/${encodeURIComponent(ref)}/reject`,
          { reason: String(command.opts().reason) },
        );
        printResult(
          result,
          () =>
            `已打回重做：${result.task.title}\n` +
            `  任务 ${result.task.id} → ${taskStatusLabel(result.task.status)}（第 ${result.task.revisionCount} 次返工）\n` +
            `  意见已投递给执行者，旁听：coagent watch task:${result.task.id}`,
          out,
        );
        return EXIT_OK;
      });
    });
}
