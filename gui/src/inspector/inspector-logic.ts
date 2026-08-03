/**
 * 检查器的纯逻辑层：订阅装配、刷新判据、成员来源解析、端点路径。
 *
 * 与 room-logic.ts 同款纪律：全部 `(输入) -> 输出` 纯函数，React 无关，
 * node:test 里穷举（test/unit/gui-inspector-*.test.ts）。检查器不 import
 * 房间的实现文件——两边并行开发，各自持有自己的规则副本入口是耦合源，
 * 所以这里的判据独立成文并独立测试。
 */

import {
  QUOTA_EVENT_TYPES,
  isQuotaRefreshEvent,
  quotaOpenInput,
  refreshVersion,
} from '../store/event-refresh.js';

/** 任务检查器的订阅 id（与房间的 `room:task:<id>` 并存，同一条 WS 连接多路复用）。 */
export function inspectorSubscriptionId(taskId: string): string {
  return `inspector:task:${taskId}`;
}

/** 厂商池刷新订阅的 id。整个检查器同刻只挂一个，固定 id 即可。 */
export const QUOTA_SUBSCRIPTION_ID = 'inspector:quota';

/** 检查器那条厂商池订阅的完整装配（过滤条件与判据同源，见 store/event-refresh）。 */
export function inspectorQuotaOpenInput(): ReturnType<typeof quotaOpenInput> {
  return quotaOpenInput(QUOTA_SUBSCRIPTION_ID);
}

// 厂商池刷新判据与订阅常量已上移共享：store/event-refresh.ts。
// 那两类事件**不挂 taskId 也不挂 projectId**（额度是厂商账号级事实），必须单开
// 一条 types 过滤的订阅——驾驶舱后来在同一个坑上摔过一次，所以判据只留一份。
export { QUOTA_EVENT_TYPES, isQuotaRefreshEvent };

// 状态区的任务详情刷新判据与 TaskMetaBar 同义，已上移共享：
// store/task-refresh.ts 的 isTaskDetailRefreshEvent，这里不再持有副本。

/**
 * 参与者区需要重拉空间成员的事件。task_thread 空间的 space.* 事件带 taskId
 * （spaces/service.ts:1567 correlationOf：subjectType=task → taskId），
 * 所以任务订阅里看得到。member.added/removed/replacement_rolled_back 全归
 * `space.member.` 前缀；空间刚开出来（lifecycle.created）也拉一次。
 */
export function isMembersRefreshEvent(type: string): boolean {
  return type.startsWith('space.member.') || type === 'space.lifecycle.created';
}

/**
 * 任务 → 它的线程空间详情端点。`/api/spaces/:ref` 接受 `task:tsk_…` 形态的
 * subject 引用（space-routes.ts:106-121 + spaces/service.ts:160-184 resolve），
 * 响应 `{space, members, nextCursor, memberCount}`，成员行自带 addedBy/addedAt。
 */
export function taskSpaceDetailPath(taskId: string): string {
  return `/api/spaces/${encodeURIComponent(`task:${taskId}`)}`;
}

/** 成员的 addedBy 来源（actor 串：kernel / human / agent:<id>）。 */
export type MemberSource =
  | { kind: 'kernel' }
  | { kind: 'human' }
  | { kind: 'agent'; agentId: string }
  | { kind: 'unknown'; raw: string };

/**
 * addedBy → 来源判别。认不出的值如实透传（不猜成 kernel——猜错的审计标注
 * 比没有标注更糟）。
 */
export function memberSource(addedBy: string): MemberSource {
  const trimmed = addedBy.trim();
  if (trimmed === 'kernel') return { kind: 'kernel' };
  if (trimmed === 'human') return { kind: 'human' };
  if (trimmed.startsWith('agent:')) {
    const agentId = trimmed.slice('agent:'.length);
    if (agentId !== '') return { kind: 'agent', agentId };
  }
  return { kind: 'unknown', raw: addedBy };
}

// 展示用错误文本与房间同义，已合并到共享 helper：api/error-text.ts 的
// errorText（apiErrorShape 还原、details 保留），这里不再持有副本。

// 事件流 → 刷新版本号的实现已上移共享：store/event-refresh.ts 的 refreshVersion
// （此前驾驶舱 eventCount / 收件箱 inboxRefreshVersion 与它同体三份）。
// 检查器的既有调用点与测试仍从本模块取，行为不变。
export { refreshVersion };
