import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { CoagentError } from '../../shared/errors.js';
import { actorForAgent } from '../events/types.js';
import { formatMemberRef, parseMemberRef } from '../spaces/state-machine.js';
import { guard, idempotencyArg, ok, type ToolContext } from './tool-kit.js';

/**
 * 内核 MCP 工具面 —— **Agent 的编排组**（24 号票）。
 *
 * | 工具 | 干什么 |
 * |---|---|
 * | `list_spaces` | 看自己在哪些协作空间里、各有谁 |
 * | `create_space` | 建一个自己的协作空间并把人拉进来 |
 * | `add_space_member` | 往自己建的空间里加人 |
 * | `remove_space_member` | 从自己建的空间里移除人 |
 *
 * ## 为什么这一组只给派单方（Manager / Leader），Worker 完全看不见
 *
 * 分权靠"**没注册**"而不是"调了再拒"（本项目约定，见 tools.ts）。Worker 的工具
 * 列表里压根不存在这几个——模型看得见工具就会用，看不见才不会。让 Worker 能组队
 * 等于让最底层的执行者自行扩大可达范围，而"谁能跟谁说话"是协调层的决定。
 *
 * ## 两套编排入口，区别在**边界来源**而不是能力
 *
 * | | 谁能编排 | 边界从哪来 |
 * |---|---|---|
 * | 人 | 人 | **无边界**——可跨项目、跨团队拉任何 Agent（这是项目初衷，不是应急入口） |
 * | Agent | 有职权的 Agent | **它已有的职权与可达范围**——只能拉它已经共处过空间的人 |
 *
 * 两个入口写的是**同一张权威成员表**，由内核统一向下同步。这就是用户定案第 7 条
 * 那个分层的用处：不存在"Agent 自行无限扩大可达范围"，因为它能拉进来的只是它本来
 * 就能达到的人（见 `CollaborationSpaceService.assertAgentMayPullIn`）。
 *
 * ## 成员身份**不**授予派活能力
 *
 * 共处一个空间只意味着能通信。派活是 `delegate_task` 的事，而 `delegate_task`
 * 压根不检查空间成员——所以"把它拉进空间"既不会让它能派活给你，也不会让你能派活
 * 给它（后者本来就一直可以）。这条有专门的测试锁死。
 */

export const SPACE_MCP_TOOLS = [
  'list_spaces',
  'create_space',
  'add_space_member',
  'remove_space_member',
] as const;

const memberArg = z
  .string()
  .min(1)
  .max(300)
  .describe(
    '成员引用：agent:<id 或名称>、team:<团队名>（把整个团队拉进来，团队名即 ~/.coagenthub/teams/ 下的目录名）、或 human',
  );

const spaceRefArg = z
  .string()
  .min(1)
  .max(200)
  .describe('空间 id（spc_…），也接受它锚定的对象：conversation:cnv_… / task:tsk_… / project:prj_…');

