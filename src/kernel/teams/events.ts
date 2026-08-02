/**
 * 团队域的内核事件类型（05 号票；SPEC §7：新增语义加事件类型，而不是加表）。
 *
 * 命名遵守 `<域>.<对象>.<动作>`。**全部带 `team_id` 关联字段**——SPEC §7 的
 * "团队页 = 按 team_id 全量频道"就是靠它投影的，漏了它这些事件在团队视图里
 * 一条都看不见。
 *
 * ## 为什么"改了文件"这件事没有事件
 *
 * 因为文件是真相（票上第 1 条）。人用编辑器改 team.yaml 时内核压根不在场，
 * 造一条"团队被修改"事件就得靠轮询文件 mtime，而那种事件的时间戳与真实修改
 * 时刻永远差一截、还会漏掉"改回去了"。团队的当前态一律现读文件；事件只记
 * **经内核发生的动作**（建团队、增删成员、按模板实例化）。
 */
export const TEAM_EVENT_TYPES = {
  /** 建了一个团队目录（人经 CLI/REST；Agent 没有这条路——必须经 request_human） */
  assetCreated: 'team.asset.created',
  memberAdded: 'team.member.added',
  memberRemoved: 'team.member.removed',
  /** 按模板实例化出一个 Agent（SPEC §5：Manager 可从既有模板自主实例化） */
  memberInstantiated: 'team.member.instantiated',
  /** 人在团队频道发布的消息；频道与项目活动都直接投影这一份事件。 */
  channelMessage: 'team.channel.message',
} as const;
