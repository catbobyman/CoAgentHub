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
/** 模板作者为某个成员声明的额外 MCP server（SPEC §9.3：可选 MCP 工具）。 */
export interface ExtraMcpServer {
  name: string;
  url: string;
}

export function buildMcpConfig(
  baseUrl: string,
  token: string,
  extraServers: readonly ExtraMcpServer[] = [],
): Record<string, unknown> {
  const servers: Record<string, unknown> = {
    [MCP_SERVER_NAME]: {
      type: 'http',
      url: mcpEndpointUrl(baseUrl, token),
    },
  };
  // 内核工具面**先写**、模板的后写，但同名不许覆盖它——teams/schema.ts 已经在
  // 校验层挡掉了叫 coagenthub 的 server，这里再兜一道：它是 Agent 改变平台状态的
  // 唯一通道，被模板换掉的话，症状是"这个 Worker 的提交全部落到别处去了"。
  for (const server of extraServers) {
    if (server.name === MCP_SERVER_NAME) continue;
    servers[server.name] = { type: 'http', url: server.url };
  }
  return { mcpServers: servers };
}
