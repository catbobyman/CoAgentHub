import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { CoagentError, toCoagentError } from '../../shared/errors.js';
import { actorForAgent } from '../events/types.js';
import { taskDirLayout } from '../tasks/directory.js';
import { RESULT_STATUSES } from '../tasks/result-document.js';
import type { TaskService } from '../tasks/service.js';
import type { TaskRecord } from '../tasks/types.js';
import type { AgentRecord } from '../agents/types.js';

/**
 * 内核 MCP 工具面 —— Worker 侧（SPEC §10）。
 *
 * | 角色 | 工具 |
 * |---|---|
 * | 通用 | `send_message` `get_task` （`list_tasks` `read_thread` 待 19 号票） |
 * | Worker | `ack_task` `submit_task` |
 * | 派单方 | `delegate_task` `accept_result` … —— **04 号票**，本票刻意不给 Worker |
 *
 * ## 三条贯穿全部工具的纪律
 *
 * 1. **一律经领域服务**。工具函数里没有一行 SQL、没有一次状态赋值——
 *    它们只是把 MCP 的调用形状翻译成 {@link TaskService} 的方法调用。
 *    这样"状态只能经受控入口迁移"就不依赖每个工具作者的自觉。
 * 2. **错误返回给模型看，同时带机器可读的码**。工具失败一律 `isError: true` +
 *    中文说明 + 结构化错误 JSON，而不是抛 JSON-RPC 协议错——后者在多数客户端里
 *    会变成一句"工具调用失败"，模型既不知道错在哪也不知道该怎么改。
 * 3. **taskId 可省**。Worker 手上通常只有一个在办任务，逼它每次从消息里抠 id
 *    只会增加出错面；省略时由内核解析成"你当前那个任务"，解析不出来就明确报错。
 */

/** Worker 能看到的工具全集。测试据此钉住"派单方工具没漏给 Worker"。 */
export const WORKER_MCP_TOOLS = ['get_task', 'ack_task', 'send_message', 'submit_task'] as const;

export interface WorkerToolContext {
  agent: Pick<AgentRecord, 'id' | 'name' | 'role'>;
  taskService: TaskService;
}

/** Worker 手上"还没干完"的任务状态。 */
const OPEN_STATUSES = ['assigned', 'in_progress'] as const;

function ok(text: string): CallToolResult {
  return { content: [{ type: 'text', text }] };
}

/**
 * 失败结果。既给人话也给结构化错误——SPEC §10 要求结构化错误码，
 * 而工具的读者是语言模型，只给码它读不懂，只给话又没法程序化处理。
 */
function fail(error: unknown): CallToolResult {
  const coagent = toCoagentError(error);
  const structured = {
    error: {
      code: coagent.code,
      message: coagent.message,
      ...(coagent.details !== undefined ? { details: coagent.details } : {}),
    },
  };
  return {
    isError: true,
    content: [
      {
        type: 'text',
        text: `【工具失败：${coagent.code}】${coagent.message}\n\n结构化错误：${JSON.stringify(structured)}`,
      },
    ],
  };
}

async function guard(run: () => Promise<CallToolResult>): Promise<CallToolResult> {
  try {
    return await run();
  } catch (error) {
    return fail(error);
  }
}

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

function describeTask(task: TaskRecord, spec: string | null): string {
  const layout = taskDirLayout(task.dir);
  return [
    `任务 id：${task.id}`,
    `标题：${task.title}`,
    `状态：${task.status}`,
    `验收方式：${task.requiresHumanAcceptance ? '需人工验收' : '自动验收'}`,
    task.revisionCount > 0 ? `已返工次数：${task.revisionCount}` : null,
    task.lastNote ? `最近附注：${task.lastNote}` : null,
    '',
    `任务目录：${task.dir}`,
    `  需求（只读）：${layout.spec}`,
    `  你的计划：${layout.plan}`,
    `  你的过程记录：${layout.progress}`,
    `  你的结果：${layout.result}`,
    `  交付物：${layout.deliverables}`,
    `  工作区：${layout.workspace}`,
    ...(spec === null ? [] : ['', '--- spec.md ---', spec]),
  ]
    .filter((line): line is string => line !== null)
    .join('\n');
}

const taskIdArg = z
  .string()
  .min(1)
  .max(128)
  .optional()
  .describe('任务 id；省略时自动解析成你名下唯一那个未完成任务');

const idempotencyArg = z
  .string()
  .min(1)
  .max(200)
  .optional()
  .describe('客户端幂等键：同键重复调用只生效一次，返回首次结果');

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
        const tail = result.awaitingHumanAcceptance
          ? '任务已进入待人工验收，等人放行。'
          : result.task.status === 'blocked'
            ? '结果是 BLOCKED，任务已转为阻塞并通知了人。'
            : '任务已提交，等验收。';
        return ok(
          `已提交：${result.task.id}\n` +
            `结果状态：${result.resultStatus}（${result.success ? '算成功' : '不算成功'}）\n` +
            `摘要：${result.summary || '（空）'}\n${tail}`,
        );
      }),
  );
}
