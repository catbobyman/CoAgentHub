/**
 * TimelineHub 的外壳实现：把 store/timeline.ts 的纯函数 reducer 接上真 WebSocket。
 *
 * 职责边界（与 store 头注释对偶）：
 * - store 负责补收拼接的全部语义（seq 去重、deliveredSeq 游标、tailOnly 钉扎、
 *   backfillRemaining 计数）——这里**一行都不重复**那些逻辑；
 * - 本文件只负责接线：单条 WS 连 `/ws`（一条连接多路复用全部订阅，api/ws.ts
 *   的既有设计）、onmessage → applyServerMessage、断线 → connectionLost +
 *   指数退避重连（上限 ~10s 加抖动）、重连成功 → connectionOpened + 对每条
 *   订阅用 resubscribeMessage 重发（since=deliveredSeq 的排他游标语义已由
 *   store 做对，这就是补收无缝衔接的全部）。
 * - 凭据是 httpOnly cookie，浏览器在 WS 握手时自动带——代码零凭据处理，
 *   也**不许**把任何 token 塞进 URL 或 subprotocol。
 */
import {
  createTimelineStore,
  type TimelineFilter,
  type TimelineState,
  type WsServerMessage,
} from '../store/timeline.js';
import type { TimelineHub } from './contract.js';

/** 重连退避参数：500ms 起步指数翻倍，上限 10s，外加 0-300ms 抖动防雪崩。 */
const BACKOFF_BASE_MS = 500;
const BACKOFF_CAP_MS = 10_000;
const BACKOFF_JITTER_MS = 300;

export interface WsManager extends TimelineHub {
  /** 发起（或恢复）连接。幂等：已连着/正在退避等待时调用是空操作。 */
  start(): void;
  /** 关闭连接并停止重连（页面卸载/测试收尾用）。之后可再 start()。 */
  dispose(): void;
}

export interface CreateWsManagerOptions {
  /** 覆盖 WS 地址（测试用）。默认 location.origin 换 ws(s) 协议 + /ws。 */
  url?: string;
}

function defaultWsUrl(): string {
  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${proto}//${location.host}/ws`;
}

export function createWsManager(options: CreateWsManagerOptions = {}): WsManager {
  const store = createTimelineStore();
  let socket: WebSocket | null = null;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  let attempts = 0;
  let disposed = true; // start() 之前不连

  function send(message: unknown): void {
    if (socket !== null && socket.readyState === WebSocket.OPEN) {
      socket.send(JSON.stringify(message));
    }
  }

  function scheduleReconnect(): void {
    if (disposed || reconnectTimer !== null) return;
    const delay =
      Math.min(BACKOFF_CAP_MS, BACKOFF_BASE_MS * 2 ** attempts) +
      Math.random() * BACKOFF_JITTER_MS;
    attempts += 1;
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      connect();
    }, delay);
  }

  function connect(): void {
    if (disposed || socket !== null) return;
    const ws = new WebSocket(options.url ?? defaultWsUrl());
    socket = ws;

    ws.onopen = () => {
      if (socket !== ws) return;
      attempts = 0;
      store.connectionOpened();
      // 重连（或首连）成功：对每条已登记订阅重发 subscribe。
      // since = deliveredSeq（排他游标）由 resubscribeMessage 给出——
      // 重叠补投靠 store 的 seq 去重收敛，无重复无缺口。
      for (const id of Object.keys(store.getState().subscriptions)) {
        const message = store.resubscribeMessage(id);
        if (message !== null) ws.send(JSON.stringify(message));
      }
    };

    ws.onmessage = (raw: MessageEvent) => {
      if (socket !== ws) return;
      let message: WsServerMessage;
      try {
        message = JSON.parse(String(raw.data)) as WsServerMessage;
      } catch {
        // 非 JSON 帧：服务端不会发（协议全 JSON），静默丢弃防御中间层
        return;
      }
      store.applyServerMessage(message);
    };

    ws.onerror = () => {
      // onerror 之后必有 onclose（浏览器保证），统一在 onclose 收口，避免双重调度
      if (socket !== ws) return;
      ws.close();
    };

    ws.onclose = () => {
      if (socket !== ws) return;
      socket = null;
      store.connectionLost();
      scheduleReconnect();
    };
  }

  return {
    subscribe: (listener: () => void) => store.subscribe(listener),
    getState: (): TimelineState => store.getState(),

    open(input: { id: string; filter?: TimelineFilter; since?: number | null }): void {
      // 先登记（id 撞车在这里抛，store 执法），连接可用才发；
      // 连接未就绪时不发——onopen 会对全部登记订阅统一重发。
      store.openSubscription(input);
      const message = store.resubscribeMessage(input.id);
      if (message !== null) send(message);
    },

    close(id: string): void {
      send({ type: 'unsubscribe', id });
      // 本地立即移除，不等 unsubscribed 回执；迟到回执/迟到投递由 store 静默忽略
      store.closeSubscription(id);
    },

    backfillRemaining: (id: string) => store.backfillRemaining(id),

    start(): void {
      disposed = false;
      connect();
    },

    dispose(): void {
      disposed = true;
      if (reconnectTimer !== null) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
      if (socket !== null) {
        const ws = socket;
        socket = null; // 先摘引用：随后的 onclose 不再触发重连调度
        ws.close();
      }
      attempts = 0;
    },
  };
}
