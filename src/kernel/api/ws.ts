import { WebSocketServer, type WebSocket } from 'ws';
import type { Server } from 'node:http';
import type { EventLog } from '../events/event-log.js';
import type { KernelEvent } from '../events/types.js';
import { toErrorPayload } from '../../shared/errors.js';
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
  path?: string;
  onError?: (error: unknown) => void;
}

/**
 * WebSocket 订阅中枢。
 *
 * 协议（客户端 → 服务端）：
 *   { type: 'subscribe',   id, filter?, since? }
 *   { type: 'unsubscribe', id }
 *   { type: 'ping' }
 * 服务端 → 客户端：
 *   { type: 'subscribed',   id, latestSeq }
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

  constructor(private readonly options: WsHubOptions) {
    this.wss = new WebSocketServer({ server: options.server, path: options.path ?? '/ws' });
    this.wss.on('connection', (socket) => this.handleConnection(socket));
    // ws 会把宿主 http server 的 'error' 原样转发到 WebSocketServer 上。这里必须接住：
    // EventEmitter 的 'error' 无人监听就是进程级未捕获异常——监听端口失败（EADDRINUSE）
    // 会在 listen 的 Promise 还没来得及 reject 时就把守护进程直接打死，
    // 用户看到的是 Node 崩溃堆栈而不是"端口被占用"。
    this.wss.on('error', (error) => this.options.onError?.(error));
    this.unsubscribeFromLog = options.eventLog.subscribe((event) => this.fanout(event));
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

  private async handleSubscribe(
    socket: WebSocket,
    id: string,
    filter: SubscriptionFilter,
    since: number | null,
  ): Promise<void> {
    const latestSeq = await this.options.eventLog.latestSeq();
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
    this.unsubscribeFromLog();
    for (const socket of this.subscriptions.keys()) socket.terminate();
    this.subscriptions.clear();
    await new Promise<void>((resolve) => this.wss.close(() => resolve()));
  }
}
