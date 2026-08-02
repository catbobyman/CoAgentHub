/**
 * 任务详情的刷新判据（16 号票收口去重）：收到这类事件即应重新
 * GET /api/tasks/:id——REST 动作后不做乐观更新，一律等 WS 事件再刷新。
 *
 * 此前 room-logic 的 isTaskMetaRefreshEvent 与 inspector-logic 的
 * isTaskDetailRefreshEvent 判据同体两份；"到达即重拉任务详情"是同一条语义，
 * 上移共享。覆盖面：
 * - status.changed 覆盖一切状态迁移；
 * - lifecycle 族覆盖改派/撤单等（执行者变了但可能没有状态迁移）；
 * - result.submitted 覆盖 result.md 摘要出现与 revisionCount/lastNote
 *   随验收变化的场景。
 */
export function isTaskDetailRefreshEvent(type: string): boolean {
  return (
    type === 'task.status.changed' ||
    type === 'task.result.submitted' ||
    type.startsWith('task.lifecycle.')
  );
}
