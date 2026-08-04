import express, { type Express, type NextFunction, type Request, type Response } from 'express';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import type { EventLog } from '../events/event-log.js';
import { CoagentError, toCoagentError, toErrorPayload } from '../../shared/errors.js';
import { installChineseZodMessages } from '../../shared/zod-i18n.js';
import { configFilePath } from '../../shared/paths.js';
import { appendEventSchema, eventQuerySchema, parseOrThrow } from './schemas.js';
import {
  GUI_SESSION_COOKIE,
  deriveGuiSessionToken,
  kernelAuthMiddleware,
  type KernelCredential,
} from './auth.js';
import { GuiTicketStore } from './gui-tickets.js';
import { registerAgentRoutes } from './agent-routes.js';
import { registerProjectRoutes } from './project-routes.js';
import type { ProjectDagObserver } from '../observers/plan-observer.js';
import { registerRepoRoutes } from './repo-routes.js';
import { registerSpaceRoutes } from './space-routes.js';
import { registerTaskRoutes } from './task-routes.js';
import { registerTeamRoutes } from './team-routes.js';
import { registerEmergencyRoutes } from './emergency-routes.js';
import { registerQuotaRoutes, type QuotaPoolsPort } from './quota-routes.js';
import { registerMcpRoutes } from '../mcp/server.js';
import type { AgentSupervisor } from '../agents/supervisor.js';
import type { AgentTurnCorrelation } from '../agents/supervisor.js';
import type { AgentLifecyclePort } from '../mcp/manager-tools.js';
import type { AgentStore } from '../agents/store.js';
import type { ManagerService } from '../agents/manager.js';
import type { ProjectService } from '../projects/service.js';
import type { RepoRegistryService } from '../repos/service.js';
import type { CollaborationSpaceService } from '../spaces/service.js';
import type { TaskService } from '../tasks/service.js';
import type { WorktreeService } from '../worktrees/service.js';
import type { TeamAssetService } from '../teams/service.js';
import type { ApprovalGate } from '../approvals/gate.js';
import type { ApprovalService } from '../approvals/service.js';
import type { EmergencyService } from '../emergency/service.js';
import { WsHub } from './ws.js';

