import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { DELEGATOR_MCP_TOOLS, registerDelegatorTools } from './delegator-tools.js';
import { SPACE_MCP_TOOLS, registerSpaceTools } from './space-tools.js';
import { ASSIGNEE_MCP_TOOLS, registerAssigneeTools } from './worker-tools.js';
import type { ToolContext } from './tool-kit.js';

/**
 * 内核 MCP 工具面 —— **Leader 那一层**（06 号票；SPEC §5、§10）。
 *
 * | 来源 | 工具 |
 * |---|---|
 * | 派单方组（§10 第三行 + 04 号票的 `unblock_task`） | {@link DELEGATOR_MCP_TOOLS} |
 * | 协作空间的编排组（24 号票，给派单方） | {@link SPACE_MCP_TOOLS} |
 * | **承接方那一对**（§10 的 Worker 行） | {@link ASSIGNEE_MCP_TOOLS} |
 * | 刻意没有 | Manager 专属组（`spawn_worker` / `sleep_agent` / `wake_agent` / `list_agents` / `request_human`） |
 *
 * ## 为什么 Leader 必须同时拿到承接方那一对
 *
 * 这不是"顺手多给两个"，而是三层验收链的结构前提。SPEC §5 的链条是
 * **Leader 验 Worker → Manager 验团队总产出 → 人收最终报告**，而
 * "Manager 验团队总产出"验的就是 Manager 派给 Leader 的那个任务。
 * `accept_result` 的状态机入口只有 `submitted`（见 tasks/state-machine.ts），
 * 把任务推到 `submitted` 的只有 `submit_task`。所以 Leader 若只有派单方那一组，
 * 那个父任务**在结构上永远走不到验收**——它会停在 `in_progress` 直到被撤单，
 * 而人看到的症状是"团队明明都干完了，Manager 却一直不汇报"。
 *
 * 换句话说：**Leader 对下是派单方，对上是承接方**，工具面就是这两者的并集。
 * Manager 不同——它头顶只有人，人机频道走的是会话而不是任务，所以它没有、
 * 也不该有这一对（给了就等于允许它自己接自己派的单）。
 *
 * ## 为什么仍然没有 Manager 专属组
 *
 * 见 manager-tools.ts 顶部：**能起进程 = 能花钱**，额度按账号全局共享。
 * Leader 要人手时的正确动作是把需求说给 Manager（`send_message` 的
 * `request` / `escalate` 两档），由 Manager 决定要不要多烧一份额度。
 * 分权靠"没注册"——Leader 的工具列表里压根不存在 `spawn_worker`。
 *
 * ## 为什么这一层单独一个文件
 *
 * Manager 那一层是"派单方组 + 专属组"两段拼的，Leader 这一层是三段拼的，
 * 而三段各有各的来处（04 / 24 / 03 号票）。写在 tools.ts 里就意味着
 * 每次有人给任意一层加工具都要动那个总注册表，冲突面最大的地方偏偏最不该动。
 */

/**
 * Leader 能看到的工具全集。
 *
 * 顺序照拼装顺序写（派单方 → 空间 → 承接方），但**不要依赖它**：
 * 消费方一律排序后比对，因为"哪一组先注册"是实现细节，而工具清单是集合语义。
 * 测试据此逐一断言每一个名字（不抽查），见 manager-delegation.test.ts 的判决表。
 */
export const LEADER_MCP_TOOLS = [
  ...DELEGATOR_MCP_TOOLS,
  ...SPACE_MCP_TOOLS,
  ...ASSIGNEE_MCP_TOOLS,
] as const;

/** 把 Leader 的三段工具注册到一个 MCP server 实例上。与 {@link LEADER_MCP_TOOLS} 同源同序。 */
export function registerLeaderTools(server: McpServer, ctx: ToolContext): void {
  registerDelegatorTools(server, ctx);
  registerSpaceTools(server, ctx);
  registerAssigneeTools(server, ctx);
}
