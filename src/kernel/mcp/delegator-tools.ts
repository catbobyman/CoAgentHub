import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { CoagentError } from '../../shared/errors.js';
import { actorForAgent } from '../events/types.js';
import { taskDirLayout } from '../tasks/directory.js';
import { ESCALATE_REASONS, MESSAGE_KINDS, REQUEST_TYPES } from '../tasks/types.js';
import type { ConversationRecord } from '../conversations/store.js';
import { registerTaskQueryTools } from './query-tools.js';
import {
  describeMessageDelivery,
  describeTaskForTool,
  guard,
  idempotencyArg,
  ok,
  type ToolContext,
} from './tool-kit.js';

/**
 * 内核 MCP 工具面 —— 派单方侧（SPEC §10：Manager / Leader）。
 *
 * | 来源 | 工具 |
 * |---|---|
 * | §10 通用 | `get_task` `list_tasks` `read_thread` `send_message` |
 * | §10 派单方 | `delegate_task` `accept_result` `request_revision` `cancel_task` `create_project` `close_project` |
 * | 04 号票补 | `unblock_task` —— 见下方说明 |
 * | 尚未实现 | Manager 专属那一组（10 号票） |
 *
 * ## 为什么多了一个 `unblock_task`
 *
 * SPEC §8.3 的状态图明确画了 `blocked --> assigned: 解除后重派`，但 §10 的工具表
 * 里没有任何工具能走这条边。缺了它，验收链上会出现一个**死角**：Worker 报 BLOCKED
 * → 派单方补齐了缺的东西 → 却只能 `send_message` 说一句话，而任务状态纹丝不动，
 * 永远停在 blocked 等人。那正是本项目反复要根除的形态（说了话、状态没动）。
 * 它复用 03 号票已经建好的 `TaskService.unblock`，不新增状态机边。
 *
 * ## 与 Worker 面同样的三条纪律
 *
 * 工具函数里没有 SQL、没有状态赋值；错误既给人话也给码；能省的 id 尽量省。
 * 但**派单方的 taskId 一律显式**——它同时手握多个任务，猜错的代价是把 A 的验收
 * 意见发给 B。唯一可省的是 `send_message` 的会话 id（它通常只有人机频道一条线）。
 */

export const DELEGATOR_MCP_TOOLS = [
  'get_task',
  'list_tasks',
  'read_thread',
  'send_message',
  'delegate_task',
  'accept_result',
  'request_revision',
  'cancel_task',
  'unblock_task',
  'create_project',
  'close_project',
] as const;

export type DelegatorToolContext = ToolContext;

const requiredTaskId = z.string().min(1).max(128).describe('任务 id（tsk_…）');

/** 解析"往哪条会话说话"：显式给了就用，没给就找它名下唯一那条会话。 */
async function resolveConversation(
  ctx: DelegatorToolContext,
  conversationId?: string,
): Promise<ConversationRecord> {
  if (conversationId) return ctx.taskService.getConversation(conversationId);

  const mine = await ctx.taskService.listConversationsFor(actorForAgent(ctx.agent.id), 20);
  const open = mine.filter((c) => c.status === 'open');
  if (open.length === 1) return open[0]!;
  if (open.length === 0) {
    throw new CoagentError(
      'not_found',
      '你名下没有任何进行中的会话。要往任务线程说话请传 taskId；要回人机频道请传 conversationId。',
      { details: { agentId: ctx.agent.id } },
    );
  }
  throw new CoagentError(
    'invalid_request',
    `你名下有 ${open.length} 条会话（${open.map((c) => c.id).join('、')}），` +
      '请显式传 conversationId 指明这次说给哪条线程。',
    { details: { candidates: open.map((c) => ({ id: c.id, title: c.title })) } },
  );
}

/**
 * 决定 delegate_task 归到哪条根会话。
 *
 * Supervisor 提供的 turnCorrelation 是当前被处理消息的因果根，不能让模型用一个
 * 显式 conversationId 把它改写掉；否则受团队约束的当前会话可以换线到旧的无约束
 * 会话，再绕过原团队。没有当前回合关联时仍接受显式 id，兼容旧会话与人工调用。
 */
