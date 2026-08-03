import { WebSocketServer, type WebSocket } from 'ws';
import http, { type IncomingMessage, type Server } from 'node:http';
import type { Duplex } from 'node:stream';
import type { EventLog } from '../events/event-log.js';
import type { KernelEvent } from '../events/types.js';
import { CoagentError, toErrorPayload } from '../../shared/errors.js';
import { judgeKernelAuth, normalizeRequestPath, type KernelCredential } from './auth.js';
import { parseOrThrow, wsClientMessageSchema } from './schemas.js';

interface SubscriptionFilter {
  teamId?: string;
  projectId?: string;
  taskId?: string;
  conversationId?: string;
  agentId?: string;
  types?: string[];
}

interface Subscription {
  id: string;
  filter: SubscriptionFilter;
  /** 补投完成前先把实时事件缓存起来，保证客户端看到的顺序严格按 seq 递增 */
  backfilling: boolean;
  pending: KernelEvent[];
  /** 已推送给客户端的最大 seq，用于补投/实时衔接处去重 */
  deliveredSeq: number;
}

/**
 * 事件是否命中订阅过滤器。
 *
 * 语义与 EventLog.query 的过滤保持一致：给定字段必须精确相等，未给定的字段不限。
 * 这是 SPEC §7"消息只存一份，各视图按字段过滤投影"在实时侧的对应实现——
 * 两侧必须同义，否则 GUI 补收和实时流会看到不同的集合。
 */
export function matchesFilter(event: KernelEvent, filter: SubscriptionFilter): boolean {
  if (filter.teamId !== undefined && event.teamId !== filter.teamId) return false;
  if (filter.projectId !== undefined && event.projectId !== filter.projectId) return false;
  if (filter.taskId !== undefined && event.taskId !== filter.taskId) return false;
  if (filter.conversationId !== undefined && event.conversationId !== filter.conversationId)
    return false;
  if (filter.agentId !== undefined && event.agentId !== filter.agentId) return false;
  if (filter.types !== undefined && filter.types.length > 0 && !filter.types.includes(event.type))
    return false;
  return true;
}

export interface WsHubOptions {
  server: Server;
  eventLog: EventLog;
  /**
   * 内核本地凭据（23 号票）。
   *
   * 与 REST 面**同一份**，且判定走**同一个函数**（{@link judgeKernelAuth}）。
   * WS 与 REST 同源同端口，只堵前门等于没堵：`/ws` 上的一条订阅能看到全库事件流，
   * 而事件流里有任务内容、人机对话、Agent 的全部产出。
   */
  auth: KernelCredential;
  path?: string;
  onError?: (error: unknown) => void;
}

/**
 * 在升级握手阶段拒掉一次连接，回一个**结构化**的 HTTP 响应。
 *
 * 必须自己拼报文：这一步早于 WebSocket 建立，express 的错误中间件在这条路上够不到，
 * 而 ws 默认的 `abortHandshake` 只给一句纯文本。回同一套 `{error:{code,message,details}}`
 * 载荷之后，CLI 那一侧才能把码还原成退出码（见 cli/watch.ts 的 unexpected-response 处理）——
 * 否则用户在 REST 上得到一段能自诊断的中文，在 watch 上只得到
 * "Unexpected server response: 401"。
 */
function rejectUpgrade(socket: Duplex, error: CoagentError): void {
  const body = Buffer.from(JSON.stringify(toErrorPayload(error)), 'utf8');
  const lines = [
    `HTTP/1.1 ${error.httpStatus} ${http.STATUS_CODES[error.httpStatus] ?? 'Error'}`,
    'Content-Type: application/json; charset=utf-8',
    `Content-Length: ${body.length}`,
    ...(error.code === 'unauthorized' ? ['WWW-Authenticate: Bearer realm="coagenthub"'] : []),
    'Connection: close',
    '',
    '',
  ];
  socket.write(lines.join('\r\n'));
  socket.write(body);
  socket.destroy();
}

/**
 * WebSocket 订阅中枢。
 *
 * 协议（客户端 → 服务端）：
 *   { type: 'subscribe',   id, filter?, since? }
 *   { type: 'unsubscribe', id }
 *   { type: 'ping' }
 * 服务端 → 客户端：
 *   { type: 'subscribed',   id, latestSeq }   // latestSeq 是**这条订阅**能看到的最新 seq
 *   { type: 'event',        subscription, event }
 *   { type: 'unsubscribed', id }
 *   { type: 'pong' }
 *   { type: 'error',        id?, error: { code, message, details? } }
 *
 * 一条连接可挂多个订阅：GUI 三栏各订各的（左树、时间流、检查器）不必开多条连接。
 */
