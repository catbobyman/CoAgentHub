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
import type { ApiClient } from './api-client.js';
import type { DaemonState } from '../kernel/daemon-state.js';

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
  task: TaskView;
  routing: { agentId: string; agentName: string; reason: string };
}

interface InboxListResponse {
  items: InboxItemView[];
  count: number;
}

interface InboxActionResponse {
  item: InboxItemView;
  task: TaskView;
}

/** 等待任务离开"还在干"的状态。`--wait` 与脚本化都靠它。 */
const SETTLED_STATUSES = new Set(['submitted', 'completed', 'blocked']);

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
    if (SETTLED_STATUSES.has(task.status)) return task;
    if (Date.now() >= deadline) {
      throw new CoagentError(
        'timeout',
        `等待任务 ${taskId} 超时（状态仍是 ${task.status}）。任务还在跑，用 \`coagent watch task:${taskId}\` 继续旁听。`,
        { details: { taskId, status: task.status } },
      );
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
}

/**
 * 收件箱目标解析。
 *
 * 既收条目 id（evt_…），也收 `task:<任务 id>` / 裸任务 id —— 用户手上最可能有的
 * 是刚刚 `coagent do` 打出来的那个任务 id，逼他先去 `inbox list` 抄一个条目 id
 * 是纯粹的摩擦。任务形态经一次查询换成条目 id，逻辑仍在内核。
 */
async function resolveInboxItemId(client: ApiClient, ref: string): Promise<string> {
  const trimmed = ref.trim();
  const taskId = trimmed.startsWith('task:')
    ? trimmed.slice('task:'.length)
    : trimmed.startsWith('tsk_')
      ? trimmed
      : null;
  if (taskId === null) return trimmed;

  const body = await client.get<InboxListResponse>('/api/inbox?limit=1000');
  const match = body.items.find((item) => item.taskId === taskId);
  if (match === undefined) {
    throw new CoagentError(
      'not_found',
      `收件箱里没有任务 ${taskId} 的待办条目。它可能已经被处理过了，或者还没提交。` +
        '用 `coagent inbox list` 看看现在有什么。',
      { details: { taskId } },
    );
  }
  return match.id;
}

export function registerTaskCommands(program: Command, ctx: TaskCommandContext): void {
  const { connect } = ctx;

  // -------------------------------------------------------------------------
  // do
  // -------------------------------------------------------------------------

  addScriptOptions(program.command('do'))
    .description('交给团队去做一件事：先建会话，再物化任务并派给 Worker')
    .argument('<诉求>', '你要做的事，会原样成为任务的需求正文')
    .option('--agent <Agent>', '指定 Worker（id 或名称）；不给则由内核路由并说明理由')
    .option('--title <标题>', '任务标题，默认取诉求首行')
    .option('--project <项目 id>', '归属项目')
    .option('--team <团队 id>', '归属团队')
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

        const { client } = await connect(out, resolveAutoStart(command));
        const started = await client.post<StartWorkResponse>('/api/work', {
          request,
          ...(opts.title ? { title: String(opts.title) } : {}),
          ...(opts.agent ? { agent: String(opts.agent) } : {}),
          ...(opts.project ? { projectId: String(opts.project) } : {}),
          ...(opts.team ? { teamId: String(opts.team) } : {}),
        });

        // SPEC §13：必须显示路由到哪与原因，不静默猜测
        printProgress(
          `路由：派给 ${started.routing.agentName}（${started.routing.reason}）`,
          out,
        );

        if (!opts.wait) {
          printResult(
            started,
            () =>
              `已派单。\n${renderTaskDetail(started.task)}\n\n` +
              `旁听：coagent watch task:${started.task.id}\n` +
              `验收：任务提交后进收件箱，用 \`coagent inbox list\` 查看`,
            out,
          );
          return EXIT_OK;
        }

        const settled = await waitForTask(client, started.task.id, timeoutSec * 1000, out);
        printResult(
          { ...started, task: settled },
          () =>
            `任务已${settled.status === 'blocked' ? '阻塞' : '提交'}。\n${renderTaskDetail(settled)}\n\n` +
            (settled.status === 'submitted' && settled.requiresHumanAcceptance
              ? `等你验收：coagent inbox approve task:${settled.id}`
              : `查看：coagent watch task:${settled.id} --since 0`),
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
        const itemId = await resolveInboxItemId(client, ref);
        const item = await client.get<InboxItemView>(`/api/inbox/${encodeURIComponent(itemId)}`);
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
        const itemId = await resolveInboxItemId(client, ref);
        const result = await client.post<InboxActionResponse>(
          `/api/inbox/${encodeURIComponent(itemId)}/approve`,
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
    .description('打回：任务回炉重做，并把意见投给 Worker')
    .argument('<条目>', '条目 id，或 task:<任务 id>')
    .requiredOption('--reason <理由>', '打回理由（必填：不说为什么的返工只会原样再来一遍）')
    .action(async (ref: string, _options, command: Command) => {
      const out = scriptOptions(command);
      await runCommand(out, async () => {
        const { client } = await connect(out, resolveAutoStart(command));
        const itemId = await resolveInboxItemId(client, ref);
        const result = await client.post<InboxActionResponse>(
          `/api/inbox/${encodeURIComponent(itemId)}/reject`,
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
