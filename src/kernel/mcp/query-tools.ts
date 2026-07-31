import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { CoagentError } from '../../shared/errors.js';
import { actorForAgent } from '../events/types.js';
import { TASK_STATUSES } from '../tasks/state-machine.js';
import { guard, ok, taskLine, threadLine, type ToolContext } from './tool-kit.js';

export const QUERY_MCP_TOOLS = ['list_tasks', 'read_thread'] as const;

export type TaskQueryPerspective = 'assignee' | 'delegator';

/**
 * Register the two SPEC §10 query tools shared by every role.
 *
 * The transport shape and pagination contract stay identical for every role;
 * only the default task ownership filter differs.
 */
export function registerTaskQueryTools(
  server: McpServer,
  ctx: ToolContext,
  perspective: TaskQueryPerspective,
): void {
  const isAssignee = perspective === 'assignee';
  const scopeArg = isAssignee
    ? z.literal('mine').optional().describe('mine（默认）= 派给我的')
    : z.enum(['delegated', 'all']).optional().describe('delegated（默认）= 我派的；all = 全部');

  server.registerTool(
    'list_tasks',
    {
      title: '列任务',
      description:
        (isAssignee ? '默认只列派给你的任务。' : '默认只列你派出去的任务。') +
        (isAssignee ? '' : '传 scope: "all" 可看全 Workspace；') +
        '结果使用 afterId 做排他 keyset 分页。',
      inputSchema: {
        scope: scopeArg,
        status: z.enum(TASK_STATUSES).optional().describe('按状态过滤'),
        limit: z.number().int().min(1).max(200).optional().describe('本页最多几条，默认 50'),
        afterId: z
          .string()
          .min(1)
          .max(128)
          .optional()
          .describe('上一页最后一个任务 id；返回更早的一页'),
      },
    },
    async ({ scope, status, limit, afterId }) =>
      guard(async () => {
        const pageSize = limit ?? 50;
        const rows = await ctx.taskService.list({
          ...(scope === 'all'
            ? {}
            : isAssignee
              ? { assigneeAgentId: ctx.agent.id }
              : { delegatedBy: actorForAgent(ctx.agent.id) }),
          ...(status !== undefined ? { status } : {}),
          ...(afterId !== undefined ? { afterId } : {}),
          order: 'desc',
          limit: pageSize + 1,
        });
        const tasks = rows.slice(0, pageSize);
        if (tasks.length === 0) {
          return ok(afterId ? '没有更多任务。' : '当前范围没有任务（或都被过滤掉了）。');
        }

        const next = rows.length > pageSize ? tasks.at(-1)!.id : null;
        return ok(
          [
            `本页 ${tasks.length} 个任务：`,
            '',
            ...tasks.map(taskLine),
            ...(next === null ? [] : ['', `下一页：afterId=${next}`]),
          ].join('\n'),
        );
      }),
  );

  server.registerTool(
    'read_thread',
    {
      title: '读线程',
      description:
        '按时间顺序读一条任务或会话线程。结果使用事件 seq 做排他游标；' +
        '把上一页末尾给出的 since 传回来即可继续。',
      inputSchema: {
        taskId: z.string().min(1).max(128).optional().describe('任务线程'),
        conversationId: z.string().min(1).max(128).optional().describe('会话线程（人机频道）'),
        limit: z.number().int().min(1).max(200).optional().describe('本页最多几条，默认 50'),
        since: z.number().int().min(0).optional().describe('上一页最后一个事件 seq（排他）'),
      },
    },
    async ({ taskId, conversationId, limit, since }) =>
      guard(async () => {
        if ((!taskId && !conversationId) || (taskId && conversationId)) {
          throw new CoagentError(
            'invalid_request',
            'read_thread 需要且只能给 taskId 或 conversationId 其中一个。',
          );
        }
        if (taskId) await ctx.taskService.get(taskId);
        if (conversationId) await ctx.taskService.getConversation(conversationId);
        await ctx.taskService.assertThreadReadableByAgent({
          agentId: ctx.agent.id,
          ...(taskId !== undefined ? { taskId } : {}),
          ...(conversationId !== undefined ? { conversationId } : {}),
        });

        const pageSize = limit ?? 50;
        const rows = await ctx.taskService.readThread({
          ...(taskId !== undefined ? { taskId } : {}),
          ...(conversationId !== undefined ? { conversationId } : {}),
          ...(since !== undefined ? { since } : {}),
          limit: pageSize + 1,
        });
        const events = rows.slice(0, pageSize);
        if (events.length === 0) {
          return ok(since === undefined ? '这条线程还没有任何事件。' : '这条线程没有更多事件。');
        }

        const next = rows.length > pageSize ? events.at(-1)!.seq : null;
        return ok(
          [
            `本页 ${events.length} 条事件：`,
            '',
            ...events.map(threadLine),
            ...(next === null ? [] : ['', `下一页：since=${next}`]),
          ].join('\n'),
        );
      }),
  );
}
