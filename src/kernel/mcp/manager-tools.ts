import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { CoagentError } from '../../shared/errors.js';
import { AGENT_STATES, type AgentState } from '../agents/types.js';
import { guard, ok, type ToolContext } from './tool-kit.js';

/**
 * 内核 MCP 工具面 —— **Manager 专属组**（SPEC §10 的角色表：这一组只给 `manager`）。
 *
 * | 工具 | 干什么 |
 * |---|---|
 * | `list_agents` | 看有哪些人可用、各自什么状态 |
 * | `spawn_worker` | 起一个新 Worker |
 * | `sleep_agent` | 让某个 Agent 优雅休眠（省内存、腾出并发位） |
 * | `wake_agent` | 唤醒它；异常态的也从这里恢复 |
 * | `request_human` | 请人来拍板，进人的收件箱 |
 *
 * ## 为什么只给 Manager，不给 Leader
 *
 * §10 的表就是这么分的，而这个分法有实际后果：**能起进程 = 能花钱**。
 * 一个 Leader 在自己团队内部拆解与分派已经足够了；让每个 Leader 都能 spawn
 * 新 Worker 的话，"当前有几个进程在烧额度"就不再有单一负责人（SPEC §2 约束 2：
 * 额度按账号共享，并发扇出可让全队同时停摆）。
 *
 * ## 这一组**不做**的事，以及为什么
 *
 * - **没有 `disable_agent` / `enable_agent`**。停用是人对 Agent 的一道闸门
 *   （"这个别动了"），让 Agent 自己按这道闸门，闸门就没有意义了——与 §10 不给
 *   Agent `force`、不给 `strict` 是同一条原则。人的入口是 `coagent agent disable`。
 * - **没有删除 Agent**。删掉一个 Agent 会让它名下的任务、会话、事件全部指向空气；
 *   这是需要人拍板的收纳动作。
 */

/** Manager 专属组能做的那几件事。刻意做成窄接口，而不是把整个 AgentSupervisor 传进来。 */
export interface AgentLifecyclePort {
  list(filter: {
    role?: string;
    // 引用 AgentState 而不是手写取值：手写的那一份是"新增状态时会漏改"的唯一残余点
    state?: AgentState;
  }): Promise<
    Array<{
      id: string;
      name: string;
      vendor: string;
      role: string;
      state: string;
      cwd: string;
      lastError: string | null;
      lastActiveAt: string;
    }>
  >;
  create(input: {
    name: string;
    vendor: 'claude-code' | 'codex' | 'kimi';
    cwd: string;
    role?: 'manager' | 'leader' | 'worker';
    model?: string | null;
    systemPrompt?: string | null;
    teamId?: string | null;
    projectId?: string | null;
    autoStart?: boolean;
  }): Promise<{ id: string; name: string; vendor: string; state: string; cwd: string }>;
  sleep(idOrName: string): Promise<{ id: string; name: string; state: string }>;
  wake(idOrName: string): Promise<{ id: string; name: string; state: string }>;
  get(idOrName: string): Promise<{ id: string; name: string; cwd: string; state: string }>;
  requestHuman(input: {
    agentId: string;
    question: string;
    context?: string | null;
    urgency?: 'info' | 'warn' | 'blocker';
    taskId?: string | null;
    conversationId?: string | null;
  }): Promise<void>;
}

export const MANAGER_MCP_TOOLS = [
  'list_agents',
  'spawn_worker',
  'sleep_agent',
  'wake_agent',
  'request_human',
] as const;

