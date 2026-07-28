import express, { type Express, type NextFunction, type Request, type Response } from 'express';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import type { EventLog } from '../events/event-log.js';
import { CoagentError, toCoagentError, toErrorPayload } from '../../shared/errors.js';
import { appendEventSchema, eventQuerySchema, parseOrThrow } from './schemas.js';
import { WsHub } from './ws.js';

export interface ApiServerOptions {
  eventLog: EventLog;
  version: string;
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

/** 把 async 处理器的 reject 接到 express 错误中间件上（express 4 不自动接 Promise）。 */
const wrap =
  (handler: (req: Request, res: Response) => Promise<void> | void) =>
  (req: Request, res: Response, next: NextFunction): void => {
    Promise.resolve(handler(req, res)).catch(next);
  };

/**
 * 内核 HTTP/WS API。
 *
 * 这是 GUI 与 CLI 共用的唯一入口（SPEC §13：与 GUI 共享同一套 Kernel API）——
 * 任何新能力都应先在这里长出 REST 端点，CLI 只做薄封装，绝不让 CLI 直连数据库。
 *
 * 后续票的挂载点：
 * - 新路由挂在 /api/<资源> 下，沿用本文件的错误中间件与 zod 校验约定；
 * - MCP server（03 票）另起 transport，但共用同一个 EventLog 实例；
 * - 静态 GUI（16 票）用 express.static 挂在根路径，注意别盖住 /api 与 /ws。
 */
export function createApiServer(options: ApiServerOptions): ApiServer {
  const { eventLog, version } = options;
  const startedAt = Date.now();
  const app = express();

  app.disable('x-powered-by');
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
  const hub = new WsHub({ server: httpServer, eventLog, onError: options.onError ?? (() => undefined) });

  return {
    app,
    httpServer,
    get wsConnectionCount() {
      return hub.connectionCount;
    },
    listen: ({ host, port }) =>
      new Promise((resolve, reject) => {
        httpServer.once('error', reject);
        httpServer.listen(port, host, () => {
          httpServer.removeListener('error', reject);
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
