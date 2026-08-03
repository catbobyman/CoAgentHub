import { t } from '../i18n/index.js';
import type { KernelEvent } from '../../../src/kernel/events/types.js';

/**
 * GUI 时间流 store —— `src/kernel/api/ws.ts` 服务端补投模型的**客户端对偶**。
 *
 * ## 为什么是纯函数 reducer 而不是一个挂满副作用的类
 *
 * 16 号票测试策略把"WS 补收拼接"列为风险第一条（层 1 = TDD 主战场）：
 * 断线重连、补投与实时交错、seq 去重、不闪烁不乱序，全部要在 DOM 无关的
 * 纯逻辑层穷举。所以这里的每个动作都是 `(state, input) -> state` 的纯函数，
 * WebSocket 的接线（onopen/onmessage/重连定时器）由组件层持有——
 * store 只暴露状态，不做 UI，也不发网络。
 *
 * ## 与服务端模型的对应关系（api/ws.ts）
 *
 * - 服务端按 `deliveredSeq` 在补投/实时衔接处去重；客户端同样维护一份
 *   `deliveredSeq`，`seq <= deliveredSeq` 的事件一律丢弃——服务端不该重投，
 *   但排他游标语义是两侧各自执法的（防御服务端 bug 或中间层重放）。
 * - `since` 是**排他游标**（schemas.ts:180）：重连时以 `since = deliveredSeq`
 *   重订，seq 等于它的那条不会重来，重叠补投靠去重收敛，无缺口。
 * - subscribe 回执带 `latestSeq`：`latestSeq - deliveredSeq` 就是
 *   "正在补收 N 条"，追平后清零（{@link backfillRemaining}）。服务端给的是
 *   **这条订阅自己**的最新 seq（ws.ts latestSeqFor），不是全库值——否则带
 *   filter 的订阅（房间、检查器）追不平那个数，进度条永不归零。
 *
 * ## 两条红线
 *
 * - **事件只存一份**：不做本地发送队列。断线期间 composer 禁用 + 保留草稿
 *   由组件消费 {@link TimelineState.connection} 实现，store 里没有第二个真相源。
 * - **前缀永不变动**：追加事件只做 `[...events, event]`，旧元素的引用与位置
 *   不因新事件而变——这是"不闪烁不乱序"的可测化形态，React 端拿引用相等
 *   即可跳过旧卡片的重渲染。
 */

/** 连接状态。横幅与 composer 禁用由组件消费，store 只给状态。 */
export type ConnectionStatus =
  /** 首连尚未成功过（没有旧数据可看，横幅是"连接中"） */
  | 'connecting'
  /** 连接健康 */
  | 'open'
  /** 曾经连上过、现在断了（旧数据仍在展示，横幅是"重连中"） */
  | 'reconnecting';

/** 订阅过滤器：与 wsClientMessageSchema 的 filter 字段同形（schemas.ts:170-179）。 */
export interface TimelineFilter {
  teamId?: string;
  projectId?: string;
  taskId?: string;
  conversationId?: string;
  agentId?: string;
  types?: string[];
}

/** 一条订阅的完整状态。一条连接可挂多个订阅（左树/时间流/检查器各订各的）。 */
export interface SubscriptionState {
  readonly id: string;
  /** 重连重订时原样带回去——过滤条件变了就不是"重订"而是新订阅 */
  readonly filter: TimelineFilter;
  /** 严格按 seq 单调递增；已有前缀的引用与位置永不变动 */
  readonly events: readonly KernelEvent[];
  /**
   * 已收下的最大 seq，即下一次重订的排他游标。
   * tailOnly 且尚未收到回执时无意义（见 {@link resubscribeMessage}）。
   */
  readonly deliveredSeq: number;
  /** 最近一次 subscribe 回执带的 latestSeq；回执未到为 null */
  readonly latestSeq: number | null;
  /** subscribe 已发（或断线后待重发）、回执未到 */
  readonly awaitingAck: boolean;
  /**
   * 初次订阅用了 since=null（只要新事件）且尚未收到回执。
   * 回执一到就把 deliveredSeq 钉在 latestSeq 上并永久转为数字游标——
   * 否则断线重连会再次"只要新事件"，把断线窗口内的事件静默漏掉。
   */
  readonly tailOnly: boolean;
}

export interface TimelineState {
  readonly connection: ConnectionStatus;
  readonly subscriptions: Readonly<Record<string, SubscriptionState>>;
}