export function registerSpaceTools(server: McpServer, ctx: ToolContext): void {
  const actor = actorForAgent(ctx.agent.id);
  const me = { type: 'agent', id: ctx.agent.id } as const;

  server.registerTool(
    'list_spaces',
    {
      title: '列协作空间',
      description:
        '看你在哪些协作空间里、每个空间有谁。**这就是"你能跟谁说话"的答案**——' +
        '共处一个未冻结的空间才投递得过去。' +
        '冻结的空间历史可读、不再投递（任务收尾、项目暂停都会冻结它的空间）。' +
        '注意：同一个空间里只意味着能通信，**不代表你能给对方派活**，派活是 delegate_task 的事。',
      inputSchema: {
        includeFrozen: z
          .boolean()
          .optional()
          .describe('连已冻结的一并列出，默认只列还能投递的'),
        limit: z.number().int().min(1).max(200).optional().describe('最多几个，默认 50'),
      },
    },
    async ({ includeFrozen, limit }) =>
      guard(async () => {
        const spaces = await ctx.spaceService.spacesForMember(me, {
          ...(includeFrozen === true ? {} : { status: 'active' }),
          limit: limit ?? 50,
        });
        if (spaces.length === 0) {
          return ok(
            '你还不在任何协作空间里。' +
              '给别人派单会自动开出任务线程空间（你与承接方共处其中）；' +
              '要组一个常驻的小队请用 create_space。',
          );
        }
        const lines: string[] = [`你在 ${spaces.length} 个协作空间里：`, ''];
        for (const space of spaces) {
          // 成员数走 SQL 聚合、成员清单走 keyset 第一页——不是拿一页去数
          const count = await ctx.spaceService.countMembers(space.id);
          const page = await ctx.spaceService.listMembers(space.id, { limit: 20 });
          const shown = page.members.map((m) => formatMemberRef(m)).join('、');
          lines.push(
            `${space.id}  [${space.kind}/${space.status}]  ${space.title}` +
              `（${count} 位成员：${shown}${page.nextCursor !== null ? '…' : ''}）`,
          );
        }
        return ok(lines.join('\n'));
      }),
  );

  server.registerTool(
    'create_space',
    {
      title: '建协作空间',
      description:
        '组一个你自己的协作空间：里面的成员从此可以互相发消息。' +
        '**只能拉你已经能达到的人**——共处过任何空间就算（给它派过任务就够了，' +
        '任务线程本身就是一个空间）。达不到的请用 request_human 让人来拉。' +
        '**它不给任何人派活的能力**，只给可见性与通信能力；活还是要 delegate_task。' +
        '一两句话就说完的事不要建空间——直接派单即可。',
      inputSchema: {
        title: z.string().min(1).max(200).describe('空间名字，一句话说清这拨人在一起干什么'),
        members: z
          .array(memberArg)
          .max(50)
          .optional()
          .describe('初始成员；你自己恒在里面，不必写'),
        idempotencyKey: idempotencyArg,
      },
    },
    async ({ title, members, idempotencyKey }) =>
      guard(async () => {
        const refs = (members ?? []).map((ref) => parseMemberRef(ref));
        // 建空间时的初始成员同样要过 Agent 的边界校验：不过的话，"建空间"就成了
        // 绕开 add_space_member 那道闸门的后门。
        for (const member of refs) {
          await ctx.spaceService.assertAgentMayPullIn(ctx.agent.id, member);
        }
        const { space } = await ctx.spaceService.createConversationSpace({
          title,
          createdBy: actor,
          origin: 'agent',
          members: refs,
          idempotencyKey: idempotencyKey ?? null,
        });
        const count = await ctx.spaceService.countMembers(space.id);
        return ok(
          [
            `已建协作空间：${space.id}（${space.title}）`,
            `成员 ${count} 位（含你自己）`,
            '',
            '空间里的成员现在可以互相发消息了。要再加人用 add_space_member。',
            '提醒：成员身份只给可见性与通信能力，派活仍然是 delegate_task。',
          ].join('\n'),
        );
      }),
  );

  server.registerTool(
    'add_space_member',
    {
      title: '往空间里加人',
      description:
        '把一个 Agent 加进协作空间，它从此能与空间里的人互相发消息。' +
        '**你只能改你自己建的空间与项目空间**——人机频道与人建的空间只有人能改' +
        '（那是人的组织结构）。**只能拉你已经能达到的人。**' +
        '任务线程的成员由内核维护（派单方 + 承接方），改不了，会报错。',
      inputSchema: {
        space: spaceRefArg,
        member: memberArg,
        reason: z.string().max(4000).optional().describe('为什么拉它进来，会进事件流'),
        idempotencyKey: idempotencyArg,
      },
    },
    async ({ space, member, reason, idempotencyKey }) =>
      guard(async () => {
        const result = await ctx.spaceService.addMember({
          spaceRef: space,
          member: parseMemberRef(member),
          actor,
          note: reason ?? null,
          idempotencyKey: idempotencyKey ?? null,
        });
        return ok(
          result.added
            ? `已把 ${formatMemberRef(result.member)} 加进「${result.space.title}」` +
                `（${result.space.id}），现在共 ${result.memberCount} 位成员。`
            : `${formatMemberRef(result.member)} 本来就在「${result.space.title}」里，无需再加。`,
        );
      }),
  );

  server.registerTool(
    'remove_space_member',
    {
      title: '从空间里移除人',
      description:
        '把一个成员移出协作空间：它此后收不到这个空间里的消息，历史仍然留在事件日志里。' +
        '分权与 add_space_member 完全一致。' +
        '**不要用它替代撤单**——把 Worker 移出空间不会停掉它手上的任务，那要用 cancel_task。',
      inputSchema: {
        space: spaceRefArg,
        member: memberArg,
        reason: z.string().max(4000).optional().describe('为什么移除，会进事件流'),
        idempotencyKey: idempotencyArg,
      },
    },
    async ({ space, member, reason, idempotencyKey }) =>
      guard(async () => {
        const parsed = parseMemberRef(member);
        if (parsed.type === 'agent' && parsed.id === ctx.agent.id) {
          // 自己把自己移出去：空间会变成一个没有创建者的房间，而它的成员多半是
          // 靠你才聚在一起的。明确拒绝比留一个谁都管不了的空间好。
          throw new CoagentError(
            'invalid_request',
            '不能把自己移出协作空间：空间会变成没人管的房间。' +
              '这拨人不用再协作了就把情况说给人听（request_human），由人决定解散。',
            { details: { agentId: ctx.agent.id } },
          );
        }
        const result = await ctx.spaceService.removeMember({
          spaceRef: space,
          member: parsed,
          actor,
          note: reason ?? null,
          idempotencyKey: idempotencyKey ?? null,
        });
        return ok(
          result.removed
            ? `已把 ${formatMemberRef(result.member)} 移出「${result.space.title}」` +
                `（${result.space.id}），现在共 ${result.memberCount} 位成员。`
            : `${formatMemberRef(result.member)} 本来就不在「${result.space.title}」里。`,
        );
      }),
  );
}
