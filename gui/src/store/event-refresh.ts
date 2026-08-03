/**
 * 事件流 → 刷新版本号的唯一真相，以及跨视图共用的刷新判据（xhigh 评审收口去重）。
 *
 * 收口前的形态：同一个"数命中判据的事件条数"函数在三处各写一份
 * （dashboard-logic.eventCount / inspector-logic.refreshVersion /
 * inbox-logic.inboxRefreshVersion），`isInboxRefreshEvent` 两份，
 * `isQuotaRefreshEvent` 两份且判据已经分叉（一处按前缀、一处按两元素白名单）。
 * 判据分叉的后果不是"多写几行"，而是两个面对同一条事件给出不同答案——
 * 驾驶舱与检查器谁对谁错没人说得清。所以规则上移，各面只留调用点。
 *
 * 与 store/task-refresh.ts、api/error-text.ts 同款做法：共享的规则放 store，
 * i18n 文案键不上移（分片有所有权，见 i18n/index.ts 头注释）。
 */
import { NOTIFICATION_TYPE_PREFIX } from '../../../src/kernel/inbox/projection.js';
import type { TimelineFilter } from './timeline.js';

/**
 * 事件流 → 刷新版本号：符合判据的事件计数。版本号变了组件才重新 GET——
 * 事件只当刷新铃，不做乐观更新（16-api-surface.md §6）。
 *
 * 事件只存 hub 一份且前缀引用不变，所以逐次全量计数在 useMemo 里是便宜的。
 */
export function refreshVersion(
  events: readonly { type: string }[],
  predicate: (type: string) => boolean,
): number {
  let version = 0;
  for (const event of events) {
    if (predicate(event.type)) version += 1;
  }
  return version;
}

/**
 * 收件箱投影重拉判据：收件箱的唯一来源是 `notification.*` 这一族事件
 * （含处理标记 notification.item.resolved）。前缀取自内核投影模块，不抄字符串。
 */
export function isInboxRefreshEvent(type: string): boolean {
  return type.startsWith(NOTIFICATION_TYPE_PREFIX);
}

/**
 * 厂商池快照需要重拉的事件类型（16-api-surface.md §2.2 notification 族）。
 *
 * 这两类事件在内核里 **不挂 projectId 也不挂 taskId**（额度是厂商账号级事实——
 * quota/pool.ts 的 eventLog.append 只给 type/actor/payload）。所以任何按
 * projectId / taskId 过滤的订阅都永远收不到它们：要刷新厂商池，必须单开一条
 * types 过滤（或无过滤）的订阅。这条坑检查器踩过一次，驾驶舱又踩了一次。
 */
export const QUOTA_EVENT_TYPES: readonly string[] = [
  'notification.quota.frozen',
  'notification.quota.unfrozen',
];

export function isQuotaRefreshEvent(type: string): boolean {
  return QUOTA_EVENT_TYPES.includes(type);
}

/**
 * 厂商池订阅的装配。id 由调用方给（hub.open 撞 id 会抛，各面自命名空间：
 * `inspector:quota` / `dashboard:project:<id>:quota`），过滤条件与 since 同源。
 */
export function quotaOpenInput(id: string): {
  id: string;
  filter: TimelineFilter;
  since: null;
} {
  return { id, filter: { types: [...QUOTA_EVENT_TYPES] }, since: null };
}

export { NOTIFICATION_TYPE_PREFIX };