/** 服务端 → 客户端消息（api/ws.ts 类注释里的协议）。 */
export type WsServerMessage =
  | { type: 'subscribed'; id: string; latestSeq: number }
  | { type: 'event'; subscription: string; event: KernelEvent }
  | { type: 'unsubscribed'; id: string }
  | { type: 'pong' }
  | { type: 'error'; id?: string; error: { code: string; message: string; details?: unknown } };

/** 重订消息：{@link resubscribeMessage} 的产物，可直接 JSON.stringify 发给服务端。 */
export interface SubscribeMessage {
  type: 'subscribe';
  id: string;
  filter: TimelineFilter;
  /** 排他游标；null = 只要新事件（仅初订未回执时） */
  since: number | null;
}

export function initialState(): TimelineState {
  return { connection: 'connecting', subscriptions: {} };
}

export function connectionOpened(state: TimelineState): TimelineState {
  if (state.connection === 'open') return state;
  return { ...state, connection: 'open' };
}

/**
 * 连接断了。
 *
 * - 首连从没成功过 → 保持 connecting（用户面前没有旧数据，谈不上"重连"）。
 * - 已经 open / reconnecting → reconnecting。
 * - 所有订阅转 awaitingAck：数据**原样保留**（用户还在看），等重订回执刷新
 *   latestSeq 后补收计数才重新有意义。
 */
export function connectionLost(state: TimelineState): TimelineState {
  const connection: ConnectionStatus = state.connection === 'connecting' ? 'connecting' : 'reconnecting';
  let subscriptionsChanged = false;
  const subscriptions: Record<string, SubscriptionState> = {};
  for (const [id, sub] of Object.entries(state.subscriptions)) {
    if (sub.awaitingAck) {
      subscriptions[id] = sub;
    } else {
      subscriptions[id] = { ...sub, awaitingAck: true };
      subscriptionsChanged = true;
    }
  }
  if (connection === state.connection && !subscriptionsChanged) return state;
  return { connection, subscriptions };
}

/**
 * 登记一条新订阅（随后由调用方把 subscribe 消息发出去）。
 *
 * `since` 语义与服务端一致（排他游标）：数字 = 从它之后补收；省略/null = 只要新事件。
 * 撞已有 id 直接抛——静默替换会把另一栏正在展示的时间流整个吞掉，
 * 属于"设了没生效"红线的变体。
 */
export function openSubscription(
  state: TimelineState,
  input: { id: string; filter?: TimelineFilter; since?: number | null },
): TimelineState {
  if (state.subscriptions[input.id] !== undefined) {
    // 文案走 t()：GUI 自产的可冒泡文本零豁免地进消息目录（gui-conventions 执法）
    throw new Error(t('store.timeline.duplicateSubscription', { id: input.id }));
  }
  const since = input.since ?? null;
  const subscription: SubscriptionState = {
    id: input.id,
    filter: input.filter ?? {},
    events: [],
    deliveredSeq: since ?? 0,
    latestSeq: null,
    awaitingAck: true,
    tailOnly: since === null,
  };
  return {
    ...state,
    subscriptions: { ...state.subscriptions, [input.id]: subscription },
  };
}

/** 移除一条订阅（本地退订或收到 unsubscribed 回执）。陌生 id 原样返回。 */
export function closeSubscription(state: TimelineState, id: string): TimelineState {
  if (state.subscriptions[id] === undefined) return state;
  const subscriptions = { ...state.subscriptions };
  delete subscriptions[id];
  return { ...state, subscriptions };
}

/**
 * subscribe 回执：`{ type: 'subscribed', id, latestSeq }`。
 *
 * tailOnly 的首个回执把 deliveredSeq 钉在 latestSeq（服务端此刻也是这么记的，
 * 见 ws.ts handleSubscribe 的 `deliveredSeq: since ?? latestSeq`），
 * 此后永久使用数字游标。陌生 id（已退订后的迟到回执）静默忽略。
 */
export function applySubscribed(state: TimelineState, id: string, latestSeq: number): TimelineState {
  const sub = state.subscriptions[id];
  if (sub === undefined) return state;
  const next: SubscriptionState = {
    ...sub,
    latestSeq,
    awaitingAck: false,
    deliveredSeq: sub.tailOnly ? latestSeq : sub.deliveredSeq,
    tailOnly: false,
  };
  return { ...state, subscriptions: { ...state.subscriptions, [id]: next } };
}

