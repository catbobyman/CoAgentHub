import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { CoagentError } from '../../shared/errors.js';
import { actorForAgent } from '../events/types.js';
import { taskDirLayout } from '../tasks/directory.js';
import { RESULT_STATUSES } from '../tasks/result-document.js';
import { ESCALATE_REASONS, MESSAGE_KINDS, REQUEST_TYPES, type TaskRecord } from '../tasks/types.js';
import { QUERY_MCP_TOOLS, registerTaskQueryTools } from './query-tools.js';
import {
  describeMessageDelivery,
  describeTaskForTool,
  guard,
  idempotencyArg,
  ok,
  taskIdArg,
  type ToolContext,
} from './tool-kit.js';

/**
 * 内核 MCP 工具面 —— Worker 侧（SPEC §10）。
 *
 * | 角色 | 工具 |
 * |---|---|
 * | 通用 | `send_message` `get_task` `list_tasks` `read_thread` |
 * | Worker | `ack_task` `submit_task` |
 * | 派单方 | `delegate_task` `accept_result` … —— 见 delegator-tools.ts，**刻意不给 Worker** |
 *
 * ## 三条贯穿全部工具的纪律
 *
 * 1. **一律经领域服务**。工具函数里没有一行 SQL、没有一次状态赋值——
 *    它们只是把 MCP 的调用形状翻译成 {@link TaskService} 的方法调用。
 *    这样"状态只能经受控入口迁移"就不依赖每个工具作者的自觉。
 * 2. **错误返回给模型看，同时带机器可读的码**（见 tool-kit.ts 的 fail）。
 * 3. **taskId 可省**。Worker 手上通常只有一个在办任务，逼它每次从消息里抠 id
 *    只会增加出错面；省略时由内核解析成"你当前那个任务"，解析不出来就明确报错。
 */

/** Worker 能看到的工具全集。测试据此钉住"派单方工具没漏给 Worker"。 */
export const WORKER_MCP_TOOLS = [
  'get_task',
  ...QUERY_MCP_TOOLS,
  'ack_task',
  'send_message',
  'submit_task',
] as const;

/**
 * **承接方那一对**：接单与交付（SPEC §10 的 Worker 行）。
 *
 * 单独提出来是 06 号票的需要：Leader 对下是派单方、**对上是承接方**——
 * Manager 派给它的那个任务，它得 `ack_task` 认领、做完 `submit_task` 交上去，
 * Manager 才可能验收团队总产出（`accept_result` 的状态机入口只有 `submitted`）。
 * 少了这一对，那个父任务在结构上永远走不到验收，只能被撤单。
 *
 * 抄第二份到 leader-tools.ts 的话，"提交时内核校验 result.md"这类规矩会在两处
 * 慢慢分叉，而症状是某一类 Agent 的提交行为与另一类不一样、且没有任何报错。
 */
export const ASSIGNEE_MCP_TOOLS = ['ack_task', 'submit_task'] as const;

export type WorkerToolContext = ToolContext;

/** Worker 手上"还没干完"的任务状态。 */
const OPEN_STATUSES = ['assigned', 'in_progress'] as const;

/**
 * 解析"哪个任务"。
 *
 * 显式给了就用显式的；没给就在这个 Worker 名下找唯一一个未完成任务。
 * 找到 0 个或多个都明确报错——**绝不挑一个最近的糊弄过去**，
 * 那会让一次手滑把结果提交到另一个任务上，而且看起来一切正常。
 */
