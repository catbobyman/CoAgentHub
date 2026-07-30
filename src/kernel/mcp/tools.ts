import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { APPROVAL_MCP_TOOLS, registerApprovalTool } from './approval-tools.js';
import { DELEGATOR_MCP_TOOLS, registerDelegatorTools } from './delegator-tools.js';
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
 * | `leader` | {@link DELEGATOR_MCP_TOOLS} + {@link SPACE_MCP_TOOLS} | delegator-tools.ts（04 号票）+ space-tools.ts（24 号票） |
 * | `manager` | 派单方组 **+** {@link MANAGER_MCP_TOOLS} | 再叠一层 manager-tools.ts（10 号票） |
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
export { WORKER_MCP_TOOLS, registerWorkerTools } from './worker-tools.js';
export { DELEGATOR_MCP_TOOLS, registerDelegatorTools } from './delegator-tools.js';
export { MANAGER_MCP_TOOLS, registerManagerTools } from './manager-tools.js';
export { SPACE_MCP_TOOLS, registerSpaceTools } from './space-tools.js';
export type { AgentLifecyclePort } from './manager-tools.js';
export type { ToolContext } from './tool-kit.js';
export type { WorkerToolContext } from './worker-tools.js';
export type { DelegatorToolContext } from './delegator-tools.js';

/**
 * 哪些角色算"派单方"。
 *
 * 这个集合是**分权的唯一真相**：工具清单与注册两处都从它派生。
 * 写成两份（一个 switch 一个 if）的话，06 号票加 Leader 的变体角色时
 * 会出现"列表里说有、实际没注册"这种只在运行时才暴露的分叉。
 */
const DELEGATOR_ROLES: ReadonlySet<string> = new Set(['manager', 'leader']);

/** Manager 专属那一层（SPEC §10：只给 manager，不给 leader）。 */
const MANAGER_ROLES: ReadonlySet<string> = new Set(['manager']);

/**
 * 某个角色能看到的工具全集。测试据此钉住分权边界。
 *
 * 未知角色一律按 Worker 处理：给最小权限比给最大权限安全，而且 agents 表的 role
 * 是 TEXT（后续票新增角色时不改表），出现没见过的取值并非不可能。
 *
 * ## 审批桥（15 号票）不按角色分，所以它是一个独立参数
 *
 * `approvalBridge` 打开时，工具面上会多出 {@link APPROVAL_MCP_TOOLS}。它**不属于
 * 这张分权表**——那张表说的是"这个角色能对平台做什么"，而审批桥是 CLI 自己
 * 在需要授权时回调的通道，是限制 Agent 的装置而不是它的职权（见 approval-tools.ts）。
 * 它出不出现只取决于平台策略与这家 CLI 的能力，与 worker / leader / manager 无关，
 * 所以刻意做成一个正交的开关而不是往三份名单里各塞一遍。
 */
export function toolsForRole(
  role: string,
  options: { approvalBridge?: boolean } = {},
): readonly string[] {
  const base = !DELEGATOR_ROLES.has(role)
    ? ([...WORKER_MCP_TOOLS] as string[])
    : MANAGER_ROLES.has(role)
      ? [...DELEGATOR_MCP_TOOLS, ...SPACE_MCP_TOOLS, ...MANAGER_MCP_TOOLS]
      : [...DELEGATOR_MCP_TOOLS, ...SPACE_MCP_TOOLS];
  return options.approvalBridge === true ? [...base, ...APPROVAL_MCP_TOOLS] : base;
}

/**
 * 按角色注册工具。与 {@link toolsForRole} 共用同一份角色划分。
 *
 * 审批桥的开关不在这里判——`ctx.approvals` 是不是 null 由 approvals/gate.ts 决定，
 * 这里只照着它做（{@link registerApprovalTool} 收到 null 直接返回）。
 */
export function registerToolsForRole(server: McpServer, ctx: ToolContext): void {
  registerApprovalTool(server, ctx);
  if (!DELEGATOR_ROLES.has(ctx.agent.role)) {
    registerWorkerTools(server, ctx);
    return;
  }
  registerDelegatorTools(server, ctx);
  registerSpaceTools(server, ctx);
  if (MANAGER_ROLES.has(ctx.agent.role)) registerManagerTools(server, ctx);
}
