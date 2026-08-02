import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { CoagentError } from '../../shared/errors.js';
import { AGENT_STATES, type AgentState } from '../agents/types.js';
import { defaultAgentName } from '../teams/service.js';
import { guard, idempotencyArg, ok, type ToolContext } from './tool-kit.js';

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
 * ## 对 SPEC 的一处补齐：`spawn_worker` 也能起 Leader（06 号票）
 *
 * §5 的字面是"Manager 可从既有模板自主实例化/休眠 **Worker**"。但 §5 同时要求
 * "有 Leader 的团队，Manager 把活派给 Leader"，而团队模板里的 leader 成员位起初
 * 是没有实例的——Manager 若起不出 Leader，那条规矩就永远触发不了：它眼前只有
 * 一队 Worker，只能自己直接派，也就是**规格自己把不越级堵死了**。
 *
 * 所以这里放行 leader 成员位，但**只经模板那条路**（手写身份分支仍写死
 * `role: 'worker'`）：Leader 是团队的组织结构，它该跟团队一起被人看见、被 git
 * 管起来。"建新团队 / 加新成员"依然必须经 `request_human`，那一条没有松动。
 * 一个团队只能有一个活着的 Leader，执法在迁移 009 的唯一索引上。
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
  create(
    input: {
      name: string;
      vendor: 'claude-code' | 'codex' | 'kimi';
      /** 省略时平台分配 per-Agent 稳定家目录（07 号票路线 C），见 spawn_worker 的描述 */
      cwd?: string;
      role?: 'manager' | 'leader' | 'worker';
      model?: string | null;
      systemPrompt?: string | null;
      teamId?: string | null;
      projectId?: string | null;
      autoStart?: boolean;
    },
    /** 幂等与调用方（SPEC §10）：给了 key 的重放返回同一个 Agent，不再重建。 */
    options?: { actor?: string; idempotencyKey?: string | null },
  ): Promise<{ id: string; name: string; vendor: string; state: string; cwd: string }>;
  sleep(
    idOrName: string,
    reason?: string | null,
    /** 幂等与调用方（SPEC §10）：同键重放不重做停进程那一套。 */
    options?: { actor?: string; idempotencyKey?: string | null },
  ): Promise<{ id: string; name: string; state: string }>;
  wake(
    idOrName: string,
    /** 幂等与调用方（SPEC §10）：同键重放不重做拉起与补投。 */
    options?: { actor?: string; idempotencyKey?: string | null },
  ): Promise<{ id: string; name: string; state: string }>;
  get(idOrName: string): Promise<{ id: string; name: string; cwd: string; state: string }>;
  requestHuman(input: {
    agentId: string;
    question: string;
    context?: string | null;
    urgency?: 'info' | 'warn' | 'blocker';
    taskId?: string | null;
    conversationId?: string | null;
    /** 幂等键：同键重放不再往人的收件箱里塞第二条一模一样的待办 */
    idempotencyKey?: string | null;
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
      title: '按模板起一个团队成员（Worker 或 Leader）',
      description:
        '注册并拉起一个新的 Agent。**先用 `list_agents` 看看现有的够不够用**——' +
        '每多一个常驻进程就多一份订阅额度消耗，而额度是全队共享的。' +
        '\n\n**两条路，优先走模板那条：**' +
        '\n1. **按团队模板实例化（推荐）**：给 `team` + `member`，内核照 `team.yaml` 取厂商、' +
        '模型、**角色**与身份提示词（`prompts/<成员>.md`）把它起出来。这些文件是**人维护的资产**——' +
        '人改了提示词，下次重起的它就是新版本。名字默认 `<团队>-<成员>`。' +
        '\n   **模板里角色是 leader 的成员位，这条路会把 Team Leader 起出来**：' +
        '一个团队要开工而它的 Leader 还没实例化时，先起 Leader，再把整块活派给它，' +
        '由它在团队内部拆解与分派。一个团队只能有一个活着的 Leader。' +
        '\n2. **手写身份起一个通用 Worker**：给 `name`（+ 可选 `vendor` / `prompt`）。' +
        '这份身份只活在这一个 Agent 上，人在文件里看不到它，**角色一律是 worker**——' +
        '要 Leader 就必须走模板那条，因为 Leader 是团队的组织结构。临时活才用这条。' +
        '\n\n**没有"建新团队/新成员"的工具**——那要经 `request_human` 问人（SPEC §5）。' +
        '\n\ncwd **通常省略**：平台会给它一个专属的稳定家目录（~/.coagenthub/agents/<id>/，' +
        '永不变、永不在任务收尾时删除）。编码任务的代码现场是任务的 git worktree，' +
        '绝对路径随派单消息给出，**不要**为此把 cwd 指到仓库目录——所有 Worker 共用同一个' +
        'cwd 会破坏各 CLI 按目录作用域的会话存档。只有确知自己在做什么时才显式给。',
      inputSchema: {
        name: z
          .string()
          .min(1)
          .max(100)
          .optional()
          .describe('便利别名，唯一。按模板实例化时可省，默认 `<团队>-<成员>`'),
        team: z.string().min(1).max(64).optional().describe('团队模板名（目录名），与 member 配对使用'),
        member: z.string().min(1).max(64).optional().describe('模板里的成员名，与 team 配对使用'),
        vendor: z
          .enum(['claude-code', 'codex'])
          .optional()
          .describe('CLI 厂商，默认 claude-code。按模板实例化时不要给——厂商写在模板里'),
        cwd: z
          .string()
          .min(1)
          .max(4096)
          .optional()
          .describe('工作目录（绝对路径）。省略 = 平台分配 per-Agent 稳定家目录（推荐）'),
        model: z
          .string()
          .min(1)
          .max(200)
          .optional()
          .describe('指定模型，默认用 CLI 自己的默认。按模板实例化时不要给'),
        prompt: z
          .string()
          .max(100_000)
          .optional()
          .describe(
            '身份提示词：它是谁、擅长什么。平台协议层与动态层由内核注入，你不用写。' +
              '按模板实例化时不要给——身份在模板文件里',
          ),
        projectId: z.string().min(1).max(128).optional().describe('归属项目（prj_…）'),
        idempotencyKey: idempotencyArg,
      },
    },
    async ({ name, team, member, vendor, cwd, model, prompt, projectId, idempotencyKey }) =>
      guard(async () => {
        // team / member 必须成对：只给一个是最容易犯的错，而"静默忽略另一半"
        // 会退化成手写模式起一个没有身份的 Worker，且不报错。
        if ((team === undefined) !== (member === undefined)) {
          throw new CoagentError(
            'invalid_request',
            'team 与 member 要成对给：team 是团队目录名，member 是那个团队 team.yaml 里的成员名。' +
              '只给一个的话内核无从知道该照哪份身份提示词起它。',
            { details: { team: team ?? null, member: member ?? null } },
          );
        }

        if (team !== undefined && member !== undefined) {
          // 模板路径下，厂商/模型/身份都来自文件。允许这些参数覆盖等于让 Agent
          // 悄悄绕过人维护的模板，而人在文件里看不到这次覆盖——那正是模板作为
          // "可携带资产"要防的漂移。所以显式拒绝，不静默忽略。
          const overrides = [
            vendor !== undefined ? 'vendor' : null,
            model !== undefined ? 'model' : null,
            prompt !== undefined ? 'prompt' : null,
          ].filter((field): field is string => field !== null);
          if (overrides.length > 0) {
            throw new CoagentError(
              'invalid_request',
              `按模板实例化时不能同时给 ${overrides.join(' / ')}：厂商、模型与身份提示词都写在模板文件里` +
                `（~/.coagenthub/teams/${team}/）。要改它们请 request_human 让人改文件——` +
                '那样改动才会留在资产里，下次起人还生效。',
              { details: { team, member, overrides } },
            );
          }
          // 幂等重放（SPEC §10）：实例化的幂等落在服务层 Agent 创建那一环
          // （监督者的 agent_create 守卫），但模板路径走的是 TeamAssetService.instantiate，
          // 它不认幂等键——所以这里先按"这次调用会用的名字"查一次：已存在就说明
          // 是重放，直接回同一个 Agent，而不是再跑一遍 instantiate 撞名称冲突。
          // 名字是唯一的（agents 表唯一约束），"同名字 = 同一个 Agent"成立。
          //
          // 名字计算与 instantiate 同一份算法（判据一份，11 号票评审）：
          // `(显式名 ?? defaultAgentName(团队, 成员)).trim()`。各写一份的话，
          // 预查名与实例化名会在边界输入（首尾空白）上错开，重放就此 miss。
          const agentName = (name ?? defaultAgentName(team, member)).trim();
          if (idempotencyKey !== undefined) {
            const existing = await lifecycle.get(agentName).catch(() => null);
            if (existing !== null) {
              return ok(
                `幂等命中：Agent ${existing.name}（${existing.id}）已经存在（状态 ${existing.state}），` +
                  '本次是同一键的重放，没有重复实例化。' +
                  `现在可以 delegate_task 时把 assignee 写成 "${existing.name}"。`,
              );
            }
          }
          // 残留登记（11 号票评审）：预查与 instantiate 之间没有锁（TOCTOU）。
          // 两个并发的同键调用可能双双 miss、各跑一遍 instantiate——此时靠监督者
          // 按名字的 create 串行链 + 名称唯一约束兜底：只建得出一个，第二个撞
          // conflict 报错，不会静默默认出两个同名 Agent。要把"并发重放也返回同一
          // 个"做满，得让 instantiate 本身认幂等键，那超出本次修复范围。
          const result = await ctx.teams.instantiate({
            team,
            member,
            ...(name !== undefined ? { name } : {}),
            // 省略时不补 Manager 的 cwd——监督者会分配 per-Agent 家目录（07 号票路线 C）。
            // 让所有 Worker 共用 Manager 的 cwd 正是这条路线要修掉的隐患（设计 §三红利 1）。
            ...(cwd !== undefined ? { cwd } : {}),
            ...(projectId !== undefined ? { projectId } : {}),
            actor: `agent:${ctx.agent.id}`,
          });
          return ok(
            [
              `已按模板实例化：团队「${result.team.title}」（${result.team.name}）的成员 ${result.member.name}`,
              `→ Agent ${result.agent.name}（${result.agent.id}）`,
              `厂商：${result.agent.vendor}　角色：${result.agent.role}　状态：${result.agent.state}　cwd：${result.agent.cwd}`,
              `身份提示词取自 ${result.member.promptFile}（${result.member.identityPrompt.length} 字），` +
                '人改这个文件即生效，你不必也不该复述它的内容。',
              '',
              `现在可以 delegate_task 时把 assignee 写成 "${result.agent.name}"。`,
            ].join('\n'),
          );
        }

        if (name === undefined) {
          throw new CoagentError(
            'invalid_request',
            '要么给 name（手写身份起一个通用 Worker），要么给 team + member（按模板实例化）。' +
              '两个都没给的话内核不知道该起谁。',
          );
        }

        const created = await lifecycle.create(
          {
            name,
            vendor: vendor ?? 'claude-code',
            // cwd 省略 = 平台分配 per-Agent 家目录；见工具描述
            ...(cwd !== undefined ? { cwd } : {}),
            role: 'worker',
            ...(model !== undefined ? { model } : {}),
            ...(prompt !== undefined ? { systemPrompt: prompt } : {}),
            ...(projectId !== undefined ? { projectId } : {}),
          },
          // 服务层幂等（SPEC §10）：同键重放返回同一个 Agent，不再重建
          {
            actor: `agent:${ctx.agent.id}`,
            ...(idempotencyKey !== undefined ? { idempotencyKey } : {}),
          },
        );
        return ok(
          [
            `已起 Worker：${created.name}（${created.id}）`,
            `厂商：${created.vendor}　状态：${created.state}　cwd：${created.cwd}`,
            '',
            `现在可以 delegate_task 时把 assignee 写成 "${created.name}"。`,
            '提醒：这是手写身份的临时 Worker，人在团队文件里看不到它。' +
              '如果这类活以后还会有，用 request_human 请人把它加进某个团队模板。',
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
        idempotencyKey: idempotencyArg,
      },
    },
    async ({ agent, reason, idempotencyKey }) =>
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
        const slept = await lifecycle.sleep(target.id, reason ?? null, {
          actor: `agent:${ctx.agent.id}`,
          ...(idempotencyKey !== undefined ? { idempotencyKey } : {}),
        });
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
      inputSchema: {
        agent: z.string().min(1).max(200).describe('Agent 的 id 或名称'),
        idempotencyKey: idempotencyArg,
      },
    },
    async ({ agent, idempotencyKey }) =>
      guard(async () => {
        const woken = await lifecycle.wake(agent, {
          actor: `agent:${ctx.agent.id}`,
          ...(idempotencyKey !== undefined ? { idempotencyKey } : {}),
        });
        return ok(`Agent「${woken.name}」已唤醒（状态 ${woken.state}），欠它的消息也已补投。`);
      }),
  );

  server.registerTool(
    'request_human',
    {
      title: '请人拍板',
      description:
        '把一件需要人决定的事放进人的收件箱。' +
        '**用在真的需要人拍板的时候**：' +
        '**新建团队 / 新建模板 / 往模板里加成员 / 改成员的厂商或身份提示词**（SPEC §5 要求这几件必须经人，' +
        '你没有对应工具，把要什么、为什么说清楚交给人去改文件）、' +
        '超出授权范围的改动、两条路都说得通而代价不同、或者你被卡住而 Worker 也解不开。' +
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
        idempotencyKey: idempotencyArg,
      },
    },
    async ({ question, context, urgency, taskId, conversationId, idempotencyKey }) =>
      guard(async () => {
        await lifecycle.requestHuman({
          agentId: ctx.agent.id,
          question,
          context: context ?? null,
          ...(urgency !== undefined ? { urgency } : {}),
          taskId: taskId ?? null,
          conversationId: conversationId ?? null,
          idempotencyKey: idempotencyKey ?? null,
        });
        return ok(
          '已放进人的收件箱（`coagent inbox list` 看得见）。' +
            '**现在停下来等人回复**，不要自己替人拍板往下做。',
        );
      }),
  );
}