/**
 * 一条事件到达。
 *
 * - 陌生订阅 id（退订后的迟到投递）→ 原样返回同一个状态对象。
 * - `seq <= deliveredSeq` → 重复（补投与实时衔接处的重叠、排他游标那条本身），
 *   同样原样返回——**引用不变**，消费端可据此零成本跳过通知。
 * - 其余 → 追加到末尾。服务端保证单条订阅内 seq 严格单调（backfill 先行、
 *   期间实时事件进 pending、补完冲刷），所以通过去重的事件必然大于队尾，
 *   追加即有序；已有前缀的引用与位置不动。
 */
export function applyEvent(state: TimelineState, subscriptionId: string, event: KernelEvent): TimelineState {
  const sub = state.subscriptions[subscriptionId];
  if (sub === undefined) return state;
  if (event.seq <= sub.deliveredSeq) return state;
  const next: SubscriptionState = {
    ...sub,
    events: [...sub.events, event],
    deliveredSeq: event.seq,
  };
  return { ...state, subscriptions: { ...state.subscriptions, [subscriptionId]: next } };
}

/** 服务端消息统一入口：路由到对应动作。pong / error 不改状态（error 由接线层日志）。 */
export function applyServerMessage(state: TimelineState, message: WsServerMessage): TimelineState {
  switch (message.type) {
    case 'subscribed':
      return applySubscribed(state, message.id, message.latestSeq);
    case 'event':
      return applyEvent(state, message.subscription, message.event);
    case 'unsubscribed':
      return closeSubscription(state, message.id);
    case 'pong':
    case 'error':
      return state;
  }
}

/**
 * 生成重连（或初次）订阅消息：`since = deliveredSeq`（排他，无重复无缺口）。
 *
 * 唯一的例外是 tailOnly 且回执从没到过：那时 deliveredSeq 没有意义，
 * 只能继续 `since: null` 要新事件。陌生 id 返回 null。
 */
export function resubscribeMessage(state: TimelineState, id: string): SubscribeMessage | null {
  const sub = state.subscriptions[id];
  if (sub === undefined) return null;
  return {
    type: 'subscribe',
    id: sub.id,
    filter: sub.filter,
    since: sub.tailOnly ? null : sub.deliveredSeq,
  };
}

/**
 * "正在补收 N 条"的 N。追平（或超过，实时事件已越过订阅时刻的 latestSeq）后为 0；
 * 回执未到时也是 0——不知道要补多少就不许瞎报数字。
 *
 * 这个减法只有在 `latestSeq` 是**本订阅**的最新 seq 时才会归零（服务端契约见
 * ws.ts latestSeqFor）：拿全库 seq 去减一条过滤订阅的游标，差值恒为正。
 */
export function backfillRemaining(state: TimelineState, id: string): number {
  const sub = state.subscriptions[id];
  if (sub === undefined || sub.awaitingAck || sub.latestSeq === null) return 0;
  return Math.max(0, sub.latestSeq - sub.deliveredSeq);
}

/**
 * 极简可订阅 store：`getState` / `subscribe` 与 React 的 useSyncExternalStore
 * 直接兼容，动作方法与上面的纯函数一一对应。状态引用没变就不通知——
 * 重复事件、迟到投递都不会引发一轮空渲染。
 */
export interface TimelineStore {
  getState(): TimelineState;
  /** 返回退订函数 */
  subscribe(listener: () => void): () => void;
  connectionOpened(): void;
  connectionLost(): void;
  openSubscription(input: { id: string; filter?: TimelineFilter; since?: number | null }): void;
  closeSubscription(id: string): void;
  applyServerMessage(message: WsServerMessage): void;
  resubscribeMessage(id: string): SubscribeMessage | null;
  backfillRemaining(id: string): number;
}

export function createTimelineStore(): TimelineStore {
  let state = initialState();
  const listeners = new Set<() => void>();

  function setState(next: TimelineState): void {
    if (next === state) return;
    state = next;
    for (const listener of [...listeners]) listener();
  }

  return {
    getState: () => state,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    connectionOpened: () => setState(connectionOpened(state)),
    connectionLost: () => setState(connectionLost(state)),
    openSubscription: (input) => setState(openSubscription(state, input)),
    closeSubscription: (id) => setState(closeSubscription(state, id)),
    applyServerMessage: (message) => setState(applyServerMessage(state, message)),
    resubscribeMessage: (id) => resubscribeMessage(state, id),
    backfillRemaining: (id) => backfillRemaining(state, id),
  };
}

export { classifyEvent, domainOf } from './event-shapes.js';
export type { EventShape } from './event-shapes.js';
