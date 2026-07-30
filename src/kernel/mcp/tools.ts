import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { APPROVAL_MCP_TOOLS, registerApprovalTool } from './approval-tools.js';
import { DELEGATOR_MCP_TOOLS, registerDelegatorTools } from './delegator-tools.js';
import { LEADER_MCP_TOOLS, registerLeaderTools } from './leader-tools.js';
import { MANAGER_MCP_TOOLS, registerManagerTools } from './manager-tools.js';
import { SPACE_MCP_TOOLS, registerSpaceTools } from './space-tools.js';
import { WORKER_MCP_TOOLS, registerWorkerTools } from './worker-tools.js';
import type { ToolContext } from './tool-kit.js';

/**
 * 内核 MCP 工具面的**分权落点**（SPEC §10：三层分权）。
 *
 * | 角色 | 注册的工具集 | 谁实现 |
 * |---|---|---|
 * | `worker` | {@link WORKER_MCP_TOOLS} | worker-tools.ts（03 号票） |
 * | `leader` | {@link LEADER_MCP_TOOLS}（派单方组 + 空间组 + **承接方那一对**） | leader-tools.ts（06 号票，三段都是复用） |
 * | `manager` | 派单方组 + 空间组 **+** {@link MANAGER_MCP_TOOLS} | 再叠一层 manager-tools.ts（10 号票） |
 *
 * ## 三层是三种形状，不是一条包含链
 *
 * Manager ⊅ Leader：Leader 有 `ack_task` / `submit_task` 而 Manager 没有。
 * 理由见 leader-tools.ts —— Leader **对上是承接方**（Manager 派给它的那个任务
 * 要由它交上去，Manager 才验得了团队总产出），而 Manager 头顶只有人，
 * 人机频道走的是会话不是任务。给 Manager 这一对等于允许它自己接自己派的单。
 *
 * ## 协作空间的编排组也叠在派单方那一层（24 号票）
 *
 * `create_space` / `add_space_member` / `remove_space_member` / `list_spaces` 属于
 * **Agent 的编排入口**，与人的编排入口（CLI / REST）写同一张权威成员表。
 * 它给派单方而不给 Worker：让最底层的执行者自行扩大可达范围，等于"谁能跟谁说话"
 * 这件事没有负责人。分权仍然靠"没注册"——Worker 的工具列表里压根不存在它们。
 *
 * ## 分权靠"没注册"，不靠"调了再拒"
 *
 * 一个 Worker 的工具列表里根本不存在 `delegate_task`——它不会去调、不会浪费一轮
 * 额度试错、也不会因为一句"你无权"而开始猜自己该干什么。运行时再拦一道的做法
 * 在多 Agent 场景下代价高得多：模型看见工具就会用，看不见才不会。
 *
 * ## 为什么 Manager 那一组是"叠加"而不是"另一套"
 *
 * §10 的表把 `spawn_worker` / `sleep_agent` / `wake_agent` / `list_agents` /
 * `request_human` 只给了 `manager`，而 Manager 同时也是派单方——它要派单要验收。
 * 做成两套互斥的列表就得把派单方那十一个工具在 manager-tools 里再声明一遍，
 * 而那份副本迟早与 delegator-tools 分叉。
 *
 * 08 号票的 `create_project` / `close_project` 叠在派单方那一层（见 delegator-tools.ts），
 * Leader 与 Manager 共享；本文件的角色划分不因此改变。
 */

export { APPROVAL_MCP_TOOLS, registerApprovalTool } from './approval-tools.js';
export { WORKER_MCP_TOOLS, ASSIGNEE_MCP_TOOLS, registerWorkerTools } from './worker-tools.js';
export { DELEGATOR_MCP_TOOLS, registerDelegatorTools } from './delegator-tools.js';
export { LEADER_MCP_TOOLS, registerLeaderTools } from './leader-tools.js';
export { MANAGER_MCP_TOOLS, registerManagerTools } from './manager-tools.js';
export { SPACE_MCP_TOOLS, registerSpaceTools } from './space-tools.js';
export type { AgentLifecyclePort } from './manager-tools.js';
export type { ToolContext } from './tool-kit.js';
export type { WorkerToolContext } from './worker-tools.js';
export type { DelegatorToolContext } from './delegator-tools.js';

