/**
 * 协作空间域的内核事件类型（SPEC §7：新增语义加事件类型）。
 *
 * 命名沿用 `<域>.<对象>.<动作>`。空间事件挂在它 subject 的关联字段上
 * （`conversation_id` / `project_id` / `task_id`），所以它们会自然出现在人机频道的
 * 时间流、项目活动流、任务线程里——不必给 events 表加 `space_id` 一列。
 *
 * ## 这里刻意没有 `notification.space.*`
 *
 * 与项目域同款理由（见 projects/events.ts）：Inbox 条目要靠某个动作 resolve 掉，
 * 而本票没有"处理空间通知"的动作，发了只会永久堆积。
 *
 * ## 成员变动**不唤醒**任何人
 *
 * 用户定案第 5 条：房间消息默认不唤醒全部 Agent。加成员只是给了可见性与通信能力，
 * 不是一件需要把全体叫起来的事——把它做成唤醒会让"组一次队"烧掉全队一轮额度。
 * 所以这几条事件只落库，没有任何投递动作。
 */
export const SPACE_EVENT_TYPES = {
  /** 空间开出来了。payload: { title, kind, origin, subjectType, subjectId, members } */
  created: 'space.lifecycle.created',
  /**
   * 加了一个成员。payload: { member, addedBy, memberCount }
   *
   * `actor` 是这次动作的发起者，`payload.addedBy` 与它一致但会**落在成员行上**——
   * 事件要靠时间倒查，而"这个成员现在是谁拉进来的"是一个当前态问题（票上第 11 条）。
   */
  memberAdded: 'space.member.added',
  /** 移除了一个成员。payload: { member, removedBy, memberCount } */
  memberRemoved: 'space.member.removed',
  /** task_thread 改派半途失败后，成员表已恢复到旧执行者。 */
  memberReplacementRolledBack: 'space.member.replacement_rolled_back',
  /**
   * 冻结 / 解冻。payload: { from, to, trigger, label, note, driver }
   *
   * `driver` 说清是谁驱动的：`subject`（任务收尾、项目暂停/恢复——内核跟着 subject 同步）
   * 还是 `manual`（人或建它的 Agent 显式冻结）。少了它，事后看不出一个空间是
   * "因为任务做完了"冻的，还是"有人手工冻的"。
   */
  statusChanged: 'space.status.changed',
  /**
   * 成员关系向下同步到派生投影（票上第 5 条：单向同步链）。
   *
   * payload: { projection, participants, prunedAgentSessionIds }
   * 存在的理由是这条链**必须可观测**：同步静默失败的症状是"人明明把 Agent 拉进来了、
   * 消息却投不到它"，而那与"对面还没回"长得一模一样。
   */
  projectionSynced: 'space.projection.synced',
} as const;
