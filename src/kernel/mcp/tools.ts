import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { DELEGATOR_MCP_TOOLS, registerDelegatorTools } from './delegator-tools.js';
import { WORKER_MCP_TOOLS, registerWorkerTools } from './worker-tools.js';
import type { ToolContext } from './tool-kit.js';

/**
 * 内核 MCP 工具面的**分权落点**（SPEC §10：三层分权）。
 *
 * | 角色 | 注册的工具集 | 谁实现 |
 * |---|---|---|
 * | `worker` | {@link WORKER_MCP_TOOLS} | worker-tools.ts（03 号票） |
 * | `leader` / `manager` | {@link DELEGATOR_MCP_TOOLS} | delegator-tools.ts（04 号票） |
 *
 * ## 分权靠"没注册"，不靠"调了再拒"
 *
 * 一个 Worker 的工具列表里根本不存在 `delegate_task`——它不会去调、不会浪费一轮
 * 额度试错、也不会因为一句"你无权"而开始猜自己该干什么。运行时再拦一道的做法
 * 在多 Agent 场景下代价高得多：模型看见工具就会用，看不见才不会。
 *
 * 后续票在这里加档：
 * - 10 号票的 Manager 专属组（`spawn_worker` / `sleep_agent` / `wake_agent` /
 *   `list_agents` / `request_human`）应当是**在派单方之上再叠一层**，
 *   只给 `manager`，不给 `leader`——§10 的表就是这么分的。
 *
 * 08 号票的 `create_project` / `close_project` 已按此叠在派单方那一层
 * （见 delegator-tools.ts），本文件的角色划分不因此改变。
 */

export { WORKER_MCP_TOOLS, registerWorkerTools } from './worker-tools.js';
export { DELEGATOR_MCP_TOOLS, registerDelegatorTools } from './delegator-tools.js';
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

/**
 * 某个角色能看到的工具全集。测试据此钉住分权边界。
 *
 * 未知角色一律按 Worker 处理：给最小权限比给最大权限安全，而且 agents 表的 role
 * 是 TEXT（后续票新增角色时不改表），出现没见过的取值并非不可能。
 */
export function toolsForRole(role: string): readonly string[] {
  return DELEGATOR_ROLES.has(role) ? DELEGATOR_MCP_TOOLS : WORKER_MCP_TOOLS;
}

/** 按角色注册工具。与 {@link toolsForRole} 共用同一份角色划分。 */
export function registerToolsForRole(server: McpServer, ctx: ToolContext): void {
  if (DELEGATOR_ROLES.has(ctx.agent.role)) registerDelegatorTools(server, ctx);
  else registerWorkerTools(server, ctx);
}