export class WsHub {
  private readonly wss: WebSocketServer;
  private readonly subscriptions = new Map<WebSocket, Map<string, Subscription>>();
  private readonly unsubscribeFromLog: () => void;
  private readonly path: string;
  private readonly onUpgrade: (req: IncomingMessage, socket: Duplex, head: Buffer) => void;
  private closed = false;

  constructor(private readonly options: WsHubOptions) {
    this.path = normalizeRequestPath(options.path ?? '/ws');
    // noServer 而不是 `{ server }`：鉴权必须发生在**握手阶段**，连接建立之后再赶人
    // 等于已经让对方进门了（而且那时只能发一条 WS error 帧，客户端未必读）。
    // 代价是 upgrade 事件要自己接、路径要自己判——ws 的 `path` 选项也在这一步。
    this.wss = new WebSocketServer({ noServer: true });
    this.wss.on('connection', (socket) => this.handleConnection(socket));
    // wss 自身的错误（协议层解析失败等）不能没人听：EventEmitter 的 'error' 无人监听
    // 就是进程级未捕获异常。注意监听端口失败（EADDRINUSE）不再经过这里——
    // 那是 `{ server }` 模式下 ws 把宿主 http server 的 'error' 转发过来的，
    // noServer 之后没有这条转发链，EADDRINUSE 由 createApiServer 的 listen 自己接
    // 并翻译成中文前置依赖错误（见 translateListenError）。
    this.wss.on('error', (error) => this.options.onError?.(error));
    this.onUpgrade = (req, socket, head) => this.handleUpgrade(req, socket, head);
    options.server.on('upgrade', this.onUpgrade);
    this.unsubscribeFromLog = options.eventLog.subscribe((event) => this.fanout(event));
  }

