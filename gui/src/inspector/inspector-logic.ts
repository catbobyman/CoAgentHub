/**
 * 检查器的纯逻辑层：订阅装配、刷新判据、成员来源解析、端点路径。
 *
 * 与 room-logic.ts 同款纪律：全部 `(输入) -> 输出` 纯函数，React 无关，
 * node:test 里穷举（test/unit/gui-inspector-*.test.ts）。检查器不 import
 * 房间的实现文件——两边并行开发，各自持有自己的规则副本入口是耦合源，
 * 所以这里的判据独立成文并独立测试。
 */

/** 任务检查器的订阅 id（与房间的 `room:task:<id>` 并存，同一条 WS 连接多路复用）。 */
export function inspectorSubscriptionId(taskId: string): string {
  return `inspector:task:${taskId}`;
}

/** 厂商池刷新订阅的 id。整个检查器同刻只挂一个，固定 id 即可。 */
export const QUOTA_SUBSCRIPTION_ID = 'inspector:quota';

/**
 * 厂商池快照需要重拉的事件类型（16-api-surface.md §2.2 notification 族）。
 * 这两类事件**不挂 taskId**（额度是厂商账号级事实），所以要单开一条
 * types 过滤的订阅，而不是指望任务订阅里能看到它们。
 */
export const QUOTA_EVENT_TYPES: readonly string[] = [
  'notification.quota.frozen',
  'notification.quota.unfrozen',
];

export function isQuotaRefreshEvent(type: string): boolean {
  return QUOTA_EVENT_TYPES.includes(type);
}

/**
 * 状态区需要重新 GET /api/tasks/:id 的事件（REST 动作后不做乐观更新，
 * 一律等 WS 事件再刷新）。判据与 TaskMetaBar 的刷新面一致但独立成文：
 * status.changed 覆盖一切迁移；lifecycle 族覆盖改派/撤单等；result.submitted
 * 覆盖 revisionCount/lastNote 随验收变化的场景。
 */
export function isTaskDetailRefreshEvent(type: string): boolean {
  return (
    type === 'task.status.changed' ||
    type === 'task.result.submitted' ||
    type.startsWith('task.lifecycle.')
  );
}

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

/**
 * 展示用错误文本：内核结构化错误（携带 code/message 的抛出物）的中文 message
 * 按原样直显，兜底取 Error.message。检查器不 import 房间的同名工具——
 * 并行开发的文件所有权边界，规则本身只有三行。
 */
export function errorMessageOf(error: unknown): string {
  if (typeof error === 'object' && error !== null) {
    const candidate = error as { code?: unknown; message?: unknown };
    if (typeof candidate.code === 'string' && typeof candidate.message === 'string') {
      return candidate.message;
    }
  }
  if (error instanceof Error) return error.message;
  return String(error);
}

/**
 * 事件流 → 刷新版本号：符合判据的事件计数。版本号变了组件才重新 GET——
 * 与 TimelineRoom 的 statusVersion 同构（事件只存一份，前缀引用不变，
 * 计数在 useMemo 里是便宜的）。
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
