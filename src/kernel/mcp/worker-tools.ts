import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { CoagentError } from '../../shared/errors.js';
import { actorForAgent } from '../events/types.js';
import { taskDirLayout } from '../tasks/directory.js';
import { RESULT_STATUSES } from '../tasks/result-document.js';
import type { TaskRecord } from '../tasks/types.js';
import {
  describeTask,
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
 * | 通用 | `send_message` `get_task`（`list_tasks` `read_thread` 见派单方面，Worker 侧待 19 号票） |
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
export const WORKER_MCP_TOOLS = ['get_task', 'ack_task', 'send_message', 'submit_task'] as const;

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
      guard(async () => {
        const task = await resolveTask(ctx, taskId);
        let spec: string | null = null;
        try {
          spec = ctx.taskService.readSpec(task);
        } catch {
          // 需求文件读不到不该让整个查询失败——状态与目录信息仍然有用
          spec = null;
        }
        return ok(describeTask(task, spec));
      }),
  );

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
    'send_message',
    {
      title: '发消息',
      description:
        '往任务线程发一条消息。人和派单方就是靠这些消息实时旁听你的，' +
        '有阶段性进展就说一句，不要闷头干完才开口。',
      inputSchema: {
        text: z.string().min(1).max(100_000).describe('消息正文'),
        taskId: taskIdArg,
        idempotencyKey: idempotencyArg,
      },
    },
    async ({ text, taskId, idempotencyKey }) =>
      guard(async () => {
        const task = await resolveTask(ctx, taskId);
        await ctx.taskService.postTaskMessage({
          taskId: task.id,
          text,
          actor: actorForAgent(ctx.agent.id),
          agentId: ctx.agent.id,
          idempotencyKey: idempotencyKey ?? null,
        });
        return ok(`消息已发到任务 ${task.id} 的线程。`);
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
