/**
 * 空间写动作的执行 seam（27 号票）。
 *
 * 移除成员的唯一入口是 `DELETE /api/spaces/:ref/members/:member`——内核**刻意
 * 没有**给它一条 POST 别名（space-routes.ts 顶部：一次整体覆盖无法回答"是谁把
 * 某个成员移出去的"）。契约 {@link ApiClient} 因此带了 `del`，与 `get`/`post`
 * 走同一条 request 通道（同一套超时翻译、错误体还原与 401 闸门）。
 *
 * 本文件只剩"请求计划 → 客户端方法"的一行分派：计划怎么算在 spaces-logic.ts，
 * 怎么发在 api/client.ts，这里不夹带第三份判据。
 */
import type { ApiClient } from '../api/contract.js';
import type { SpaceWriteRequest } from './spaces-logic.js';

/**
 * 执行一次写动作。**不做乐观更新**：调用方只据响应显示"内核收下了"，
 * 清单靠 `space.*` 事件驱动重拉（票上第 4 条：被拒绝的操作如实展示错误体）。
 */
export function runSpaceWrite<T>(api: ApiClient, request: SpaceWriteRequest): Promise<T> {
  return request.method === 'POST'
    ? api.post<T>(request.path, request.body)
    : api.del<T>(request.path, request.body);
}
