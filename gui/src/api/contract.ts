/**
 * 外壳（shell）与任务房间（room）两个并行实现面之间的契约。**主脑持有，双方只读。**
 *
 * - 外壳实现 {@link ApiClient}（gui/src/api/client.ts）与 WS 接线，并在主视图槽位
 *   挂载房间组件；房间只依赖本文件的类型 + store 的导出，不 import 外壳的实现文件。
 * - 改这份契约先报主脑——两边同时在飞，单方面改契约等于把另一边推下悬崖。
 */

/** 内核结构化错误经 HTTP 抵达 GUI 后的还原形态（shared/errors.ts 的 ErrorPayload.error）。 */
export interface ApiErrorShape {
  code: string;
  message: string;
  details?: Record<string, unknown>;
}

/**
 * REST 薄客户端。语义对齐 src/cli/api-client.ts：非 2xx 时抛出携带
 * {@link ApiErrorShape} 的 Error（实现自定具体类，但必须能取回 code/message/details——
 * emergency-stop 部分成功的摘要就埋在 details.summary 里，吞掉它会把部分成功
 * 显示成完全失败）。凭据是 httpOnly cookie，浏览器自动带，这里不做任何凭据处理。
 */
export interface ApiClient {
  get<T>(path: string): Promise<T>;
  post<T>(path: string, body?: unknown): Promise<T>;
  /**
   * 删除。内核对少数几处刻意只给 DELETE、不设 POST 别名（如
   * `DELETE /api/spaces/:ref/members/:member`），所以这条不是"为了对称"而存在。
   *
   * 走同一个 request 通道才能拿到同一套超时翻译、错误体还原与 401 闸门——
   * 视图层自己 fetch 会同时绕开这三样，凭据过期时给出与全局不同的答案。
   */
  del<T>(path: string, body?: unknown): Promise<T>;
}

/** A 时间流的三种目标对象（SPEC §12.2：Task / Conversation / 团队频道）。 */
export type RoomTarget =
  | { kind: 'task'; id: string }
  | { kind: 'conversation'; id: string }
  | { kind: 'team'; name: string };

import type { TimelineFilter, TimelineState } from '../store/timeline.js';

/**
 * 时间流中枢：一条 WS 连接多路复用全部订阅（api/ws.ts 的既有设计——
 * "GUI 三栏各订各的不必开多条连接"）。外壳实现（ws-manager），房间与左树消费。
 */
export interface TimelineHub {
  /** React useSyncExternalStore 兼容。 */
  subscribe(listener: () => void): () => void;
  getState(): TimelineState;
  /** 开一条订阅并（在连接可用时）发出 subscribe 消息；id 撞车抛错。 */
  open(input: { id: string; filter?: TimelineFilter; since?: number | null }): void;
  close(id: string): void;
  /** "正在补收 N 条" 的 N；订阅不存在或已追平为 0。 */
  backfillRemaining(id: string): number;
}

/** 房间组件的装配 props。 */
export interface RoomMountProps {
  target: RoomTarget;
  api: ApiClient;
  hub: TimelineHub;
  /**
   * 对象导航（28 号票裁决 6）。房间层把它递给需要跳转的少数几处——
   * 物化事件卡进新任务房间、事件卡的任务锚点、会话房间进它的协作空间。
   * 类型即 shell/routing 的 SelectedObject；不引全局 router context，
   * 卡片保持纯组件可单测（导航是可选 prop，不传即纯展示）。
   */
  onSelect: (selected: import('../shell/routing.js').SelectedObject) => void;
}
