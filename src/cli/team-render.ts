import { formatFields, type Field } from './format.js';

/**
 * 团队资产的人类可读渲染（05 号票）。
 *
 * 与 space-render.ts / project-render.ts 同款纪律：**这里没有任何业务判断**。
 * 但有一条本票特有的表达义务——每一处输出都要让人知道"**去改哪个文件**"。
 * 团队是文件资产，CLI 只是它的一个视图；一个不告诉人文件在哪的视图会诱导人
 * 去找"设置界面"，而那个界面不存在也不该存在。
 */

export interface TeamMemberView {
  name: string;
  role: string;
  vendor: string;
  model: string | null;
  promptFile: string;
  promptChars: number;
  identityPrompt?: string;
  description: string | null;
  mcpServers: Array<{ name: string; type: string; url: string }>;
  instances: Array<{ id: string; name: string; state: string; vendor: string; role: string }>;
}

export interface TeamRepoView {
  name: string;
  path: string;
  description: string | null;
  exists: boolean;
}

export interface TeamView {
  name: string;
  title: string;
  description: string | null;
  dir: string;
  files: { teamYaml: string; reposYaml: string | null; promptsDir: string };
  members: TeamMemberView[];
  memberCount: number;
  repos: TeamRepoView[];
  unmatchedInstances: Array<{ id: string; name: string; state: string; vendor: string; role: string }>;
}

export interface BrokenTeamView {
  name: string;
  dir: string;
  code: string;
  message: string;
}

export interface TeamListView {
  teams: TeamView[];
  broken: BrokenTeamView[];
  count: number;
}

const ROLE_LABEL: Record<string, string> = { leader: 'Leader', worker: 'Worker' };
const STATE_LABEL: Record<string, string> = {
  active: '在跑',
  sleeping: '休眠',
  disabled: '已停用',
  error: '异常',
};

export const teamRoleLabel = (role: string): string => ROLE_LABEL[role] ?? role;
export const agentStateLabel = (state: string): string => STATE_LABEL[state] ?? state;

const instanceText = (member: TeamMemberView): string => {
  if (member.instances.length === 0) return '未实例化';
  return member.instances
    .map((instance) => `${instance.name}（${agentStateLabel(instance.state)}）`)
    .join('、');
};

/**
 * 读不进来的团队。**永远排在最前面**：一个团队目录写坏了，人多半正想用它，
 * 而"list 里没有它"会让人以为自己没建成。
 */
function renderBroken(broken: BrokenTeamView[]): string[] {
  if (broken.length === 0) return [];
  return [
    `⚠ 有 ${broken.length} 个团队目录读不进来（它们此刻不能用）：`,
    '',
    ...broken.flatMap((team) => [`  ${team.name}　（${team.dir}）`, `    ${team.message}`, '']),
  ];
}

export function renderTeamTable(view: TeamListView): string {
  const head = renderBroken(view.broken);
  if (view.teams.length === 0) {
    return [
      ...head,
      '当前没有可用的团队。',
      '  建一个：coagent team create <名字> --member dev --member review',
      '  团队就是 ~/.coagenthub/teams/<名字>/ 这个目录：team.yaml（成员名单）+ prompts/（身份提示词）+ repos.yaml（管辖仓库）。',
      '  它可以 git 管理、可以拷到别的机器上直接用。',
    ].join('\n');
  }
  const lines = view.teams.map((team) => {
    const members = team.members
      .map((member) => `${member.name}[${teamRoleLabel(member.role)}/${member.vendor}]`)
      .join('　');
    const live = team.members.reduce((sum, member) => sum + member.instances.length, 0);
    return (
      `${team.name}　${team.title}\n` +
      `    成员 ${team.memberCount} 位：${members}\n` +
      `    已实例化 ${live + team.unmatchedInstances.length} 个 Agent　目录 ${team.dir}`
    );
  });
  return [...head, `共 ${view.teams.length} 个团队：`, '', ...lines].join('\n');
}

export function renderTeamDetail(team: TeamView): string {
  const fields: Field[] = [
    ['团队', `${team.title}（${team.name}）`],
    ['目录', team.dir],
    ['成员名单', team.files.teamYaml],
    ['身份提示词', team.files.promptsDir],
    ['仓库注册表', team.files.reposYaml ?? '（无 repos.yaml：不管辖任何仓库）'],
  ];

  const memberLines = team.members.flatMap((member) => [
    `  ${member.name}　${teamRoleLabel(member.role)} / ${member.vendor}` +
      `${member.model ? ` / 模型 ${member.model}` : ''}`,
    `      ${member.description ?? '（team.yaml 里没写这个成员干什么）'}`,
    `      身份提示词 ${member.promptFile}（${member.promptChars} 字）`,
    ...(member.mcpServers.length > 0
      ? [`      额外 MCP 工具：${member.mcpServers.map((s) => `${s.name} → ${s.url}`).join('、')}`]
      : []),
    `      实例：${instanceText(member)}`,
  ]);

  const repoLines =
    team.repos.length === 0
      ? ['  （无）']
      : team.repos.map(
          (repo) =>
            `  ${repo.name}　${repo.path}${repo.exists ? '' : '　⚠ 这个路径此刻不存在'}` +
            (repo.description ? `\n      ${repo.description}` : ''),
        );

  return [
    formatFields(fields),
    ...(team.description ? ['', team.description.trimEnd()] : []),
    '',
    '成员：',
    ...memberLines,
    ...(team.unmatchedInstances.length > 0
      ? [
          '',
          // 藏起来的症状是"团队里明明有三个 Agent 在烧额度，show 只看到两个"
          `另有 ${team.unmatchedInstances.length} 个 Agent 属于这个团队、但对不上任何模板成员位：`,
          ...team.unmatchedInstances.map(
            (agent) => `  ${agent.name}（${agent.id}，${agentStateLabel(agent.state)}）`,
          ),
        ]
      : []),
    '',
    '管辖仓库：',
    ...repoLines,
    '',
    teamNextStep(team),
  ].join('\n');
}

/** 下一步该干什么。团队的意义就是"文件是真相"，所以这里直说去改哪个文件。 */
export function teamNextStep(team: TeamView): string {
  return [
    '这些都是你的文件，直接改即可，改完下一次拉起 Agent 就生效：',
    `  换厂商 / 换模型 / 改成员职责　→ 编辑 ${team.files.teamYaml}`,
    `  改某个成员是谁、擅长什么　　→ 编辑 ${team.files.promptsDir} 下对应的 .md`,
    `  管辖哪些仓库　　　　　　　　→ 编辑 ${team.files.reposYaml ?? `${team.dir} 下新建 repos.yaml`}`,
    '',
    `增删成员（会留审计事件）：coagent team add ${team.name} <成员名>　/　coagent team remove ${team.name} <成员名>`,
    `按模板起一个 Agent：coagent team spawn ${team.name} <成员名> --cwd <工作目录>`,
  ].join('\n');
}
