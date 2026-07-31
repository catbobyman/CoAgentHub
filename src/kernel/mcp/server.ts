import type { Express, Request, Response } from 'express';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { CoagentError, toCoagentError, toErrorPayload } from '../../shared/errors.js';
import { VERSION } from '../../shared/version.js';
import type { AgentStore } from '../agents/store.js';
import type { ProjectService } from '../projects/service.js';
import type { CollaborationSpaceService } from '../spaces/service.js';
import type { TaskService } from '../tasks/service.js';
import type { TeamAssetService } from '../teams/service.js';
import { MCP_ROUTE_PREFIX, MCP_SERVER_NAME } from './config.js';
import { registerToolsForRole } from './tools.js';
import type { AgentLifecyclePort } from './manager-tools.js';
import type { ApprovalGate } from '../approvals/gate.js';
import type { ApprovalPort } from '../approvals/service.js';
import type { AgentTurnCorrelation } from '../agents/supervisor.js';

/**
 * 内核 MCP server（SPEC §10、§11：MCP server 与 REST/WS 同进程）。
 *
 * ## 无状态：一次请求一个 server 实例
 *
 * MCP 的 Streamable HTTP 有「有会话」与「无会话」两种模式。这里选无会话：
 * 内核本身已经把全部状态放在 PostgreSQL 里了（SPEC §6：内核重启后靠 DB 对账恢复），
 * 再在 MCP 层维护一份内存会话表，就等于多了一份**重启即丢**的状态——
 * Agent 会在内核重启后拿着一个服务端已经不认识的 session id 反复被拒。
 * 无会话模式下每次调用自带 token、自证身份，内核重启对 Agent 完全透明。
 *
 * 代价是每次请求 new 一个 McpServer（注册该角色的工具集），实测可忽略。
 *
 * ## 身份在路径上
 *
 * `POST /mcp/<token>`：token 一 Agent 一份，落在它自己的 `--mcp-config` 里。
 * 认不出 token 一律 401 —— 不能默认成"某个 Agent"，那会让串台变成静默的。
 */

export interface McpRoutesOptions {
  taskService: TaskService;
  /** 派单方的 create_project / close_project 落在它上（08 号票） */
  projectService: ProjectService;
  /** 派单方的编排组 create_space / add_space_member / … 落在它上（24 号票） */
  spaceService: CollaborationSpaceService;
  /** Manager 专属组的 spawn_worker / sleep_agent / wake_agent / request_human（10 号票） */
  lifecycle: AgentLifecyclePort;
  /** Manager 的 spawn_worker 按模板实例化 Worker 落在它上（05 号票） */
  teamService: TeamAssetService;
  agentStore: AgentStore;
  /**
   * 逐操作审批网关（15 号票）。给了才可能在工具面上挂审批桥。
   *
   * 不给 = 平台没有逐操作审批这回事。这与 `approvalMode: 'off'` 的效果相同，
   * 而且**不会造成"传了旗标却没有工具"的分叉**——监督者问的是同一个网关对象，
   * 网关不在时它同样不会给 CLI 传 `--permission-prompt-tool`（见 approvals/gate.ts）。
   */
  approvals?: ApprovalGate;
  /**
   * 在审批工具真正被调用的那一刻取当前回合，而不是在 Agent/MCP server 创建时快照。
   * B 消息排队期间 A 回合仍可能发起审批，快照队尾会把结论串到 B 的会话。
   */
  turnCorrelationFor?: (agentId: string) => AgentTurnCorrelation | null;
  onError?: (error: unknown) => void;
}