export interface ApiServerOptions {
  eventLog: EventLog;
  version: string;
  /**
   * 本地凭据（23 号票）。**必填**，且必填是刻意的。
   *
   * 做成可选（"不给就不鉴权"）等价于给自己留一个"某次装配忘了传 → 整个 REST 面
   * 静默敞开"的失败形态，而"设了/没设都不报错"正是本项目明令禁止的那一类。
   * 现在忘了传是一个编译错误。
   *
   * REST 与 WS 共用这一份，判定共用 {@link judgeKernelAuth}。
   */
  auth: KernelCredential;
  /** Agent 监督者；给了就挂上 /api/agents 那一组端点（02 号票） */
  supervisor?: AgentSupervisor;
  /**
   * Agent 生命周期端口（Manager 专属组的 spawn_worker / sleep_agent / … 落在它上）。
   *
   * 与 supervisor 分成两个字段而不是从它推导：MCP 端点只需要那个**窄接口**，
   * 而 REST 的 /api/agents 那一组需要完整的监督者。分开之后，只想验工具面的测试
   * 不必造一个会真的拉子进程的监督者（生产环境里两者传的是同一个对象）。
   */
  lifecycle?: AgentLifecyclePort;
  /** Manager 单例服务；与 supervisor 一起给才会挂上 /api/manager（04 号票） */
  managerService?: ManagerService;
  /** 任务领域服务；给了就挂上 /api/work、/api/tasks、/api/conversations、/api/inbox（03 号票） */
  taskService?: TaskService;
  /**
   * worktree 台账/差异只读服务（28 号票三档，任务检查器）。
   * 与 taskService 一起给才会挂 /api/tasks/:id/worktrees 那一组端点——
   * 检查器是任务详情的一部分，没有任务域就没有它的挂点。
   */
  worktreeService?: WorktreeService;
  /** 项目领域服务；给了就挂上 /api/projects 那一组端点（08 号票） */
  projectService?: ProjectService;
  /** 项目 DAG 观察者（09 号票）；与 projectService 一起给才会挂 /api/projects/:ref/dag */
  dagObserver?: ProjectDagObserver;
  /**
   * 协作空间领域服务；给了就挂上 /api/spaces 那一组端点（24 号票）。
   *
   * 它同时是派单方 MCP 工具面里编排那一组（create_space / add_space_member / …）
   * 的前提：缺了它，MCP 端点整体不挂，而不是挂一个少几个工具的
   * （见下面注册 MCP 时的说明）。
   */
  spaceService?: CollaborationSpaceService;
  /**
   * 团队资产领域服务；给了就挂上 /api/teams 那一组端点（05 号票）。
   *
   * 它同时是 MCP 端点的前提之一：Manager 的 `spawn_worker` 要按团队模板实例化
   * Worker（SPEC §5），缺了它整组 MCP 端点不挂——而不是挂一个 spawn_worker
   * 悄悄退化成"只能手写提示词"的版本（理由见下面注册 MCP 时的说明）。
   */
  teamService?: TeamAssetService;
  /** Workspace 仓库注册表查询服务；给了就挂上 /api/repos 那一组端点（07 号票，只读） */
  repoService?: RepoRegistryService;
  /** 人类范围急停编排；生产内核必传，轻量 API 契约测试可不挂这一组端点。 */
  emergencyService?: EmergencyService;
  /** 厂商额度池（11 号票）；给了就挂上 /api/quota/pools 那一组端点（含人工解冻）。 */
  quotaPools?: QuotaPoolsPort;
  /**
   * Agent 记录读写。与 taskService、projectService 一起给才会挂上 MCP 端点——
   * MCP 调用必须能按凭据认出调用方是谁，缺了它工具面就没有身份可依；
   * 派单方的工具面里含 create_project / close_project，缺了项目服务就没法注册。
   */
  agentStore?: AgentStore;
  /**
   * 逐操作审批（15 号票；SPEC §2 约束 5）。两件东西一起给才有意义：
   * `approvalGate` 决定谁的工具面上挂审批桥（判据与监督者传不传旗标共用一个函数），
   * `approvalService` 让收件箱的 approve/reject 认得审批条目。
   *
   * 都不给 = 平台没有逐操作审批这回事。这不会造成半截状态：产生审批条目的唯一
   * 入口就是审批服务自己，没有它就不会有条目要批。
   */
  approvalGate?: ApprovalGate;
  approvalService?: ApprovalService;
  /**
   * MCP 工具读取 Agent 当前回合的窄接口。
   *
   * 审批桥用它把请求关联到真正触发该回合的会话；派单工具也用它在省略
   * conversationId 时继承根会话，让 Manager → Leader → Worker 的整条链保持同源。
   * 开了逐操作审批却缺它必须启动即报错；未开审批时可省，显式 conversationId 仍可用。
   */
  turnCorrelationFor?: (agentId: string) => AgentTurnCorrelation | null;
  /**
   * 静态 GUI（16 号票）。给了就把 `distDir` 挂在根路径 + SPA fallback；
   * 不给则根路径照旧 404（测试与纯 API 装配不受影响）。
   *
   * distDir 缺 index.html 时**装配即抛错**：内核起来了、页面打不开、日志里
   * 一个字都没有，正是"设了没生效且不报错"那类失败形态——构建产物没进包
   * 是打包缺陷，得在启动那一刻炸出来。
   */
  gui?: { distDir: string };
  /** 收到 POST /api/daemon/stop 时调用；由守护进程注入优雅停机逻辑 */
  onStopRequest?: () => void | Promise<void>;
  /** 供 /api/status 汇报的附加信息，后续票（调度器/Agent 池）往这里挂 */
  statusProviders?: Record<string, () => unknown | Promise<unknown>>;
  onError?: (error: unknown) => void;
}