  /**
   * 升级握手：**先认凭据，再认路径**，两关都过才让 ws 接手。
   *
   * 判据只有 {@link judgeKernelAuth} 一个，与 REST 中间件共用——REST 那边加豁免、
   * 改文案、改比较方式，这一边自动跟着变，不存在"两个面对同一组输入给出不同判决"
   * 的可能（测试用笛卡尔积把这条钉死）。
   *
   * 顺序也得跟 REST 一致：REST 的鉴权中间件挂在路由之前，所以没凭据打一个不存在的
   * 端点拿到的是 401 而不是 404（不白送"哪些端点存在"）。这里若先判路径，
   * 同一个请求在 WS 面就会拿到 404——两个面对同一输入给出不同答案，正是这套
   * "唯一判据"要防的分叉。收尾评审就是在这一处抓到的。
   */
  private handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): void {
    if (this.closed) {
      socket.destroy();
      return;
    }

    const verdict = judgeKernelAuth(
      {
        method: req.method ?? 'GET',
        path: req.url ?? '',
        authorization: req.headers.authorization,
        // GUI 会话 cookie（16 号票）：浏览器的 new WebSocket() 加不了 Authorization，
        // cookie 是它唯一的载体。三个字段必须与 REST 中间件喂的完全一致，
        // 否则同一份 cookie 在 XHR 通、在 WS 不通（或反过来）。
        cookie: req.headers.cookie,
        host: req.headers.host,
        origin: req.headers.origin,
      },
      this.options.auth,
    );
    if (!verdict.allowed) {
      rejectUpgrade(socket, verdict.error!);
      return;
    }

    const requestPath = normalizeRequestPath(req.url ?? '');
    if (requestPath !== this.path) {
      // `{ server }` 模式下 ws 对不匹配的路径回 400 纯文本；这里给结构化 404，
      // 与 REST 的未知接口保持同一个码。
      rejectUpgrade(socket, new CoagentError('not_found', `未知 WebSocket 端点 ${requestPath}`));
      return;
    }

    this.wss.handleUpgrade(req, socket, head, (ws) => {
      this.wss.emit('connection', ws, req);
    });
  }

  private handleConnection(socket: WebSocket): void {
    this.subscriptions.set(socket, new Map());
    socket.on('message', (raw) => {
      void this.handleMessage(socket, raw.toString());
    });
    socket.on('close', () => this.subscriptions.delete(socket));
    socket.on('error', () => this.subscriptions.delete(socket));
  }

  private send(socket: WebSocket, message: unknown): void {
    if (socket.readyState === socket.OPEN) socket.send(JSON.stringify(message));
  }

  private async handleMessage(socket: WebSocket, raw: string): Promise<void> {
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      // 畸形消息只回错误，不断连——GUI 的一次手滑不该让整个时间流掉线
      this.send(socket, { type: 'error', ...toErrorPayload(
        new (await import('../../shared/errors.js')).CoagentError('invalid_request', 'WebSocket 消息不是合法 JSON'),
      ) });
      return;
    }

    try {
      const message = parseOrThrow(wsClientMessageSchema, parsed, 'WebSocket 消息');
      switch (message.type) {
        case 'subscribe':
          await this.handleSubscribe(socket, message.id, message.filter ?? {}, message.since ?? null);
          break;
        case 'unsubscribe':
          this.subscriptions.get(socket)?.delete(message.id);
          this.send(socket, { type: 'unsubscribed', id: message.id });
          break;
        case 'ping':
          this.send(socket, { type: 'pong' });
          break;
      }
    } catch (error) {
      this.options.onError?.(error);
      this.send(socket, { type: 'error', ...toErrorPayload(error) });
    }
  }

  /**
   * 这条订阅**自己**的最新 seq——不是全库的。
   *
   * 回执里的 latestSeq 是客户端算"还要补多少"的分母（`latestSeq - deliveredSeq`，
   * 见 gui/src/store/timeline.ts 的 backfillRemaining）。给全库值的话，带 filter 的
   * 订阅永远推不到那个数：任务 A 的最后一条事件 seq=400、全库 900，房间顶部就常驻
   * 一句「正在补收 500 条」，而补收其实早就完成了——一个永不归零的进度条比没有更糟。
   *
   * 无过滤器时就是全库最大 seq，一次额外查询都不发。
   */
  private async latestSeqFor(filter: SubscriptionFilter): Promise<number> {
    const filtered =
      filter.teamId !== undefined ||
      filter.projectId !== undefined ||
      filter.taskId !== undefined ||
      filter.conversationId !== undefined ||
      filter.agentId !== undefined ||
      (filter.types !== undefined && filter.types.length > 0);
    if (!filtered) return this.options.eventLog.latestSeq();
    const [newest] = await this.options.eventLog.query({ ...filter, order: 'desc', limit: 1 });
    return newest?.seq ?? 0;
  }

  private async handleSubscribe(
    socket: WebSocket,
    id: string,
    filter: SubscriptionFilter,
    since: number | null,
  ): Promise<void> {
    const latestSeq = await this.latestSeqFor(filter);
    const subscription: Subscription = {
      id,
      filter,
      backfilling: since !== null,
      pending: [],
      deliveredSeq: since ?? latestSeq,
    };
    this.subscriptions.get(socket)?.set(id, subscription);
    this.send(socket, { type: 'subscribed', id, latestSeq });

    if (since === null) return;

    // 断线补收（SPEC §7）：先把错过的历史按 seq 顺序补齐，期间到达的实时事件
    // 排在 pending 里，补完再冲刷——客户端看到的 seq 严格单调，不会时序错乱。
    let cursor = since;
    for (;;) {
      const batch = await this.options.eventLog.query({ ...filter, since: cursor, limit: 500 });
      if (batch.length === 0) break;
      for (const event of batch) this.deliver(socket, subscription, event);
      cursor = batch[batch.length - 1]!.seq;
      if (batch.length < 500) break;
    }

    subscription.backfilling = false;
    const queued = subscription.pending;
    subscription.pending = [];
    for (const event of queued) this.deliver(socket, subscription, event);
  }

  private deliver(socket: WebSocket, subscription: Subscription, event: KernelEvent): void {
    if (event.seq <= subscription.deliveredSeq) return; // 补投与实时流的重叠去重
    subscription.deliveredSeq = event.seq;
    this.send(socket, { type: 'event', subscription: subscription.id, event });
  }

  private fanout(event: KernelEvent): void {
    for (const [socket, subs] of this.subscriptions) {
      for (const subscription of subs.values()) {
        if (!matchesFilter(event, subscription.filter)) continue;
        if (subscription.backfilling) {
          subscription.pending.push(event);
          continue;
        }
        this.deliver(socket, subscription, event);
      }
    }
  }

  /** 当前连接数，用于 status 展示。 */
  get connectionCount(): number {
    return this.subscriptions.size;
  }

  async close(): Promise<void> {
    this.closed = true;
    // noServer 模式下这个监听器是我们自己挂的，必须自己摘：留着它，停机后到达的
    // 一次 upgrade 会打到一个已经关掉的 wss 上。
    this.options.server.removeListener('upgrade', this.onUpgrade);
    this.unsubscribeFromLog();
    for (const socket of this.subscriptions.keys()) socket.terminate();
    this.subscriptions.clear();
    await new Promise<void>((resolve) => this.wss.close(() => resolve()));
  }
}
