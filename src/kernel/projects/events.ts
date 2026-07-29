/**
 * 项目域的内核事件类型（SPEC §7：新增语义加事件类型，不加表）。
 *
 * 命名沿用 `<域>.<对象>.<动作>`。**项目活动流 = 这些事件（以及项目下任务、
 * Agent 的事件）按 `project_id` 的投影**（SPEC §7、§12.2 的项目详情页「活动」标签）——
 * 消息只存一份，任务线程与项目活动页看的是同一批行，不是两份拷贝。
 *
 * ## 这里刻意没有 `notification.project.*`
 *
 * Inbox 是 `notification.*` 的投影，而条目要靠某个动作把它 resolve 掉
 * （见 kernel/inbox/projection.ts）。本票没有任何"处理项目通知"的动作，
 * 发了就只会在收件箱里永久堆积——那比不发更糟。项目里还有未完成任务时
 * 关项目，走的是**当场报 conflict**（见 ProjectService.complete），
 * 而不是发一条没人能消掉的通知。
 */
export const PROJECT_EVENT_TYPES = {
  /** 项目诞生。**直接创建与升格都发它**——两个入口共用同一领域服务（SPEC §4） */
  created: 'project.lifecycle.created',
  /**
   * 由 Conversation / Task 升格而来。
   *
   * 与 created 并存而不是替代它：created 说"有了这么个项目"，promoted 说
   * "它是从哪条线程/哪个任务长出来的"。合成一条的话，人机频道的时间流里
   * 项目就是凭空冒出来的，而"这活怎么升级成项目的"恰恰是人最想回溯的一段。
   */
  promoted: 'project.lifecycle.promoted',
  /** 每一次状态迁移都产生一条，payload: { from, to, trigger, label, note } */
  statusChanged: 'project.status.changed',
  /** 换/删 Leader（SPEC §4：换/删 Leader 项目仍在） */
  leaderChanged: 'project.lifecycle.leader_changed',
  /** 属性变更：goal / strict / plan_path。payload.changed 列出这次改了哪几项 */
  updated: 'project.lifecycle.updated',
  /** 一个既有任务被挂进项目（升格链条的第二步，或人事后归置） */
  taskAttached: 'project.lifecycle.task_attached',
} as const;
