/**
 * 团队资源页文案分片（28 号票三档 3B）。键一律带 `teams.` 前缀。
 *
 * 边界提醒：团队名、成员位名、厂商 id（claude-code / codex / kimi）、目录路径、
 * 内核错误 message 都是**数据不是文案**，原样展示，不进本目录。
 *
 * 3B 前团队清单内联在 shell/MainView.tsx，用的是 `shell.teams.*` 五个键；
 * 迁出成两级页后那五个键随之退役（tsc 会验证无人引用）。
 */
export const zhTeams = {
  // ---- 清单页 --------------------------------------------------------------
  'teams.list.hint': '团队是文件资产（一个目录一支团队）。点开看编制与实例，或从这里新建。',
  'teams.list.loading': '正在加载团队…',
  'teams.list.loadError': '团队加载失败：{message}',
  'teams.list.empty': '还没有团队',
  'teams.list.count': '{count} 支团队',
  'teams.list.memberCount': '{count} 名成员',
  'teams.list.instanceCount': '{count} 个在册实例',
  'teams.list.open': '查看团队 {name}',
  // broken 团队必须如实展示（16-api-surface.md §6 硬约束第 6 条）
  'teams.broken.title': '{count} 支团队读不出来',
  'teams.broken.item': '{name}（{code}）：{message}',
  'teams.broken.hint': '这些团队的目录还在，但 team.yaml 读不出来。修好文件后刷新即可。',

  // ---- 新建团队 ------------------------------------------------------------
  'teams.create.button': '新建团队',
  'teams.create.title': '新建团队',
  'teams.create.submit': '创建',
  'teams.create.cancel': '取消',
  'teams.create.nameLabel': '团队名',
  // 内核的 TEAM_NAME_PATTERN 只收这套字符集，中文名会被内核 400
  'teams.create.nameHint': '只能用字母、数字、下划线、点、连字符，且以字母或数字开头。它同时是目录名。',
  'teams.create.nameInvalid': '这个名字内核不收：只能用字母、数字、下划线、点、连字符，首字符须是字母或数字。',
  'teams.create.titleLabel': '显示名（可选）',
  'teams.create.descLabel': '说明（可选）',
  'teams.create.membersTitle': '成员编制',
  'teams.create.membersHint': '至少一名。成员是「位」不是「人」——建好后再实例化成真的 Agent。',
  'teams.create.memberNameLabel': '成员位名',
  'teams.create.memberRoleLabel': '角色',
  'teams.create.memberVendorLabel': '厂商',
  'teams.create.memberAdd': '加一名成员',
  'teams.create.memberRemove': '移除这一行',
  'teams.create.memberNameInvalid': '成员位名的字符集与团队名同规则。',
  'teams.create.needMember': '至少要有一名成员——留空的话内核会替你造一个你没建过的 worker1。',
  'teams.create.duplicateMember': '成员位名不能重复：{name}',
  'teams.create.duplicateLeader': '一支团队只能有一个 Leader。',
  // 内核建目录在前、校验在后，且没有删团队端点——这两句是防呆不是客套
  'teams.create.irreversibleNote': '团队建好后平台不提供删除：弃用要自己删目录。名称与编制请先核对。',
  'teams.create.reposNote': '管辖仓库不在这里配——建好后编辑团队目录里的 repos.yaml。',

  // ---- 详情页 --------------------------------------------------------------
  'teams.detail.loading': '正在加载团队…',
  'teams.detail.loadError': '团队加载失败：{message}',
  'teams.detail.openChannel': '打开频道',
  'teams.detail.back': '返回团队清单',
  'teams.detail.dirLabel': '团队目录',
  'teams.detail.filesLabel': '资产文件',
  // 内核显式拒绝 PATCH/PUT：改属性只能改文件，页面如实指路而不是造第二个权威
  'teams.detail.readonlyNote': '显示名、说明、厂商、模型与身份提示词都以文件为准，改它们请直接编辑上面的文件。',

  // ---- 编制与实例 ----------------------------------------------------------
  'teams.members.title': '编制',
  'teams.members.count': '{count} 名成员',
  'teams.members.empty': '暂无成员',
  'teams.members.role.leader': 'Leader',
  'teams.members.role.worker': 'Worker',
  'teams.members.promptChars': '身份提示词 {count} 字',
  'teams.members.instances': '{count} 个实例',
  'teams.members.noInstance': '未实例化',
  'teams.members.modelLabel': '模型 {model}',
  'teams.members.add': '加成员',
  'teams.members.addTitle': '加一名成员',
  'teams.members.addSubmit': '加入',
  'teams.members.remove': '移出编制',
  'teams.members.removeConfirm': '确认移出',
  'teams.members.removeCancel': '取消',
  // 内核不删提示词文件，也不动已经起来的实例——两件事都要说清楚
  'teams.members.removeNote': '移出只改名单：身份提示词文件保留，已起的实例继续活着（需要的话去 Agents 页停用）。',
  'teams.members.removedNote': '已移出 {name}。保留的提示词文件：{file}',
  'teams.members.removedLive': '这些实例仍在运行：{names}',
  'teams.members.lastOneNote': '这是最后一名成员，内核不允许移出（团队至少要有一名成员）。',

  // ---- 实例化 --------------------------------------------------------------
  'teams.instantiate.button': '实例化',
  'teams.instantiate.title': '把「{member}」实例化成 Agent',
  'teams.instantiate.submit': '创建 Agent',
  'teams.instantiate.nameLabel': 'Agent 名（可选）',
  'teams.instantiate.nameHint': '留空则用「团队-成员位」。同一成员位起第二个必须另起名字。',
  'teams.instantiate.cwdLabel': '工作目录',
  'teams.instantiate.cwdHint': '必须是完整绝对路径（Windows 要带盘符）。Agent 一旦建好，工作目录不可更改。',
  'teams.instantiate.cwdRequired': '工作目录必填。',
  'teams.instantiate.cwdAbsolute': '工作目录必须是完整绝对路径。',
  'teams.instantiate.autoStart': '创建后立即拉起进程',
  'teams.instantiate.autoStartHint': '不勾选则只登记不烧额度，下一条消息会自然唤醒它。',
  'teams.instantiate.done': '已创建 Agent {name}。',
  'teams.instantiate.openAgent': '查看这个 Agent',

  // ---- 管辖仓库（只读） ----------------------------------------------------
  'teams.repos.title': '管辖仓库',
  'teams.repos.empty': '未声明管辖仓库',
  'teams.repos.exists': '路径在',
  'teams.repos.missing': '路径不在了',
  'teams.repos.readonlyNote': '管辖声明写在团队目录的 repos.yaml 里，平台只读不改。',

  // ---- 对不上编制的实例（必须露出来，不许隐藏） ----------------------------
  'teams.unmatched.title': '不在编制内的实例',
  'teams.unmatched.note': '这些 Agent 挂着本团队，但名字对不上任何成员位（多半是 Manager 或人手工建的）。',

  // ---- 写动作的公共状态 ----------------------------------------------------
  // 只有 pending 是公共的：三个写动作各有更具体的回执（移出报保留的提示词文件与
  // 存活实例、实例化报建出来的 Agent、加成员靠编制清单自己刷新出新行），
  // 一句笼统的「内核已收下」在这三处都不如它们，故不设该键
  'teams.write.pending': '正在提交…',
} as const;
