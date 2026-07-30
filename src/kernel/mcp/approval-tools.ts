import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { APPROVAL_TOOL_NAME } from '../adapters/approval.js';
import type { ToolContext } from './tool-kit.js';

/**
 * 逐操作审批桥（15 号票；SPEC §2 约束 5、§13）。
 *
 * ## 它不在 SPEC §10 的三层分权表里，这是刻意的
 *
 * 那张表描述的是"这个角色能对平台做什么"。审批桥不是职权——它是 **CLI 自己**
 * 在模型要动危险操作时回调的通道（`--permission-prompt-tool`）。把它写进分权表
 * 会让读表的人以为 Worker 多了一项能力，而它恰恰是**限制** Worker 的装置。
 *
 * 因此它的注册条件也与角色无关，只看两件事：平台策略开没开、这家 CLI 支不支持
 * （见 adapters/approval.ts 的 {@link decideApprovalTool}）。策略关着时它**根本不注册**
 * ——一个存在却永远不会被回调的工具只会占模型的上下文并诱它乱调。
 *
 * ## 返回形状是 Claude Code 定的，不是我们定的
 *
 * `--permission-prompt-tool` 要求工具返回一段 JSON 文本：
 * `{"behavior":"allow","updatedInput":{…}}` 或 `{"behavior":"deny","message":"…"}`。
 * 这是**厂商约定**，所以这个文件是三家里唯一一处允许出现厂商形状的 MCP 工具——
 * 别把这段形状扩散到 tool-kit.ts 的公共件里去。
 *
 * `allow` 一律原样回传入参（`updatedInput` = 原 input）：人的收件箱里看到的是
 * **哪一条命令**，批的就必须是那一条。允许在这里改写入参等于让"我批的"与
 * "它跑的"可以不是同一件事。
 */

/** 本文件注册的工具名单。与分权表分开列，理由见文件头。 */
export const APPROVAL_MCP_TOOLS = [APPROVAL_TOOL_NAME] as const;

/** Claude Code 期望的放行响应。 */
function allow(input: Record<string, unknown>): CallToolResult {
  return {
    content: [{ type: 'text', text: JSON.stringify({ behavior: 'allow', updatedInput: input }) }],
  };
}

/**
 * 拒绝响应。
 *
 * **不设 `isError`**：这不是工具出错，而是工具正常地给出了"不批准"这个答案。
 * 置了 isError 的话 CLI 会把它当成审批机制本身坏了，实测行为是直接中断这一步
 * 而不是把拒绝理由交给模型——而票面要的是"reject 后 Agent 收到拒绝并可继续对话"。
 */
function deny(message: string): CallToolResult {
  return {
    content: [{ type: 'text', text: JSON.stringify({ behavior: 'deny', message }) }],
  };
}

/**
 * 注册审批桥。**调用方必须先确认 `ctx.approvals !== null`**——
 * 那个判断的唯一真相是 adapters/approval.ts，不要在这里另写一份。
 */
export function registerApprovalTool(server: McpServer, ctx: ToolContext): void {
  const approvals = ctx.approvals;
  if (approvals === null) return;

  server.registerTool(
    APPROVAL_TOOL_NAME,
    {
      title: '请求人类审批（平台自动调用，你不要主动调它）',
      description:
        '这是 CoAgenthub 内核的逐操作审批通道。**它由 CLI 在需要授权时自动调用，' +
        '不是给你用的工具**——你不要主动调它，也不要拿它去问问题（要问人请用 ' +
        'request_human 或 send_message）。' +
        '被调用时，平台会把这次操作送进人的收件箱并挂起，直到人放行或拒绝。',
      inputSchema: {
        // 字段名由 Claude Code 定，不是我们能挑的（`tool_name` / `input` / `tool_use_id`）
        tool_name: z.string().describe('要执行的工具名'),
        input: z.record(z.unknown()).describe('该工具的入参'),
        tool_use_id: z.string().optional().describe('这次工具调用的 id'),
      },
    },
    async ({ tool_name, input, tool_use_id }) => {
      try {
        const result = await approvals.request({
          agent: {
            id: ctx.agent.id,
            name: ctx.agent.name,
            teamId: ctx.agent.teamId ?? null,
            projectId: ctx.agent.projectId ?? null,
          },
          toolName: tool_name,
          toolInput: (input ?? {}) as Record<string, unknown>,
          ...(tool_use_id !== undefined ? { toolUseId: tool_use_id } : {}),
        });

        if (result.outcome === 'approved') {
          return allow((input ?? {}) as Record<string, unknown>);
        }
        // 三种没批准的结局对模型的含义不同，措辞要能让它选对下一步：
        // 被人拒了 → 换个做法或问清楚；超时/停机 → 这一步没人看见，别当成"人不同意"。
        const why =
          result.outcome === 'rejected'
            ? `人拒绝了这一步操作。${result.note ? `理由：${result.note}` : '（没有给理由。）'}` +
              '不要换个写法绕过去——先把你为什么要这么做说清楚，或者改用别的做法。'
            : result.outcome === 'timeout'
              ? `这一步操作等人审批超时，平台按拒绝处理（${result.note ?? ''}）。` +
                '人此刻不在。先做不需要审批的部分，把这件事写进 progress/ 并用 send_message 说一声。'
              : `内核正在停机，这一步没有等到审批（${result.note ?? ''}）。` +
                '不要重试，把当前进展写进 progress/ 收尾。';
        return deny(why);
      } catch (error) {
        // 审批通道自己坏了（内核在停机、事件日志写不进去…）。**按拒绝收口**：
        // 出错就放行等于"审批机制一坏就全线放权"，那是最糟的失败方向。
        const detail = error instanceof Error ? error.message : String(error);
        return deny(
          `内核审批通道暂时不可用，这一步按拒绝处理：${detail}。` +
            '这不是人的判断，请把情况写进 progress/ 并用 send_message 说一声。',
        );
      }
    },
  );
}