function correlateApprovalPort(
  port: ApprovalPort | null,
  agentId: string,
  correlationFor: McpRoutesOptions['turnCorrelationFor'],
): ApprovalPort | null {
  if (port === null) return null;
  if (correlationFor === undefined) {
    throw new CoagentError(
      'internal',
      '逐操作审批已启用，但 MCP 工具面没有装配当前回合关联读取器。',
    );
  }
  return {
    request: (input) => {
      const correlation = correlationFor(agentId);
      return port.request({
        ...input,
        ...(correlation?.conversationId
          ? { conversationId: correlation.conversationId }
          : {}),
        ...(correlation?.taskId ? { sourceTaskId: correlation.taskId } : {}),
        ...(correlation !== null ? { sourceMessageSeq: correlation.messageSeq } : {}),
      });
    },
  };
}

/** 起一个只服务这一次调用的 MCP server。 */
async function handleMcpRequest(
  req: Request,
  res: Response,
  options: McpRoutesOptions,
): Promise<void> {
  const token = String(req.params.token ?? '');
  const agent = await options.agentStore.findByMcpToken(token);
  if (agent === null) {
    // 状态码由 shared/errors.ts 的登记表给出，不在这里手写数字——
    // 手写会让同一个码在不同端点上映射到不同状态。
    const error = new CoagentError(
      'unauthorized',
      '内核工具面拒绝了这次调用：凭据无法对应到任何 Agent。' +
        '通常是该 Agent 已被删除，或用的是过期的 MCP 配置文件。',
    );
    res.status(error.httpStatus).json(toErrorPayload(error));
    return;
  }

  const server = new McpServer(
    { name: MCP_SERVER_NAME, version: VERSION },
    {
      instructions:
        '这是 CoAgenthub 内核的工具面，也是你改变平台状态的唯一通道。' +
        '任务状态只能经这些工具迁移——你直接改文件不会改变任务状态。',
    },
  );
  const approvalPort = correlateApprovalPort(
    options.approvals?.portFor(agent.vendor) ?? null,
    agent.id,
    options.turnCorrelationFor,
  );
  // 三层分权在这里落地（SPEC §10）：你看得见哪些工具，取决于你的角色。
  // 认不出的角色按 Worker 处理——给最小权限，见 tools.ts。
  registerToolsForRole(server, {
    agent,
    taskService: options.taskService,
    projectService: options.projectService,
    spaceService: options.spaceService,
    lifecycle: options.lifecycle,
    teams: options.teamService,
    turnCorrelation: options.turnCorrelationFor?.(agent.id) ?? null,
    // 审批桥挂不挂由网关判（判据与监督者传不传旗标的那一处是同一个函数）。
    // `?? null` 只表达"平台没装审批这回事"，不是一个可以忘的默认值——
    // 忘了装的后果与 approvalMode: 'off' 完全相同，而监督者也不会传旗标。
    approvals: approvalPort,
  });

  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
  // 连接一旦断开就把这次的 server/transport 收掉，否则每个请求都会漏一份
  res.on('close', () => {
    void transport.close().catch(() => undefined);
    void server.close().catch(() => undefined);
  });

  await server.connect(transport);
  await transport.handleRequest(req, res, req.body);
}

/**
 * 把 MCP 端点挂到内核的 express 应用上。
 *
 * 只接 POST：无会话模式下不需要服务端推流（GET/SSE）也不需要会话销毁（DELETE），
 * 明确回 405 比留一个半开的端点好——客户端会立刻退回纯 POST 模式。
 */
export function registerMcpRoutes(app: Express, options: McpRoutesOptions): void {
  const route = `${MCP_ROUTE_PREFIX}/:token`;

  app.post(route, (req: Request, res: Response) => {
    handleMcpRequest(req, res, options).catch((error) => {
      options.onError?.(error);
      if (res.headersSent) return;
      const coagent = toCoagentError(error);
      res.status(coagent.httpStatus).json(toErrorPayload(coagent));
    });
  });

  for (const method of ['get', 'delete'] as const) {
    app[method](route, (_req: Request, res: Response) => {
      const error = new CoagentError(
        'method_not_allowed',
        '内核 MCP 端点是无会话的，只接受 POST（不提供服务端推流与会话销毁）。',
      );
      res.status(error.httpStatus).json(toErrorPayload(error));
    });
  }
}