function resolveDelegationConversationId(
  ctx: DelegatorToolContext,
  requestedConversationId?: string,
): string | null {
  const currentConversationId = ctx.turnCorrelation?.conversationId ?? null;
  if (
    currentConversationId !== null &&
    requestedConversationId !== undefined &&
    requestedConversationId !== currentConversationId
  ) {
    throw new CoagentError(
      'conflict',
      `当前回合已关联根会话 ${currentConversationId}，delegate_task 不能改为 ` +
        `${requestedConversationId}。请省略 conversationId，或原样传当前根会话。`,
      {
        details: {
          currentConversationId,
          requestedConversationId,
          sourceMessageSeq: ctx.turnCorrelation?.messageSeq ?? null,
        },
      },
    );
  }
  return currentConversationId ?? requestedConversationId ?? null;
}

export function registerDelegatorTools(server: McpServer, ctx: DelegatorToolContext): void {
  const actor = actorForAgent(ctx.agent.id);

  // -------------------------------------------------------------------------
  // 通用（SPEC §10 第一行）
  // -------------------------------------------------------------------------

  server.registerTool(
    'get_task',
    {
      title: '查看任务',
      description:
        '读取一个任务的当前状态、任务目录布局与 spec.md 全文。' +
        '验收前先调它，把需求原文找回来对照——凭记忆验收是返工的主要来源。',
      inputSchema: { taskId: requiredTaskId },
    },
    async ({ taskId }) =>
      guard(async () => ok(describeTaskForTool(ctx, await ctx.taskService.get(taskId)))),
  );

  registerTaskQueryTools(server, ctx, 'delegator');

  server.registerTool(
    'send_message',
    {
      title: '发消息',
      description:
        '说一句话。传 conversationId → 说给人机频道里的人；传 taskId → 说给任务线程' +
        '（**kind 只在这一路生效**，见下）。两个都不传时，若你名下只有一条会话就默认说给它。' +
        '**需求不清楚时用它把问题问回去，不要自己替人拍板。**\n' +
        '任务线程上的 kind 决定投不投、唤不唤醒——与消息内容无关：\n' +
        '- inform（默认）：纯进度播报，不投递、不唤醒任何人。\n' +
        '- request：向 to 指定的收件人提问/请它决定/请它拍板/请它做一件事，会唤醒对方，' +
        '收件人不必是这个任务的参与者，共处一个协作空间即可。' +
        '**approval 是请对方为一个决定拍板，不是请对方验收成果**——验收走 accept_result/request_revision。\n' +
        '- escalate：够不着该找的人时用，内核沿派单边解析收件人；解析不到转人。',
      inputSchema: {
        text: z.string().min(1).max(100_000).describe('消息正文'),
        conversationId: z.string().min(1).max(128).optional().describe('说给这条会话（人机频道）'),
        taskId: z.string().min(1).max(128).optional().describe('说给这个任务的线程'),
        kind: z
          .enum(MESSAGE_KINDS)
          .optional()
          .describe(
            '仅 taskId 一路生效：inform（默认，不投递）/ request（唤醒 to）/ ' +
              'escalate（唤醒沿派单边解析出的人）',
          ),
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
    async ({ text, conversationId, taskId, kind, to, requestType, reason, idempotencyKey }) =>
      guard(async () => {
        if (taskId && conversationId) {
          throw new CoagentError(
            'invalid_request',
            'taskId 与 conversationId 只能给一个：一条消息要么进任务线程，要么进会话线程。',
          );
        }
        if (taskId) {
          const task = await ctx.taskService.get(taskId);
          const { delivery } = await ctx.taskService.postTaskMessage({
            taskId: task.id,
            text,
            actor,
            agentId: ctx.agent.id,
            ...(kind !== undefined ? { kind } : {}),
            ...(to !== undefined ? { to } : {}),
            ...(requestType !== undefined ? { requestType } : {}),
            ...(reason !== undefined ? { reason } : {}),
            idempotencyKey: idempotencyKey ?? null,
          });
          return ok(`消息已发到任务 ${task.id} 的线程。${describeMessageDelivery(delivery)}`);
        }
        if (kind !== undefined || to !== undefined || requestType !== undefined || reason !== undefined) {
          // 会话频道现有的投递规则（人说话投递、Agent 说话默认不投）是独立定案的
          // 一套（21 号票推演 §5.3：本票不覆盖会话频道），kind 等参数在这里没有
          // 实现——给了却静默忽略正是本项目红线，所以直接报错说清楚。
          throw new CoagentError(
            'invalid_request',
            'kind / to / requestType / reason 只在 taskId 一路生效；会话频道（conversationId）' +
              '的投递规则是人说话投递、Agent 说话默认不投，与 kind 无关，请不要传这些参数。',
          );
        }
        const conversation = await resolveConversation(ctx, conversationId);
        await ctx.taskService.postConversationMessage({
          conversationId: conversation.id,
          text,
          actor,
          agentId: ctx.agent.id,
          idempotencyKey: idempotencyKey ?? null,
        });
        return ok(
          `消息已发到会话 ${conversation.id}（${conversation.title}）。人会在人机频道看到它。`,
        );
      }),
  );

  // -------------------------------------------------------------------------
  // 派单方（SPEC §10 第三行）
  // -------------------------------------------------------------------------

  server.registerTool(
    'delegate_task',
    {
      title: '派单',
      description:
        '把一件事派给合规的下级执行者：Manager 可把团队任务派给该团队的 Team Leader，' +
        '也可在不指定团队时直派独立 Worker，但不能直派 Team Worker；Leader 只能派给本团队 Worker。' +
        '**这一步是原子的**：内核会建任务记录、建任务目录骨架、' +
        '开任务线程、把派单消息投给执行者（必要时先唤醒它），任一步失败全部回滚。' +
        '你不需要再单独通知它。spec 就是 spec.md 的正文，**必须写清验收标准**——' +
        '等会儿验收时内核会让你对照它核对。',
      inputSchema: {
        title: z.string().min(1).max(200).describe('任务标题，一句话说清做什么'),
        spec: z
          .string()
          .min(1)
          .max(200_000)
          .describe('需求正文，原样落进 spec.md：要做什么、约束是什么、怎样算做完'),
        assignee: z
          .string()
          .min(1)
          .max(200)
          .describe('执行者的 id 或名称：Manager 可选 Team Leader 或独立 Worker；Leader 只能选本团队 Worker'),
        conversationId: z
          .string()
          .min(1)
          .max(128)
          .optional()
          .describe('这活是从哪条会话来的；带上它，人机频道与任务线程才关联得起来'),
        projectId: z
          .string()
          .min(1)
          .max(128)
          .optional()
          .describe(
            '归属项目（prj_…）。挂上之后这个任务的全部事件都会出现在项目活动流里；' +
              '项目已暂停或已收工时派单会被拒绝',
          ),
        nodeId: z
          .string()
          .min(1)
          .max(128)
          .optional()
          .describe(
            '这一单对应项目 plan.md 里的哪个节点（如 "impl-core"）。带上它，项目图上这个节点' +
              '就会显示这一单的状态；**strict 项目必填**，否则内核判不了依赖有没有就绪',
          ),
        teamId: z
          .string()
          .min(1)
          .max(64)
          .optional()
          .describe(
            '归属团队（团队名，即 ~/.coagenthub/teams/ 下的目录名）。挂上之后这个任务的' +
              '全部事件都会出现在团队频道里。省略时优先继承相关 Conversation 的团队约束；' +
              'Conversation 无约束时才按执行者自己的团队归属推定——按模板实例化出来的' +
              ' Worker 本来就带着它，通常你不必显式给',
          ),
        note: z.string().max(4000).optional().describe('给执行者的额外交代，可省'),
        repos: z
          .array(
            // strict：未知键（如把 base 写成 branch）必须报错，不静默剥离——
            // 剥离的症状是 Manager 以为指定了分支起点，实际走了默认分支。
            z.strictObject({
              name: z.string().min(1).max(200).describe('Workspace 注册表（repos.yaml）里的仓库名'),
              base: z
                .string()
                .min(1)
                .max(200)
                .optional()
                .describe('任务分支起点（分支/标签/commit）；不指定取该仓库默认分支，实际用的会写进派单消息'),
            }),
          )
          .max(8)
          .optional()
          .describe(
            '编码任务的目标仓库（多仓库就传多个）。内核会为每个仓库开一个 worktree，' +
              '把绝对路径与实际 base 写进派单消息与任务目录的 worktree.md；非编码任务不要传',
          ),
        requiresHumanAcceptance: z
          .boolean()
          .optional()
          .describe('标为"需人工验收"：你验收通过后仍要人在收件箱放行才关单。默认否'),
        idempotencyKey: idempotencyArg,
      },
    },
    async ({
      title,
      spec,
      assignee,
      conversationId,
      projectId,
      nodeId,
      teamId,
      note,
      repos,
      requiresHumanAcceptance,
      idempotencyKey,
    }) =>
      guard(async () => {
        const effectiveConversationId = resolveDelegationConversationId(ctx, conversationId);
        const effectiveTeamId = await ctx.taskService.resolveEffectiveDelegationTeam({
          conversationId: effectiveConversationId,
          requestedTeamId: teamId ?? null,
        });
        await ctx.taskService.assertAgentMayDelegateTo({
          delegatorAgentId: ctx.agent.id,
          assignee,
          teamId: effectiveTeamId,
        });
        const task = await ctx.taskService.delegate({
          title,
          spec,
          assignee,
          delegatedBy: actor,
          conversationId: effectiveConversationId,
          projectId: projectId ?? null,
          planNodeId: nodeId ?? null,
          teamId: effectiveTeamId,
          note: note ?? null,
          ...(repos !== undefined ? { repos } : {}),
          ...(requiresHumanAcceptance !== undefined ? { requiresHumanAcceptance } : {}),
          idempotencyKey: idempotencyKey ?? null,
        });
        const layout = taskDirLayout(task.dir);
        return ok(
          [
            `已派单：${task.id}（${task.title}）`,
            `执行者：${task.assigneeAgentId}`,
            ...(task.projectId ? [`归属项目：${task.projectId}`] : []),
            ...(task.planNodeId ? [`对应计划节点：${task.planNodeId}`] : []),
            ...(task.teamId ? [`归属团队：${task.teamId}`] : []),
            `任务目录：${task.dir}`,
            `需求已写入：${layout.spec}`,
            ...(repos !== undefined && repos.length > 0
              ? [`编码现场：内核已为 ${repos.map((r) => r.name).join('、')} 建好 worktree，清单见 ${layout.worktree}，路径与 base 已写进派单消息。`]
              : []),
            `验收方式：${task.requiresHumanAcceptance ? '需人工验收（你通过后还要人放行）' : '自动验收（你通过即关单）'}`,
            '',
            'Worker 已经收到派单消息。它提交后内核会主动把验收请求投给你，不必轮询。',
          ].join('\n'),
        );
      }),
  );

  server.registerTool(
    'accept_result',
    {
      title: '验收通过',
      description:
        '对照 spec.md 核对无误后关单。' +
        '**Worker 自报 REVISION_NEEDED / BLOCKED / INTERRUPTED 的结果不允许通过**——' +
        '那种情况要么 request_revision，要么把事情说给人听由人裁决，没有强行放行的参数。' +
        '任务若标了"需人工验收"，你通过之后它还要等人放行，这是正常的。',
      inputSchema: {
        taskId: requiredTaskId,
        note: z.string().max(4000).optional().describe('验收意见，会记进任务线程'),
        idempotencyKey: idempotencyArg,
      },
    },
    async ({ taskId, note, idempotencyKey }) =>
      guard(async () => {
        const updated = await ctx.taskService.accept({
          taskId,
          actor,
          agentId: ctx.agent.id,
          note: note ?? null,
          idempotencyKey: idempotencyKey ?? null,
        });
        if (updated.status === 'completed') {
          return ok(`已验收通过并关单：${updated.id}（${updated.title}）。`);
        }
        return ok(
          `已记录你的验收通过：${updated.id}（${updated.title}）。\n` +
            '本任务标了「需人工验收」，现在等人在收件箱里放行才会关单，你不用再调一次。',
        );
      }),
  );

  server.registerTool(
    'request_revision',
    {
      title: '打回重做',
      description:
        '把任务打回给原 Worker 返工。内核会**立即回炉**（submitted → revision → assigned）' +
        '并把你的意见投给它，你不需要再派一次单。' +
        'reason 要写清楚**差在哪、期望什么**——只说"不合格"只会原样再来一遍。',
      inputSchema: {
        taskId: requiredTaskId,
        reason: z.string().min(1).max(20_000).describe('打回理由：差在哪、期望什么'),
        idempotencyKey: idempotencyArg,
      },
    },
    async ({ taskId, reason, idempotencyKey }) =>
      guard(async () => {
        const updated = await ctx.taskService.requestRevision({
          taskId,
          actor,
          agentId: ctx.agent.id,
          reason,
          idempotencyKey: idempotencyKey ?? null,
        });
        return ok(
          `已打回：${updated.id}（第 ${updated.revisionCount} 次返工，状态 ${updated.status}）。\n` +
            '意见已投给执行者，它会重新接单并修订。修订后你会再收到一次验收请求。',
        );
      }),
  );

  server.registerTool(
    'cancel_task',
    {
      title: '撤单',
      description:
        '撤销一个任务（终态，不可恢复）。执行者会收到"立刻停手"的通知。' +
        '用于需求作废、方向改了、或这活已经由别的任务覆盖。' +
        '**不要用它替代 request_revision**——做得不好是返工，不是撤单。',
      inputSchema: {
        taskId: requiredTaskId,
        reason: z.string().min(1).max(20_000).describe('撤单理由，会投给执行者并留档'),
        idempotencyKey: idempotencyArg,
      },
    },
    async ({ taskId, reason, idempotencyKey }) =>
      guard(async () => {
        const updated = await ctx.taskService.cancel({
          taskId,
          actor,
          agentId: ctx.agent.id,
          reason,
          idempotencyKey: idempotencyKey ?? null,
        });
        return ok(`已撤单：${updated.id}（${updated.title}），状态 ${updated.status}。`);
      }),
  );

  server.registerTool(
    'unblock_task',
    {
      title: '解除阻塞并重派',
      description:
        'Worker 报了 BLOCKED、而你已经把它缺的东西补上时用这个：任务回到「待接单」' +
        '并把你的说明投给它。note 里要写清楚**缺的东西现在在哪**。' +
        '如果你也解决不了这个阻塞，别用它——用 send_message 把情况说给人听。',
      inputSchema: {
        taskId: requiredTaskId,
        note: z.string().min(1).max(20_000).describe('阻塞解除说明：缺的东西现在在哪、怎么继续'),
        idempotencyKey: idempotencyArg,
      },
    },
    async ({ taskId, note, idempotencyKey }) =>
      guard(async () => {
        const updated = await ctx.taskService.unblock({
          taskId,
          actor,
          agentId: ctx.agent.id,
          note,
          idempotencyKey: idempotencyKey ?? null,
        });
        return ok(`已解除阻塞并重派：${updated.id}，状态 ${updated.status}。`);
      }),
  );

  // -------------------------------------------------------------------------
  // 项目（SPEC §10 派单方那一行的后两个）
  // -------------------------------------------------------------------------

  server.registerTool(
    'create_project',
    {
      title: '建项目',
      description:
        '把一件**多阶段 / 多团队 / 长周期**的工作立成项目。' +
        '随便聊两句不要建项目——一两个任务就能干完的事直接 delegate_task 即可。' +
        '给了 fromConversationId 或 fromTaskId 就是**升格**：那条会话 / 那个任务会挂到新项目下，' +
        '人机频道上才看得出这个项目是从哪儿长出来的。' +
        '建成后把后续任务 delegate_task 时带上 projectId，它们的进展就会汇进项目活动流。',
      inputSchema: {
        name: z.string().min(1).max(200).describe('项目名，唯一；它同时是 `project:<名称>` 的别名'),
        goal: z
          .string()
          .max(20_000)
          .optional()
          .describe('目标与范围：做成什么样算完、不做什么。长文请写进文件，这里放摘要'),
        fromConversationId: z
          .string()
          .min(1)
          .max(128)
          .optional()
          .describe('由这条会话升格（cnv_…）'),
        fromTaskId: z
          .string()
          .min(1)
          .max(128)
          .optional()
          .describe('由这个已经在跑的任务升格（tsk_…）；任务会被挂进新项目，执行状态不变'),
        leader: z
          .string()
          .min(1)
          .max(200)
          .optional()
          .describe('Team Leader 的 id 或名称，可省——无 Leader 的项目也完全合法'),
        planPath: z
          .string()
          .min(1)
          .max(4096)
          .optional()
          .describe(
            'Leader 那份 plan.md 的绝对路径，可省——无 DAG 的项目完全合法。' +
              '给了它，内核后续才知道去哪儿读这个项目的执行计划',
          ),
        idempotencyKey: idempotencyArg,
      },
    },
    // 刻意不暴露 strict：那是"警告升级为派单拦截"的策略开关（SPEC §8.5），
    // 属于人对 Agent 的约束。让 Agent 自己设自己的严格度，这道闸门就没有意义了。
    async ({ name, goal, fromConversationId, fromTaskId, leader, planPath, idempotencyKey }) =>
      guard(async () => {
        if (fromConversationId && fromTaskId) {
          throw new CoagentError(
            'invalid_request',
            'fromConversationId 与 fromTaskId 只能给一个：一次升格只有一个来源。' +
              '任务是从会话里物化出来的，给 fromTaskId 时它的会话会被自动挂上。',
          );
        }
        const common = {
          name,
          goal: goal ?? null,
          createdBy: actor,
          leaderAgentId: leader ?? null,
          planPath: planPath ?? null,
          idempotencyKey: idempotencyKey ?? null,
        };
        const source = fromConversationId
          ? ({ type: 'conversation', id: fromConversationId } as const)
          : fromTaskId
            ? ({ type: 'task', id: fromTaskId } as const)
            : null;
        // 直接创建的项目也直接启动：派单方的工具面里没有"启动项目"这一项
        // （SPEC §10 只给了 create/close 两个），落在 draft 上就没人推得动它了。
        const project =
          source === null
            ? await ctx.projectService.createProject({ ...common, activate: true })
            : await ctx.projectService.promoteToProject({ ...common, from: source });

        return ok(
          [
            `${source === null ? '已建项目' : '已升格为项目'}：${project.id}（${project.name}）`,
            `状态：${project.status}`,
            project.leaderAgentId ? `Leader：${project.leaderAgentId}` : 'Leader：（未指定，合法）',
            '',
            `后续派单请带上 projectId: "${project.id}"，这些任务的进展才会汇进项目活动流。`,
            '项目下的任务全部验收或撤单之后，用 close_project 收工。',
          ].join('\n'),
        );
      }),
  );

  server.registerTool(
    'close_project',
    {
      title: '项目收工',
      description:
        '项目目标达成、收工。**它下面的任务必须全部已验收或已撤单**，否则内核会拒绝并告诉你还差哪几个。' +
        '这不是"归档"——归档是人在 GUI / CLI 上做的收纳动作。' +
        '目标没达成就别关：那种情况要么继续派单，要么把情况说给人听由人决定。',
      inputSchema: {
        projectId: z.string().min(1).max(128).describe('项目 id（prj_…）或项目名'),
        note: z.string().max(20_000).optional().describe('收工说明，会进项目活动流'),
        idempotencyKey: idempotencyArg,
      },
    },
    // 刻意不暴露 force：项目下还有活着的任务却要收工，是一次需要人拍板的决定
    // （SPEC §5：人是最高协调者）。给了 force 参数，"项目完成"就只是一句谁都能按的口号。
    async ({ projectId, note, idempotencyKey }) =>
      guard(async () => {
        // 先把引用收敛成规范 id：模型手上常常只有项目名（SPEC §13：名称是便利别名）
        const found = await ctx.projectService.resolve(projectId);
        const project = await ctx.projectService.complete({
          projectId: found.id,
          actor,
          note: note ?? null,
          idempotencyKey: idempotencyKey ?? null,
        });
        return ok(`项目已收工：${project.id}（${project.name}），状态 ${project.status}。`);
      }),
  );
}