async function resolveTask(ctx: WorkerToolContext, taskId?: string): Promise<TaskRecord> {
  if (taskId) return ctx.taskService.get(taskId);

  const mine = await ctx.taskService.list({ assigneeAgentId: ctx.agent.id });
  const open = mine.filter((t) => (OPEN_STATUSES as readonly string[]).includes(t.status));
  if (open.length === 1) return open[0]!;
  if (open.length === 0) {
    throw new CoagentError(
      'task_not_found',
      '你名下当前没有待办任务（也没有正在进行的）。如果你确信有，请显式传 taskId。',
      { details: { agentId: ctx.agent.id } },
    );
  }
  throw new CoagentError(
    'invalid_request',
    `你名下有 ${open.length} 个未完成任务（${open.map((t) => t.id).join('、')}），` +
      '请显式传 taskId 指明这次操作的是哪一个。',
    { details: { candidates: open.map((t) => ({ id: t.id, title: t.title })) } },
  );
}

/** 把 Worker 工具注册到一个 MCP server 实例上。 */
export function registerWorkerTools(server: McpServer, ctx: WorkerToolContext): void {
  server.registerTool(
    'get_task',
    {
      title: '查看任务',
      description:
        '读取任务的当前状态、任务目录布局与 spec.md 全文。开工前先调它；' +
        '不确定自己在干什么的时候也调它，比翻聊天记录可靠。',
      inputSchema: { taskId: taskIdArg },
    },
    async ({ taskId }) =>
      guard(async () => ok(describeTaskForTool(ctx, await resolveTask(ctx, taskId)))),
  );

  registerTaskQueryTools(server, ctx, 'assignee');

  registerAssigneeTools(server, ctx);

  server.registerTool(
    'send_message',
    {
      title: '发消息',
      description:
        '往任务线程发一条消息。**kind 决定投不投、唤不唤醒对方，与消息内容无关**：\n' +
        '- inform（默认）：纯进度播报，不投递、不唤醒任何人，只是让人在 GUI/CLI 上看得见。' +
        '大多数"我读完需求了""正在检索"这类话都该用这一档，别烧对方一轮额度。\n' +
        '- request：向 to 指定的收件人提问/请它决定/请它拍板/请它做一件事，会唤醒对方。' +
        '**收件人不必是派单方**——共处一个协作空间（比如同一个活动项目）的任何 Agent 都可以。' +
        '**approval 是"请对方为一个决定拍板"，不是"请对方验收我的成果"**——' +
        '成果验收只能用 submit_task，绝不要用 request(approval) 冒充提交。\n' +
        '- escalate：我够不着该找的人时用，内核会沿派单边把消息投给派单方（不必知道它是谁）；' +
        '解析不到会转人。这不是验收请求。',
      inputSchema: {
        text: z.string().min(1).max(100_000).describe('消息正文'),
        taskId: taskIdArg,
        kind: z
          .enum(MESSAGE_KINDS)
          .optional()
          .describe('inform（默认，不投递）/ request（唤醒 to）/ escalate（唤醒沿派单边解析出的人）'),
        to: z
          .string()
          .min(1)
          .max(300)
          .optional()
          .describe('kind: request 必填，收件人（Agent id 或名称，也接受 agent:<id> 形态）'),
        requestType: z
          .enum(REQUEST_TYPES)
          .optional()
          .describe('kind: request 必填的子类型：question / decision / approval / action'),
        reason: z
          .enum(ESCALATE_REASONS)
          .optional()
          .describe('kind: escalate 必填的子类型：blocked / risk / conflict / timeout / loop'),
        idempotencyKey: idempotencyArg,
      },
    },
    async ({ text, taskId, kind, to, requestType, reason, idempotencyKey }) =>
      guard(async () => {
        const task = await resolveTask(ctx, taskId);
        const { delivery } = await ctx.taskService.postTaskMessage({
          taskId: task.id,
          text,
          actor: actorForAgent(ctx.agent.id),
          agentId: ctx.agent.id,
          ...(kind !== undefined ? { kind } : {}),
          ...(to !== undefined ? { to } : {}),
          ...(requestType !== undefined ? { requestType } : {}),
          ...(reason !== undefined ? { reason } : {}),
          idempotencyKey: idempotencyKey ?? null,
        });
        return ok(`消息已发到任务 ${task.id} 的线程。${describeMessageDelivery(delivery)}`);
      }),
  );
}

