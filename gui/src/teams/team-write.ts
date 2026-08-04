/**
 * 团队写动作的执行 seam（28 号票三档 3B），形态照 spaces/space-write.ts。
 *
 * 移出成员的唯一入口是 `DELETE /api/teams/:name/members/:member`——内核**刻意
 * 没有**给它 POST 别名（team-routes.ts 顶部：一次"名单改成这样"回答不了"是谁把
 * 某个成员去掉的"）。契约 {@link ApiClient} 因此带了 `del`，与 `post` 走同一条
 * request 通道（同一套超时翻译、错误体还原与 401 闸门）；视图层自己 fetch 会同时
 * 绕开这三样。
 *
 * 本文件只剩"请求计划 → 客户端方法"的一行分派：计划怎么算在 team-actions.ts，
 * 怎么发在 api/client.ts，这里不夹带第三份判据。
 */
import type { ApiClient } from '../api/contract.js';
import type { TeamWriteRequest } from './team-actions.js';

/**
 * 执行一次写动作。**不做乐观更新**：调用方只据响应显示"内核收下了"，
 * 清单靠 `team.*` 事件驱动重拉；被拒绝时原样展示内核错误体。
 */
export function runTeamWrite<T>(api: ApiClient, request: TeamWriteRequest): Promise<T> {
  return request.method === 'POST'
    ? api.post<T>(request.path, request.body)
    : api.del<T>(request.path, request.body);
}
