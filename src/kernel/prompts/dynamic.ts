/**
 * 动态层提示词（SPEC §9.2 三层裁剪的**第三层**，05 号票落地）。
 *
 * | 层 | 写入者 | 内容 |
 * |---|---|---|
 * | 平台协议层 | 出厂内置，随平台升级，按角色 | 任务纪律、验收流、消息规矩、工具边界 |
 * | 身份层 | 模板作者（team.yaml + prompts/） | 是谁、专长、风格 |
 * | **动态层** | **内核 spawn 时注入** | **团队拓扑、频道、成员名单、当前任务上下文** |
 *
 * ## 为什么它必须在 spawn 时注入，而不是塞进第一条消息
 *
 * 因为它回答的是"我此刻身处什么局面"，而这个答案在**每一个回合**都要成立：
 * 一个 Worker 被唤醒续接三天前的会话时，队里可能已经多了两个人、任务线程换了一条。
 * 塞进第一条消息的话，那份拓扑会随着会话历史一路漂移下去，而模型会拿三天前的
 * 成员名单去找人——找不到的表现是"它一直在给一个不存在的 Agent 发消息"。
 * 系统提示词每次拉进程都重算，于是它永远是当下的事实。
 *
 * ## 为什么"没有事实"时返回 null，而不是渲染一段空模板
 *
 * 一个独立 Worker（不属于任何团队、还没进任何空间、手上没活）的动态层是空的。
 * 给它一段"你的团队：（无）／你的频道：（无）"只是白烧 token，还会让模型
 * 以为这是一种异常状态。没事实就不注入。
 *
 * ## 事实从哪来：调用方查，本文件只渲染
 *
 * 与 {@link import('../spaces/reachability.js').decideReachability} 同款理由做成纯函数：
 * 监督者刻意不认识任务域与空间域（见 agents/monitor.ts 顶部的说明），所以事实由
 * daemon.ts 那一层组装好传进来。这样这份文案可以对着纯数据写单测，不必连一个数据库。
 */

export interface DynamicTeamMemberFact {
  /** 模板里的成员名 */
  name: string;
  role: string;
  vendor: string;
  description: string | null;
  /** 已经实例化出来的 Agent 名；null = 这个成员位现在没人 */
  agentName: string | null;
  /** Agent 状态（active / sleeping / …）；null = 没实例化 */
  state: string | null;
  /** 这一行说的就是你自己 */
  isYou: boolean;
}

export interface DynamicRepoFact {
  name: string;
  path: string;
  exists: boolean;
}

export interface DynamicSpaceFact {
  id: string;
  title: string;
  kind: string;
  status: string;
}

export interface DynamicTaskFact {
  id: string;
  title: string;
  status: string;
}

export interface DynamicContext {
  /** 你是谁（平台侧的身份，不是模板里的人格） */
  self: { name: string; role: string; cwd: string };
  team: {
    name: string;
    title: string;
    /** 模板成员名单 + 各自实例化状态 */
    members: readonly DynamicTeamMemberFact[];
    repos: readonly DynamicRepoFact[];
  } | null;
  /** 你所在的协作空间（= 你能跟谁说话的判据，24 号票） */
  spaces: readonly DynamicSpaceFact[];
  /** 你名下还没收尾的任务 */
  openTasks: readonly DynamicTaskFact[];
  /**
   * 收集这些事实时平台自己遇到的问题（团队资产读不进来、列表被截断…）。
   *
   * 必须让 Agent 看见，不能只写日志：一个"团队块凭空消失"的提示词会让它以为
   * 自己是独立 Worker，然后开始自己找活干。宁可告诉它"这一段我没查到"。
   */
  notes: readonly string[];
}

const memberLine = (member: DynamicTeamMemberFact): string => {
  const who =
    member.agentName === null
      ? '尚未实例化（需要它时请派单方/Manager 起它）'
      : `Agent「${member.agentName}」，状态 ${member.state ?? '未知'}`;
  return (
    `- **${member.name}**（${member.role}/${member.vendor}）${member.isYou ? ' ← **就是你**' : ''}：${who}` +
    (member.description === null ? '' : `\n  职责：${member.description}`)
  );
};

/**
 * 渲染动态层。没有任何事实可说时返回 null（调用方据此不注入这一层）。
 */
export function renderDynamicLayer(context: DynamicContext): string | null {
  const blocks: string[] = [];

  if (context.team !== null) {
    const team = context.team;
    blocks.push(
      [
        `## 你所在的团队：${team.title}（\`${team.name}\`）`,
        '',
        '成员名单（来自团队模板 `team.yaml`，人可随时手改，下次拉起你时你会看到新的名单）：',
        '',
        ...team.members.map(memberLine),
        '',
        '**这份名单不代表可达性**：能不能给某个人发消息，唯一判据是你们是否共处同一个' +
          '未冻结的协作空间（见下面的「你所在的频道」）。名单上有、频道里没有的人，' +
          '要经派单方转达或请人把你们拉进同一个空间。',
      ].join('\n'),
    );

    if (team.repos.length > 0) {
      blocks.push(
        [
          '## 团队管辖的仓库',
          '',
          ...team.repos.map(
            (repo) =>
              `- **${repo.name}**：\`${repo.path}\`${repo.exists ? '' : '　⚠ 这个路径此刻不存在'}`,
          ),
          '',
          '这是团队的仓库注册表（`repos.yaml`）。**它不等于你现在有权写这些目录**——' +
            '你的可写范围由拉起你时放行的目录决定，编码任务的落地目录由派单消息给出。',
        ].join('\n'),
      );
    }
  }

  if (context.spaces.length > 0) {
    blocks.push(
      [
        '## 你所在的频道（协作空间）',
        '',
        ...context.spaces.map(
          (space) =>
            `- ${space.title}（\`${space.id}\`，${space.kind}${space.status === 'active' ? '' : `，**${space.status}**`}）`,
        ),
        '',
        '共处同一个未冻结空间的人，你可以直接 `send_message` 给他；冻结的空间历史可读、不再投递。',
      ].join('\n'),
    );
  }

  if (context.openTasks.length > 0) {
    blocks.push(
      [
        '## 你名下还没收尾的任务',
        '',
        ...context.openTasks.map((task) => `- \`${task.id}\`　[${task.status}]　${task.title}`),
        '',
        '用 `get_task` 拿它的需求与目录；这一段只是让你在被唤醒时立刻知道手上有什么活。',
      ].join('\n'),
    );
  }

  if (context.notes.length > 0) {
    blocks.push(
      [
        '## 平台在准备这一段时遇到的问题',
        '',
        ...context.notes.map((note) => `- ⚠ ${note}`),
        '',
        '也就是说上面某些信息可能不全。**别据此推断"我没有团队"或"我没有活"**，' +
          '需要确认时用工具查或直接问派单方。',
      ].join('\n'),
    );
  }

  if (blocks.length === 0) return null;

  return [
    '# 你当前的处境（由平台在拉起你时注入，每次都会刷新）',
    '',
    `你在平台上的名字是 **${context.self.name}**，角色 ${context.self.role}，工作目录 \`${context.self.cwd}\`。`,
    '',
    ...blocks.flatMap((block) => [block, '']),
    '以上是**当下的事实快照**，不是历史。与你会话历史里的旧信息冲突时，以这里为准。',
    '',
  ].join('\n');
}
