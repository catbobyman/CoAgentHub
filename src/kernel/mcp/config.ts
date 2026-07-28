/**
 * 注入给 Agent 的 MCP 配置（SPEC §10：Agent 操作平台的唯一状态通道）。
 *
 * ## 为什么走 HTTP 而不是 stdio
 *
 * 内核本来就是一个常驻 HTTP 服务（SPEC §11），MCP 端点挂在同一个进程上等于零新增进程。
 * 若用 stdio，每个 Agent 都要再起一个中转子进程，而那个子进程还得反过来连内核——
 * 多一层进程就多一层"它挂了怎么办"，对 3-8 个 Worker 的规模完全不划算。
 *
 * ## token 是身份，不只是密码
 *
 * 端点是全体 Agent 共用的一条 URL，内核必须知道"这次调用是谁发的"，
 * 否则 `ack_task` / `submit_task` 无从判断调用方是不是该任务的执行者。
 * 所以 token 一 Agent 一份，并走**路径段**而不是 header——
 * 各家 CLI 对 MCP 配置里自定义 header 的支持程度不一（SPEC §2 约束 3 的同类问题），
 * 而 URL 是三家都必然支持的。
 */

/** MCP server 在 Agent 侧的名字。适配器据此校验"注入的 MCP 真的连上了"。 */
export const MCP_SERVER_NAME = 'coagenthub';

/** 端点路径前缀。REST 路由与配置构造共用，避免两处写死不同的字符串。 */
export const MCP_ROUTE_PREFIX = '/mcp';

export function mcpEndpointUrl(baseUrl: string, token: string): string {
  return `${baseUrl.replace(/\/+$/, '')}${MCP_ROUTE_PREFIX}/${encodeURIComponent(token)}`;
}

/**
 * 构造 `--mcp-config` 的内容。
 *
 * 适配器会把它写成临时文件再传路径（见 claude-code/adapter.ts 里关于
 * "自由文本一律走文件"的说明），并附带 `--strict-mcp-config`，
 * 保证用户机器上的 .mcp.json 不会悄悄混进 Worker 的工具面。
 */
export function buildMcpConfig(baseUrl: string, token: string): Record<string, unknown> {
  return {
    mcpServers: {
      [MCP_SERVER_NAME]: {
        type: 'http',
        url: mcpEndpointUrl(baseUrl, token),
      },
    },
  };
}