export interface ApiServer {
  app: Express;
  httpServer: http.Server;
  listen: (opts: { host: string; port: number }) => Promise<{ host: string; port: number }>;
  close: () => Promise<void>;
  readonly wsConnectionCount: number;
}

/** 把监听失败翻译成给人看的中文前置依赖错误。 */
function translateListenError(
  error: NodeJS.ErrnoException,
  host: string,
  port: number,
): unknown {
  if (error.code === 'EADDRINUSE') {
    return new CoagentError(
      'precondition_failed',
      `端口 ${port} 已被占用，内核无法监听 ${host}:${port}。` +
        `可能是已有一个守护进程在跑（试试 \`coagent daemon status\`），` +
        `或该端口被别的程序占用——可在 ${configFilePath()} 里改 port，` +
        `或设环境变量 COAGENTHUB_PORT。`,
      { details: { reason: 'port_in_use', host, port } },
    );
  }
  if (error.code === 'EACCES') {
    return new CoagentError(
      'precondition_failed',
      `没有权限监听 ${host}:${port}（该端口可能落在系统保留区间）。请改用其他端口。`,
      { details: { reason: 'port_forbidden', host, port } },
    );
  }
  return error;
}

/** 把 async 处理器的 reject 接到 express 错误中间件上（express 4 不自动接 Promise）。 */
const wrap =
  (handler: (req: Request, res: Response) => Promise<void> | void) =>
  (req: Request, res: Response, next: NextFunction): void => {
    Promise.resolve(handler(req, res)).catch(next);
  };

/**
 * 这次请求是不是"替用户先抓一下"（预取 / 预载 / 取图标），而不是真人的一次导航。
 *
 * 只用于 GET /auth 那条**一次性** ticket：判错方向要选保守的那边——把预取当真人
 * 的代价是用户手上的 URL 被提前烧掉，把真人当预取的代价是他点了没反应。
 * 所以只认请求**自己声明**的形态，不猜 User-Agent。
 */
function isPrefetch(req: Request): boolean {
  const header = (name: string): string =>
    (typeof req.headers[name] === 'string' ? (req.headers[name] as string) : '').toLowerCase();
  const purpose = `${header('sec-purpose')} ${header('purpose')} ${header('x-purpose')} ${header('x-moz')}`;
  if (purpose.includes('prefetch') || purpose.includes('preview') || purpose.includes('prerender')) {
    return true;
  }
  // 浏览器给真人导航发的是 document；图标、脚本、预连接探测发别的值。
  // 完全不发这个头的客户端（curl、老浏览器）不算预取。
  const dest = header('sec-fetch-dest');
  return dest !== '' && dest !== 'document';
}

/**
 * 内核 HTTP/WS API。
 *
 * 这是 GUI 与 CLI 共用的唯一入口（SPEC §13：与 GUI 共享同一套 Kernel API）——
 * 任何新能力都应先在这里长出 REST 端点，CLI 只做薄封装，绝不让 CLI 直连数据库。
 *
 * 后续票的挂载点：
 * - 新路由挂在 /api/<资源> 下，沿用本文件的错误中间件与 zod 校验约定；
 *   **新端点默认要凭据**（23 号票），不需要为此写任何代码；要豁免得去
 *   api/auth.ts 的 AUTH_EXEMPTIONS 显式加一条并写清理由。
 * - MCP server（03 票）另起 transport，但共用同一个 EventLog 实例；
 * - 静态 GUI（16 票）用 express.static 挂在根路径，注意别盖住 /api 与 /ws。
 *   **且要先解决凭据怎么到浏览器手里**：浏览器发不出自定义头去取 HTML，
 *   也没法给 `new WebSocket()` 加 Authorization 头。可选形态（16 票裁决）：
 *   HTML 由内核渲染时把令牌注进页面 + 之后的 XHR 带头（WS 另需 subprotocol 或
 *   一次性 ticket），或给 GUI 单独一条 httpOnly cookie。别顺手把 `/` 加进豁免
 *   名单——那等于把 GUI 能干的事重新对 Agent 敞开。
 */
