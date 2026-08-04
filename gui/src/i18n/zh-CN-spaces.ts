/**
 * 协作空间侧文案分片（27 号票：Spaces 清单页与空间详情页）。
 *
 * 分片的唯一理由是并行开发的文件所有权（同 zh-CN-shell.ts 头注释）。
 * 键一律带 `spaces.` 前缀；其他分片不得写入 spaces.* 键。
 *
 * 边界提醒：内核产生的中文（空间 title、错误 message、可达性判词）按原样展示，
 * 不进本目录——它们是内核的答案，翻译一遍等于在 GUI 里造第二份说法。
 */
export const zhSpaces = {
  // ---- 清单页 ----
  'spaces.list.hint':
    '协作空间决定「谁能看见谁、谁能跟谁通信」。空间本身没有消息流——消息在它锚定的会话 / 项目 / 任务上。',
  'spaces.list.loading': '正在加载协作空间…',
  'spaces.list.loadError': '协作空间列表加载失败：{message}',
  'spaces.list.empty': '还没有协作空间。',
  'spaces.list.windowCount': '本页 {count} 个',
  'spaces.list.mayHaveMore':
    '这一页装满了（每页 {limit} 个），后面可能还有——响应里的 count 是本页条数，不是总数。',
  'spaces.list.loadMore': '加载更多空间',
  'spaces.list.loadingMore': '正在加载下一页…',
  'spaces.list.noMore': '已经列到底了。',
  'spaces.list.subjectOf': '锚定 {subject}',

  // ---- 新建空间（3B；POST /api/spaces。人建的恒为会话空间——内核不收 kind） ----
  'spaces.create.button': '新建空间',
  'spaces.create.title': '新建协作空间',
  'spaces.create.submit': '创建并进入',
  'spaces.create.cancel': '取消',
  'spaces.create.titleLabel': '空间名称',
  'spaces.create.titleHint': '人建的空间恒为会话空间——它会连同一条会话线程一起诞生。',
  'spaces.create.membersLabel': '初始成员（可选）',
  'spaces.create.membersHint': '你自己会自动加入。Agent 与团队也可以之后在详情页再加。',
  'spaces.create.candidatesLoading': '正在加载候选…',
  'spaces.create.candidatesError': '候选加载失败：{message}',
  'spaces.create.agentsGroup': 'Agents',
  'spaces.create.teamsGroup': '团队',
  'spaces.create.noCandidates': '暂无可选的 Agent 或团队。',
  // 内核只有 freeze 没有删除，建之前说清楚
  'spaces.create.irreversibleNote': '空间建好后只能冻结、不能删除。',
  'spaces.create.pending': '正在创建…',
  // 建空间的 400 会把「哪个 memberRef 解析不出来」放进 details，只显示 message 看不见它
  'spaces.create.errorTitle': '空间没能建出来',

  // ---- 过滤器 ----
  'spaces.filter.kind': '类型',
  'spaces.filter.status': '状态',
  'spaces.filter.all': '全部',

  // ---- 枚举展示（取值全集来自内核状态机，这里只给说法）----
  'spaces.kind.conversation': '会话空间',
  'spaces.kind.project': '项目空间',
  'spaces.kind.task_thread': '任务线程',
  'spaces.origin.kernel': '内核自动开的',
  'spaces.origin.human': '人建的',
  'spaces.origin.agent': 'Agent 建的',
  'spaces.status.active': '进行中',
  'spaces.status.frozen': '已冻结',
  'spaces.memberType.human': '人',
  'spaces.memberType.agent': 'Agent',
  'spaces.memberType.team': '团队',
  'spaces.subject.conversation': '会话',
  'spaces.subject.project': '项目',
  'spaces.subject.task': '任务',

  // ---- 详情页 ----
  'spaces.detail.loading': '正在加载空间详情…',
  'spaces.detail.loadError': '空间详情加载失败：{message}',
  'spaces.detail.field.id': '空间 id',
  'spaces.detail.field.kind': '类型',
  'spaces.detail.field.origin': '来源',
  'spaces.detail.field.status': '状态',
  'spaces.detail.field.createdBy': '创建者',
  'spaces.detail.field.subject': '锚定对象',
  'spaces.detail.field.createdAt': '建于',
  'spaces.detail.field.updatedAt': '最近变动',
  'spaces.detail.openSubject': '进{subject}时间流',
  'spaces.detail.noStream':
    '空间自己没有消息流：消息只存一份，挂在它锚定的对象上。要看这拨人说了什么，点上面的锚定对象进时间流。',

  // ---- 成员清单 ----
  'spaces.members.title': '成员',
  'spaces.members.loading': '正在加载成员…',
  'spaces.members.loadError': '成员加载失败：{message}',
  'spaces.members.empty': '这个空间还没有成员。',
  'spaces.members.count': '共 {count} 位',
  'spaces.members.truncated':
    '这里只列出了 {shown} 位，共 {count} 位——成员清单是分页取的，点「加载更多成员」继续。',
  'spaces.members.loadMore': '加载更多成员',
  'spaces.members.loadingMore': '正在加载下一页成员…',
  'spaces.members.addedBy': '{actor} 加进来的',
  'spaces.members.addedAt': '加入于 {time}',

  // ---- 写动作：三档可写性 ----
  'spaces.write.derivedNote':
    '任务线程的成员由内核在派单时一次写定（派单方 + 承接方），这里不提供任何修改入口——手工改了也会被下一次同步覆盖。要改变谁在这条线程上，请改任务本身（改派 / 撤单 / 新派一个任务）。',
  'spaces.write.frozenNote': '空间已冻结：历史可读、不再投递，成员也不能增删。先解冻再改。',
  'spaces.write.kernelStatusNote':
    '这一档空间的死活跟着它锚定的对象走（任务收尾 / 项目暂停时内核自动冻结），所以这里没有冻结按钮。',
  'spaces.write.remove': '移出',
  'spaces.write.removeConfirm': '确认移出 {member}',
  'spaces.write.cancel': '取消',
  'spaces.write.add': '加成员',
  'spaces.write.addTitle': '把成员拉进这个空间',
  'spaces.write.addSubmit': '拉进来',
  'spaces.write.notePlaceholder': '为什么（会进事件流，可留空）',
  'spaces.write.freeze': '冻结空间',
  'spaces.write.unfreeze': '解冻空间',
  'spaces.write.freezeConfirm': '确认冻结',
  'spaces.write.unfreezeConfirm': '确认解冻',
  'spaces.write.pending': '正在提交…',
  'spaces.write.doneNote': '内核已收下这次改动，成员清单等 space.* 事件到达后刷新。',
  'spaces.write.humanUnbounded':
    '人无边界：可以跨项目、跨团队把任何 Agent 或整个团队拉进来。下面的可达性判词由内核给出，仅作参考，不是 GUI 自己算的。',

  // ---- 候选与可达性 ----
  'spaces.candidates.loading': '正在加载候选…',
  'spaces.candidates.loadError': '候选加载失败：{message}',
  'spaces.candidates.agents': 'Agent',
  'spaces.candidates.teams': '团队',
  'spaces.candidates.empty': '没有可选的候选。',
  'spaces.candidates.alreadyIn': '已在空间里',
  'spaces.candidates.dedupeCaveat':
    '成员清单还没列全，所以候选里可能仍出现已在空间里的成员——重复拉进来内核会按幂等处理，不会多记一笔。',
  'spaces.candidates.brokenTeams': '这些团队资产读坏了，不能作为候选（{count} 个）：',
  'spaces.candidates.brokenItem': '{name}：{code} {message}',
  'spaces.reach.title': '内核可达性判据',
  'spaces.reach.checking': '正在问内核…',
  'spaces.reach.error': '可达性查询失败：{message}',
  'spaces.reach.reachable': '可达（经「{title}」）',
  'spaces.reach.unreachable': '当前不可达（{reason}）',
  'spaces.reach.alsoIn': '还共处 {count} 个未冻结空间',
} as const;
