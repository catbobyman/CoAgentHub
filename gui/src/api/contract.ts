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
}

/** A 时间流的三种目标对象（SPEC §12.2：Task / Conversation / 团队频道）。 */
export type RoomTarget =
  | { kind: 'task'; id: string }
  | { kind: 'conversation'; id: string }
  | { kind: 'team'; name: string };

/** 房间组件的装配 props。store 类型从 gui/src/store/timeline.ts 取（createTimelineStore 的返回）。 */
export interface RoomMountProps {
  target: RoomTarget;
  api: ApiClient;
}