export function createApiServer(options: ApiServerOptions): ApiServer {
  const approvalParts = [options.approvalGate, options.approvalService].filter(
    (part) => part !== undefined,
  ).length;
  if (
    (approvalParts !== 0 && approvalParts !== 2) ||
    (approvalParts === 2 && options.turnCorrelationFor === undefined)
  ) {
    throw new CoagentError(
      'internal',
      'approvalGate、approvalService 与 turnCorrelationFor 必须成套装配；' +
        '逐操作审批既需要等待/决定服务，也需要当前回合关联。',
    );
  }
  const { eventLog, version } = options;
  const startedAt = Date.now();

  // MCP 工具面的入参由 SDK 自己拿我们声明的 zod schema 去 parse，报错直接回给模型，
  // 我们插不进去——只能把中文映射装成 zod 的全局默认，且只在这里装一次。
  // REST / WS 那一路不依赖这个开关：parseOrThrow 显式传 errorMap。
  installChineseZodMessages();

  const app = express();

  app.disable('x-powered-by');
  // 鉴权在**最前面**，连 body 解析之前（23 号票；理由见 kernelAuthMiddleware）。
  // 后续票加路由不必操心这一层：新端点默认就是要凭据的，要豁免必须去
  // api/auth.ts 的 AUTH_EXEMPTIONS 里显式加一条并写清理由。
  app.use(kernelAuthMiddleware(options.auth));
  app.use(express.json({ limit: '8mb' }));

  app.get(
    '/api/health',
    wrap((_req, res) => {
      res.json({
        status: 'ok',
        version,
        uptimeSec: Math.floor((Date.now() - startedAt) / 1000),
        pid: process.pid,
      });
    }),
  );

  app.get(
    '/api/status',
    wrap(async (_req, res) => {
      const extra: Record<string, unknown> = {};
      for (const [key, provider] of Object.entries(options.statusProviders ?? {})) {
        extra[key] = await provider();
      }
      res.json({
        daemon: {
          status: 'running',
          version,
          pid: process.pid,
          uptimeSec: Math.floor((Date.now() - startedAt) / 1000),
          startedAt: new Date(startedAt).toISOString(),
        },
        events: { latestSeq: await eventLog.latestSeq() },
        subscribers: { websocket: hub.connectionCount },
        ...extra,
      });
    }),
  );

  // ── GUI bootstrap（16 号票，裁决见 .scratch/v1/design/16-gui-credentials.md）──
  // 换票（默认鉴权在前：只有持 kernel token 的人换得出来，Agent 的 mcp token 不行）
  const guiTickets = new GuiTicketStore();
  app.post(
    '/api/gui/tickets',
    wrap((_req, res) => {
      const { ticket, expiresAt } = guiTickets.mint();
      res.status(201).json({ ticket, expiresAt: expiresAt.toISOString(), authPath: `/auth?ticket=${ticket}` });
    }),
  );
  // 核销（在豁免名单里，见 auth.ts gui-auth-bootstrap 条目的理由）：
  // 一次性 ticket 换 httpOnly cookie，然后 302 回 GUI 首页。
  app.get(
    '/auth',
    wrap((req, res) => {
      const ticket = typeof req.query.ticket === 'string' ? req.query.ticket : '';
      // **不是人点开的那一次，就不核销。** ticket 一次性，而 `coagent gui` 把 URL
      // 打印到终端之后，终端/IDE/聊天工具的链接预览、浏览器的预取都会先替用户抓一次
      // ——抓完 ticket 就没了，用户自己点开反而得到 401「已用过」，而他确实是第一次点。
      // 判据取请求自己的声明：Sec-Purpose/Purpose/X-Moz 说自己是预取，或 Sec-Fetch-Dest
      // 说目标不是一篇文档（图标、脚本、预连接探测）。什么都不声明的客户端（curl）
      // 照常核销——宁可放过不声明的抓取，也不能把真人的点击判成预取。
      if (isPrefetch(req)) {
        res.status(204).end();
        return;
      }
      if (ticket === '' || !guiTickets.redeem(ticket)) {
        throw new CoagentError(
          'unauthorized',
          `内核拒绝了这次 GUI 登录：ticket 缺失、已用过或已过期（它是一次性的，` +
            `有效期也只有两分钟）。重跑一次 \`coagent gui\` 拿新的入口即可。`,
          { details: { reason: 'gui_ticket_invalid' } },
        );
      }
      // Max-Age 30 天：此后直开 localhost 即用（"打开即用"从第二次起字面成立）。
      // 不加 Secure：内核只在 http://127.0.0.1 上服务，带 Secure 会被部分浏览器丢弃。
      res.setHeader(
        'Set-Cookie',
        `${GUI_SESSION_COOKIE}=${deriveGuiSessionToken(options.auth.token)}; ` +
          `Path=/; HttpOnly; SameSite=Strict; Max-Age=2592000`,
      );
      res.redirect(302, '/');
    }),
  );

  app.post(
    '/api/events',
    wrap(async (req, res) => {
      const input = parseOrThrow(appendEventSchema, req.body, '事件');
      const { event, created } = await eventLog.appendDetailed(input);
      // 新建 201 / 幂等命中 200，让客户端能区分是否真的产生了新事件
      res.status(created ? 201 : 200).json(event);
    }),
  );

  app.get(
    '/api/events',
    wrap(async (req, res) => {
      const filter = parseOrThrow(eventQuerySchema, req.query, '事件查询');
      const [events, latestSeq] = await Promise.all([
        eventLog.query(filter),
        eventLog.latestSeq(),
      ]);
      res.json({ events, latestSeq, count: events.length });
    }),
  );

  if (options.supervisor !== undefined) {
    registerAgentRoutes(app, {
      supervisor: options.supervisor,
      eventLog,
      wrap,
      ...(options.managerService !== undefined ? { managerService: options.managerService } : {}),
    });
  }

  if (options.projectService !== undefined) {
    registerProjectRoutes(app, {
      projectService: options.projectService,
      ...(options.dagObserver !== undefined ? { dagObserver: options.dagObserver } : {}),
      eventLog,
      wrap,
    });
  }

  if (options.spaceService !== undefined) {
    registerSpaceRoutes(app, { spaceService: options.spaceService, eventLog, wrap });
  }

  if (options.teamService !== undefined) {
    registerTeamRoutes(app, { teamService: options.teamService, wrap });
  }

  if (options.repoService !== undefined) {
    registerRepoRoutes(app, { repoService: options.repoService, wrap });
  }

  if (options.emergencyService !== undefined) {
    registerEmergencyRoutes(app, { emergencyService: options.emergencyService, wrap });
  }

  if (options.quotaPools !== undefined) {
    registerQuotaRoutes(app, { quotaPools: options.quotaPools, wrap });
  }

  if (options.taskService !== undefined) {
    registerTaskRoutes(app, {
      taskService: options.taskService,
      eventLog,
      ...(options.approvalService !== undefined ? { approvals: options.approvalService } : {}),
      ...(options.worktreeService !== undefined ? { worktrees: options.worktreeService } : {}),
      wrap,
    });
    // MCP 端点要齐六样才挂：任务域、项目域、协作空间域、团队域、Agent 记录、Agent 生命周期。
    // 缺一样就不挂，而不是挂一个少几个工具的——后者的症状是某个角色的 Agent
    // 静静地少了几个能力，不报任何错（见 tool-kit.ts 关于必填字段的说明）。
    // AgentSupervisor 在结构上天然满足 AgentLifecyclePort，生产环境两者是同一个对象
    const lifecycle = options.lifecycle ?? options.supervisor;
    if (
      options.agentStore !== undefined &&
      options.projectService !== undefined &&
      options.spaceService !== undefined &&
      options.teamService !== undefined &&
      lifecycle !== undefined
    ) {
      registerMcpRoutes(app, {
        taskService: options.taskService,
        projectService: options.projectService,
        spaceService: options.spaceService,
        teamService: options.teamService,
        lifecycle,
        agentStore: options.agentStore,
        ...(options.approvalGate !== undefined ? { approvals: options.approvalGate } : {}),
        ...(options.turnCorrelationFor !== undefined
          ? { turnCorrelationFor: options.turnCorrelationFor }
          : {}),
        ...(options.onError !== undefined ? { onError: options.onError } : {}),
      });
    }
  }

  app.post(
    '/api/daemon/stop',
    wrap((_req, res) => {
      res.status(202).json({ status: 'stopping' });
      // 先把响应发出去再停机，否则客户端拿到的是连接重置
      setTimeout(() => {
        void Promise.resolve(options.onStopRequest?.()).catch((e) => options.onError?.(e));
      }, 10);
    }),
  );

  // ── 静态 GUI（16 号票）：挂在全部 API 路由之后、404 兜底之前 ──
  // 鉴权中间件在最前面，所以 / 与静态资源对无凭据进程一律 401（SPEC §1.3 的红线：
  // 不豁免 /）。fallback 只接 GET/HEAD，且保留前缀（/api /ws /mcp /auth）一概不吞——
  // 把 API 的 404 JSON 换成一页 HTML 是给所有客户端的自诊断能力挖坑。
  if (options.gui !== undefined) {
    const indexHtml = path.join(options.gui.distDir, 'index.html');
    if (!fs.existsSync(indexHtml)) {
      throw new CoagentError(
        'internal',
        `GUI 静态目录里没有 index.html（找的是 ${indexHtml}）。` +
          `这通常意味着前端没构建或构建产物没进包——修打包，而不是关掉 GUI。`,
      );
    }
    app.use(express.static(options.gui.distDir, { index: 'index.html' }));
    app.use((req: Request, res: Response, next: NextFunction) => {
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        next();
        return;
      }
      const first = req.path.split('/')[1] ?? '';
      if (['api', 'ws', 'mcp', 'auth'].includes(first.toLowerCase())) {
        next();
        return;
      }
      res.sendFile(indexHtml);
    });
  }

  app.use((req: Request, res: Response) => {
    res
      .status(404)
      .json(toErrorPayload(new CoagentError('not_found', `未知接口 ${req.method} ${req.path}`)));
  });

  app.use((error: unknown, _req: Request, res: Response, _next: NextFunction) => {
    const coagentError = toCoagentError(error);
    if (coagentError.code === 'internal') options.onError?.(error);
    res.status(coagentError.httpStatus).json(toErrorPayload(coagentError));
  });

  const httpServer = http.createServer(app);
  const hub = new WsHub({
    server: httpServer,
    eventLog,
    auth: options.auth,
    onError: options.onError ?? (() => undefined),
  });

  return {
    app,
    httpServer,
    get wsConnectionCount() {
      return hub.connectionCount;
    },
    listen: ({ host, port }) =>
      new Promise((resolve, reject) => {
        // 端口冲突是最可能的非 Docker 首次启动故障（并发 start、或别的程序占了 7317）。
        // 不翻译的话它会一路冒泡成 internal，用户只看到"内核内部错误"。
        const onError = (error: NodeJS.ErrnoException): void => {
          reject(translateListenError(error, host, port));
        };
        httpServer.once('error', onError);
        httpServer.listen(port, host, () => {
          httpServer.removeListener('error', onError);
          const address = httpServer.address() as AddressInfo;
          resolve({ host, port: address.port });
        });
      }),
    close: async () => {
      await hub.close();
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    },
  };
}