/**
 * 承接方那一对（{@link ASSIGNEE_MCP_TOOLS}）的**唯一实现**。
 *
 * Worker 面直接叠它；Leader 面（06 号票）也叠它——Leader 对上是承接方，
 * Manager 派给它的那个任务同样要认领、要交付。两处共用这一份，
 * 于是"提交时内核校验 result.md"这类规矩只有一处可改。
 *
 * ## taskId 仍然可省，即使 Leader 手上同时有一堆它派出去的子任务
 *
 * 因为 {@link resolveTask} 只在**派给自己**的任务里解析（`assigneeAgentId`），
 * 它派出去的子任务的承接方是 Worker，压根不在候选集里。所以对 Leader 来说
 * "我名下唯一那个未完成任务"恰好就是 Manager 派给它的那一个，
 * 解析不唯一时照旧明确报错、绝不挑一个糊弄过去。
 */
export function registerAssigneeTools(server: McpServer, ctx: WorkerToolContext): void {
  server.registerTool(
    'ack_task',
    {
      title: '接单',
      description:
        '认领一个派给你的任务，把它从「待接单」推进到「进行中」。' +
        '没 ack 就干活的话，平台会认为这活还没人接。',
      inputSchema: {
        taskId: taskIdArg,
        note: z.string().max(2000).optional().describe('给派单方的一句话，可省'),
        idempotencyKey: idempotencyArg,
      },
    },
    async ({ taskId, note, idempotencyKey }) =>
      guard(async () => {
        const task = await resolveTask(ctx, taskId);
        const updated = await ctx.taskService.ack({
          taskId: task.id,
          actor: actorForAgent(ctx.agent.id),
          agentId: ctx.agent.id,
          note: note ?? null,
          idempotencyKey: idempotencyKey ?? null,
        });
        return ok(
          `已接单：${updated.id}（状态 ${updated.status}）。\n` +
            `下一步：读 ${taskDirLayout(updated.dir).spec}，写 ${taskDirLayout(updated.dir).plan}。`,
        );
      }),
  );

  server.registerTool(
    'submit_task',
    {
      title: '提交结果',
      description:
        '提交任务结果。**内核会读你的 result.md 并校验结构化状态行**，' +
        `写不对会被拒绝、任务留在进行中等你改。可用状态：${RESULT_STATUSES.join(' / ')}，` +
        '仅前两者算成功。',
      inputSchema: {
        taskId: taskIdArg,
        note: z.string().max(4000).optional().describe('给验收方的补充说明，可省'),
        idempotencyKey: idempotencyArg,
      },
    },
    async ({ taskId, note, idempotencyKey }) =>
      guard(async () => {
        const task = await resolveTask(ctx, taskId);
        const result = await ctx.taskService.submit({
          taskId: task.id,
          actor: actorForAgent(ctx.agent.id),
          agentId: ctx.agent.id,
          note: note ?? null,
          idempotencyKey: idempotencyKey ?? null,
        });
        const tail =
          result.task.status === 'blocked'
            ? '结果是 BLOCKED，任务已转为阻塞并通知了人。'
            : result.task.status === 'completed'
              ? '任务已自动验收关单。'
              : result.reviewer !== null
                ? `验收请求已投给派单方 ${result.reviewer.name}，等它对照 spec 验收。` +
                  (result.awaitingHumanAcceptance ? '通过后还要人放行。' : '')
                : result.awaitingHumanAcceptance
                  ? '任务已进入待人工验收，等人放行。'
                  : '任务已提交，等验收。';
        return ok(
          `已提交：${result.task.id}\n` +
            `结果状态：${result.resultStatus}（${result.success ? '算成功' : '不算成功'}）\n` +
            `摘要：${result.summary || '（空）'}\n${tail}`,
        );
      }),
  );
}