export function registerManagerTools(server: McpServer, ctx: ToolContext): void {
  const { lifecycle } = ctx;

  server.registerTool(
    'list_agents',
    {
      title: '列 Agent',
      description:
        '看当前 Workspace 里有哪些 Agent、各自什么状态。派单前先用它确认执行者是可用的：' +
        `状态有 ${AGENT_STATES.join(' / ')} 四种，其中 **disabled 与 error 不会被消息唤醒**——` +
        '往它们身上派单会当场失败。',
      inputSchema: {
        role: z.enum(['manager', 'leader', 'worker']).optional().describe('按角色过滤'),
        state: z.enum(AGENT_STATES).optional().describe('按状态过滤'),
      },
    },
    async ({ role, state }) =>
      guard(async () => {
        const agents = await lifecycle.list({
          ...(role !== undefined ? { role } : {}),
          ...(state !== undefined ? { state } : {}),
        });
        if (agents.length === 0) return ok('当前没有符合条件的 Agent。');
        return ok(
          [
            `共 ${agents.length} 个：`,
            '',
            ...agents.map(
              (agent) =>
                `${agent.name}（${agent.id}）[${agent.role}/${agent.vendor}] 状态 ${agent.state}` +
                `　cwd=${agent.cwd}` +
                (agent.lastError ? `　最近错误：${agent.lastError}` : ''),
            ),
            '',
            'sleeping 是正常状态（省资源，派单时内核会自动唤醒它并 resume 原会话）；',
            'disabled 是人显式停用的，error 是连续启动失败——这两种要人处理，你派单会失败。',
          ].join('\n'),
        );
      }),
  );

  server.registerTool(
    'spawn_worker',
    {
      title: '起一个 Worker',
      description:
        '注册并拉起一个新的 Worker Agent。**先用 `list_agents` 看看现有的够不够用**——' +
        '每多一个常驻 Worker 就多一份订阅额度消耗，而额度是全队共享的。' +
        '名称要唯一，人以后会用这个名字称呼它。' +
        'cwd 省略时用你自己的工作目录；**编码类任务应当显式指定仓库目录**，' +
        '因为 CLI 的会话按目录作用域，目录选错了之后每次续接都回错地方。',
      inputSchema: {
        name: z.string().min(1).max(100).describe('便利别名，唯一'),
        vendor: z
          .enum(['claude-code', 'codex'])
          .optional()
          .describe('CLI 厂商，默认 claude-code'),
        cwd: z.string().min(1).max(4096).optional().describe('工作目录（绝对路径），默认同你'),
        model: z.string().min(1).max(200).optional().describe('指定模型，默认用 CLI 自己的默认'),
        prompt: z
          .string()
          .max(100_000)
          .optional()
          .describe('身份提示词：它是谁、擅长什么。平台协议层由内核注入，你不用写'),
        projectId: z.string().min(1).max(128).optional().describe('归属项目（prj_…）'),
      },
    },
    async ({ name, vendor, cwd, model, prompt, projectId }) =>
      guard(async () => {
        const me = await lifecycle.get(ctx.agent.id);
        const created = await lifecycle.create({
          name,
          vendor: vendor ?? 'claude-code',
          cwd: cwd ?? me.cwd,
          role: 'worker',
          ...(model !== undefined ? { model } : {}),
          ...(prompt !== undefined ? { systemPrompt: prompt } : {}),
          ...(projectId !== undefined ? { projectId } : {}),
        });
        return ok(
          [
            `已起 Worker：${created.name}（${created.id}）`,
            `厂商：${created.vendor}　状态：${created.state}　cwd：${created.cwd}`,
            '',
            `现在可以 delegate_task 时把 assignee 写成 "${created.name}"。`,
          ].join('\n'),
        );
      }),
  );

  server.registerTool(
    'sleep_agent',
    {
      title: '让 Agent 休眠',
      description:
        '优雅停掉某个 Agent 的进程，会话存档保留。**这不是"辞退"**——它随时会被下一条' +
        '派单消息唤醒并 resume 回原会话原目录，上下文不丢。' +
        '用在"这个 Worker 这一阵没活干"的时候，省下常驻进程的资源。',
      inputSchema: {
        agent: z.string().min(1).max(200).describe('Agent 的 id 或名称'),
        reason: z.string().max(2000).optional().describe('为什么让它睡，会进事件日志'),
      },
    },
    async ({ agent, reason }) =>
      guard(async () => {
        const target = await lifecycle.get(agent);
        if (target.id === ctx.agent.id) {
          // 自己睡自己：进程会在这次工具调用返回之前被杀掉，调用方拿不到结果，
          // 而且 Manager 睡着之后人机频道就没人接了。明确拒绝比留一个诡异的挂起好。
          throw new CoagentError(
            'invalid_request',
            '不能让自己休眠：你的进程会在这次调用返回之前被停掉，而人机频道就没人接了。' +
              '要下线请把情况用 send_message 说给人听，由人决定。',
            { details: { agentId: ctx.agent.id } },
          );
        }
        const slept = await lifecycle.sleep(target.id);
        return ok(
          `Agent「${slept.name}」已休眠（状态 ${slept.state}）${reason ? `：${reason}` : ''}。` +
            '给它派单时内核会自动唤醒它。',
        );
      }),
  );

  server.registerTool(
    'wake_agent',
    {
      title: '唤醒 Agent',
      description:
        '把一个休眠的 Agent 拉起来并 resume 原会话。**常规派单不需要它**——' +
        'delegate_task 会自动唤醒执行者。它的真正用途是从 **error 态**恢复：' +
        '一个连续启动失败的 Agent 不会被消息唤醒，得先排掉根因再显式唤醒（重试计数会清零）。' +
        '被人停用（disabled）的唤不醒，那要人自己启用。',
      inputSchema: { agent: z.string().min(1).max(200).describe('Agent 的 id 或名称') },
    },
    async ({ agent }) =>
      guard(async () => {
        const woken = await lifecycle.wake(agent);
        return ok(`Agent「${woken.name}」已唤醒（状态 ${woken.state}），欠它的消息也已补投。`);
      }),
  );

  server.registerTool(
    'request_human',
    {
      title: '请人拍板',
      description:
        '把一件需要人决定的事放进人的收件箱。' +
        '**用在真的需要人拍板的时候**：新建团队、超出授权范围的改动、两条路都说得通而代价不同、' +
        '或者你被卡住而 Worker 也解不开。' +
        '与 send_message 的区别是它会成为一条**待办**（人的收件箱里看得见），' +
        'send_message 只是会话流里的一句话，人可能一直没看到。' +
        '**别拿它当聊天用**——每条都要占用人的注意力。',
      inputSchema: {
        question: z.string().min(1).max(4000).describe('一句话说清要人决定什么'),
        context: z.string().max(20_000).optional().describe('背景与你已经查到的东西、各选项的代价'),
        urgency: z
          .enum(['info', 'warn', 'blocker'])
          .optional()
          .describe('blocker = 没有这个决定就干不下去，默认 info'),
        taskId: z.string().min(1).max(128).optional().describe('相关任务（tsk_…），有就带上'),
        conversationId: z.string().min(1).max(128).optional().describe('相关会话（cnv_…）'),
      },
    },
    async ({ question, context, urgency, taskId, conversationId }) =>
      guard(async () => {
        await lifecycle.requestHuman({
          agentId: ctx.agent.id,
          question,
          context: context ?? null,
          ...(urgency !== undefined ? { urgency } : {}),
          taskId: taskId ?? null,
          conversationId: conversationId ?? null,
        });
        return ok(
          '已放进人的收件箱（`coagent inbox list` 看得见）。' +
            '**现在停下来等人回复**，不要自己替人拍板往下做。',
        );
      }),
  );
}