/** Manager 的形状：派单方组 + 空间组 + 专属组（SPEC §10 的角色表，逐行叠加）。 */
export const MANAGER_ROLE_TOOLS = [
  ...DELEGATOR_MCP_TOOLS,
  ...SPACE_MCP_TOOLS,
  ...MANAGER_MCP_TOOLS,
] as const;

/**
 * 三层分权的**唯一真相**：角色 → （工具清单，注册函数）。
 *
 * 一行一角色，是为了让"清单"与"注册"在阅读时贴在一起，改一个必然看见另一个。
 * **但这只是让分叉难发生，不是让它不可能**：这一行配的是一个数组加一个独立的
 * 函数，没有任何东西在类型上阻止 `LEADER_MCP_TOOLS` 多出一个
 * `registerLeaderTools` 从不注册的名字。真正的执法者是
 * `manager-delegation.test.ts` 里那条"打真 MCP 端点 listTools，三层逐层与清单
 * 逐字对齐"的测试——分叉的症状只在运行时出现（某个角色的 Agent 静静地少了一个
 * 能力，不报任何错），所以它必须由一条真的连上去问一遍的测试兜住。
 *
 * 05→06 这一版尤其容易分叉：Leader 的形状从"Manager 的子集"变成了"另一种形状"
 * （多了承接方那一对），靠两个布尔集合判断已经表达不了它。
 *
 * ## 审批桥（15 号票）不按角色分，所以它不进这张表
 *
 * `approvalBridge` 打开时，工具面上会多出 {@link APPROVAL_MCP_TOOLS}。它**不属于
 * 这张分权表**——表说的是"这个角色能对平台做什么"，而审批桥是 CLI 自己
 * 在需要授权时回调的通道，是限制 Agent 的装置而不是它的职权（见 approval-tools.ts）。
 * 它出不出现只取决于平台策略与这家 CLI 的能力，与 worker / leader / manager 无关，
 * 所以刻意做成一个正交的开关（`toolsForRole` 的 options 参数、
 * `registerToolsForRole` 里表分发之前的那一行）而不是往三份名单里各塞一遍。
 */
const ROLE_TOOLING: ReadonlyMap<
  string,
  { tools: readonly string[]; register: (server: McpServer, ctx: ToolContext) => void }
> = new Map([
  ['manager', { tools: MANAGER_ROLE_TOOLS as readonly string[], register: registerManagerRoleTools }],
  ['leader', { tools: LEADER_MCP_TOOLS as readonly string[], register: registerLeaderTools }],
  ['worker', { tools: WORKER_MCP_TOOLS as readonly string[], register: registerWorkerTools }],
]);

function registerManagerRoleTools(server: McpServer, ctx: ToolContext): void {
  registerDelegatorTools(server, ctx);
  registerSpaceTools(server, ctx);
  registerManagerTools(server, ctx);
}

/**
 * 未知角色按 Worker 处理：给最小权限比给最大权限安全，而且 agents 表的 role
 * 是 TEXT（后续票新增角色时不改表），出现没见过的取值并非不可能。
 */
const FALLBACK_TOOLING = ROLE_TOOLING.get('worker')!;

/** 某个角色能看到的工具全集。测试据此钉住分权边界（逐一断言，不抽查）。 */
export function toolsForRole(
  role: string,
  options: { approvalBridge?: boolean } = {},
): readonly string[] {
  const base = (ROLE_TOOLING.get(role) ?? FALLBACK_TOOLING).tools;
  return options.approvalBridge === true ? [...base, ...APPROVAL_MCP_TOOLS] : base;
}

/**
 * 按角色注册工具。与 {@link toolsForRole} 共用同一张表（分叉由测试兜住，见上）。
 *
 * 审批桥的开关不在这里判——`ctx.approvals` 是不是 null 由 approvals/gate.ts 决定，
 * 这里只照着它做（{@link registerApprovalTool} 收到 null 直接返回）。
 */
export function registerToolsForRole(server: McpServer, ctx: ToolContext): void {
  registerApprovalTool(server, ctx);
  (ROLE_TOOLING.get(ctx.agent.role) ?? FALLBACK_TOOLING).register(server, ctx);
}
