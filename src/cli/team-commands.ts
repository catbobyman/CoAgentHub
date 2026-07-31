import path from 'node:path';
import type { Command } from 'commander';
import { CoagentError, EXIT_OK } from '../shared/errors.js';
import { parseTargetRef } from '../shared/ids.js';
import { printResult, runCommand, type OutputOptions } from './output.js';
import { addScriptOptions, resolveAutoStart, scriptOptions } from './options.js';
import {
  agentStateLabel,
  renderTeamDetail,
  renderTeamTable,
  type TeamListView,
  type TeamMemberView,
  type TeamView,
} from './team-render.js';
import type { ApiClient } from './api-client.js';
import type { DaemonState } from '../kernel/daemon-state.js';
import { resolveProjectId, resolveProjectRef } from './project-commands.js';
import { assertTeamMemberRoleOption, assertVendorOption } from './option-values.js';

/**
 * `coagent team list|show|create|add|remove|spawn`（05 号票；SPEC §9、§13）。
 *
 * 沿用 CLI 纪律：命令经 runCommand 包裹、输出走 output.ts、访问内核走 api-client，
 * **这里没有任何业务判断**——团队目录长什么样、成员名单合不合法，全在内核的
 * 领域服务里（`kernel/teams/`）。
 *
 * ## 这里没有 `team edit`，也不会有
 *
 * 团队是**文件资产**（SPEC §9.1），文件是真相。改标题、换厂商、改身份提示词的
 * 正确动作是打开那个文件改——所以每条命令的输出都会告诉人**文件在哪**。
 * 给一个 `team edit` 只会造出第二个权威，并把用户手写的注释与排版抹平。
 *
 * `add` / `remove` 是例外，因为它们改的是"有哪些成员"这份内核也要读的名单，
 * 而且要留审计事件（谁加的、什么时候）。它们**不保留 team.yaml 里的注释**，
 * 这是已知代价，命令输出会说明。
 */

export interface TeamCommandContext {
  connect: (
    out: OutputOptions,
    autoStart: boolean,
  ) => Promise<{ client: ApiClient; state: DaemonState }>;
}

const encode = (value: string): string => encodeURIComponent(value);

/** 团队命令接受裸名称便利写法；显式前缀一旦给出就必须是 team。 */
export function resolveTeamRef(raw: string): string {
  if (!raw.includes(':')) return raw;
  const target = parseTargetRef(raw);
  if (target.type !== 'team') {
    throw new CoagentError('invalid_request', `这里只接受 team 目标，实得 "${raw}"。`, {
      details: { ref: raw, type: target.type },
    });
  }
  return target.id;
}

export function registerTeamCommands(program: Command, ctx: TeamCommandContext): void {
  const { connect } = ctx;

  const team = program
    .command('team')
    .description(
      '团队模板：可携带的文件资产（list / show / create / add / remove / spawn）—— ' +
        '就是 ~/.coagenthub/teams/<名字>/ 这个目录，可 git 管理、可手改、可分享',
    );

  // -------------------------------------------------------------------------
  // list / show
  // -------------------------------------------------------------------------

  addScriptOptions(team.command('list', { isDefault: true }))
    .description('列出团队；读不进来的目录会被单独报出来，不会静默跳过')
    .action(async (_options, command: Command) => {
      const out = scriptOptions(command);
      await runCommand(out, async () => {
        const { client } = await connect(out, resolveAutoStart(command));
        const body = await client.get<TeamListView>('/api/teams');
        printResult(body, () => renderTeamTable(body), out);
        return EXIT_OK;
      });
    });

  addScriptOptions(team.command('show'))
    .description('查看团队详情：成员名单、身份提示词在哪、管辖仓库、已实例化的 Agent')
    .argument('<团队>', '团队名（= ~/.coagenthub/teams/ 下的目录名）')
    .action(async (name: string, _options, command: Command) => {
      const out = scriptOptions(command);
      await runCommand(out, async () => {
        const teamRef = resolveTeamRef(name);
        const { client } = await connect(out, resolveAutoStart(command));
        const view = await client.get<TeamView>(`/api/teams/${encode(teamRef)}`);
        printResult(view, () => renderTeamDetail(view), out);
        return EXIT_OK;
      });
    });

  // -------------------------------------------------------------------------
  // create
  // -------------------------------------------------------------------------

  addScriptOptions(team.command('create'))
    .description('建一个团队目录骨架：team.yaml + prompts/ 身份提示词骨架')
    .argument('<名字>', '团队名，同时是目录名（字母数字下划线连字符与点）')
    .option('--title <标题>', '给人看的名字，默认与团队名相同')
    .option('--desc <说明>', '这支队伍是干什么的')
    // **不要写成 `<成员...>`**：commander 判定变长参数用的是 /\w\.\.\.[>\]]$/，
    // 而 `\w` 只认 ASCII——中文占位符后面跟 `...` 会**静默地**退化成单值选项，
    // `--member a --member b` 只留下 b，且不报任何错。本仓库的占位符全是中文，
    // 所以这里一律用显式收集器，而不是依赖那条正则。
    // （test/unit/cli-variadic-options.test.ts 把这条陷阱钉死在整棵命令树上。）
    .option(
      '--member <成员>',
      '成员名，可重复给多个（--member dev --member review）；默认角色 worker',
      (value: string, previous: string[] = []) => [...previous, value],
      [] as string[],
    )
    .option('--leader <成员>', 'Leader 成员名（一个团队最多一个）')
    .option('--vendor <厂商>', '这些成员默认用哪家 CLI：claude-code / codex / kimi')
    .action(async (name: string, _options, command: Command) => {
      const out = scriptOptions(command);
      await runCommand(out, async () => {
        const opts = command.optsWithGlobals();
        const vendor = assertVendorOption(opts.vendor);
        const workers: string[] = opts.member ?? [];
        const members = [
          ...(opts.leader ? [{ name: String(opts.leader), role: 'leader' as const }] : []),
          ...workers.map((member) => ({ name: member, role: 'worker' as const })),
        ].map((member) => ({ ...member, ...(vendor !== undefined ? { vendor } : {}) }));

        const { client } = await connect(out, resolveAutoStart(command));
        const view = await client.post<TeamView>('/api/teams', {
          name,
          ...(opts.title ? { title: String(opts.title) } : {}),
          ...(opts.desc ? { description: String(opts.desc) } : {}),
          ...(members.length > 0 ? { members } : {}),
        });
        printResult(
          view,
          () =>
            [
              `团队「${view.title}」已建：${view.dir}`,
              '',
              `  成员名单　　${view.files.teamYaml}`,
              `  身份提示词　${view.files.promptsDir}（每个成员一份骨架，**请把它们改成真正的身份**）`,
              '',
              '  身份提示词现在还是空壳。三层提示词里，平台协议层（任务纪律、验收流、',
              '  工具边界）由内核出厂注入、动态层（团队拓扑、频道、手上的活）由内核在',
              '  拉起 Agent 时注入——你只需要写第二层：**它是谁、擅长什么、什么风格**。',
              '',
              `  改完就能起人：coagent team spawn ${view.name} ${view.members[0]?.name ?? '<成员名>'} --cwd <工作目录>`,
            ].join('\n'),
          out,
        );
        return EXIT_OK;
      });
    });

  // -------------------------------------------------------------------------
  // add / remove
  // -------------------------------------------------------------------------

  addScriptOptions(team.command('add'))
    .description('往团队里加一个成员（改 team.yaml 并写一份身份提示词骨架）')
    .argument('<团队>', '团队名')
    .argument('<成员>', '成员名，同时是身份提示词的文件名')
    .option('--role <角色>', 'leader / worker，默认 worker')
    .option('--vendor <厂商>', '用哪家 CLI：claude-code / codex / kimi，默认 claude-code')
    .option('--model <模型>', '指定模型，默认用该 CLI 自己的默认')
    .option('--desc <职责>', '一句话说清这个成员干什么（会进队友看到的成员名单）')
    .action(async (teamName: string, member: string, _options, command: Command) => {
      const out = scriptOptions(command);
      await runCommand(out, async () => {
        const opts = command.optsWithGlobals();
        const teamRef = resolveTeamRef(teamName);
        const role = assertTeamMemberRoleOption(opts.role);
        const vendor = assertVendorOption(opts.vendor);
        const { client } = await connect(out, resolveAutoStart(command));
        const result = await client.post<{
          team: TeamView;
          member: TeamMemberView;
          promptCreated: boolean;
        }>(`/api/teams/${encode(teamRef)}/members`, {
          name: member,
          ...(role !== undefined ? { role } : {}),
          ...(vendor !== undefined ? { vendor } : {}),
          ...(opts.model ? { model: String(opts.model) } : {}),
          ...(opts.desc ? { description: String(opts.desc) } : {}),
        });
        printResult(
          result,
          () =>
            [
              `已把成员「${result.member.name}」加进团队 ${result.team.name}` +
                `（${result.member.role} / ${result.member.vendor}）。`,
              result.promptCreated
                ? `  身份提示词骨架已写好：${path.join(result.team.dir, result.member.promptFile)}` +
                  '\n  **请把它改成真正的身份**——空壳身份等于没有身份层。'
                : `  身份提示词文件本来就有，一个字都没动：${path.join(result.team.dir, result.member.promptFile)}`,
              '',
              `  提醒：改成员名单会重写 ${result.team.files.teamYaml}，你写在里面的**注释不会保留**。`,
              '  只想改厂商/模型的话直接编辑那个文件更好。',
            ].join('\n'),
          out,
        );
        return EXIT_OK;
      });
    });

  addScriptOptions(team.command('remove'))
    .description('把一个成员移出团队名单（身份提示词文件保留，已起出来的 Agent 不动）')
    .argument('<团队>', '团队名')
    .argument('<成员>', '成员名')
    .action(async (teamName: string, member: string, _options, command: Command) => {
      const out = scriptOptions(command);
      await runCommand(out, async () => {
        const teamRef = resolveTeamRef(teamName);
        const { client } = await connect(out, resolveAutoStart(command));
        const result = await client.request<{
          team: TeamView;
          removed: string;
          promptFileKept: string;
          liveInstances: Array<{ id: string; name: string; state: string }>;
        }>(
          'DELETE',
          `/api/teams/${encode(teamRef)}/members/${encode(member)}`,
          {},
        );
        printResult(
          result,
          () =>
            [
              `已把成员「${result.removed}」移出团队 ${result.team.name} 的名单。`,
              `  身份提示词文件保留着：${path.join(result.team.dir, result.promptFileKept)}（那是你写的内容，平台不删）`,
              ...(result.liveInstances.length > 0
                ? [
                    '',
                    // 不说的话人会以为移除成员顺带把 Agent 也收了
                    `  ⚠ 按这个成员起出来的 Agent **仍在**（${result.liveInstances
                      .map((agent) => `${agent.name}／${agentStateLabel(agent.state)}`)
                      .join('、')}）。`,
                    '  从名单里去掉一个模板成员，与停掉一个正在干活的进程是两件事。',
                    `  真要收掉它：coagent agent disable <名称>`,
                  ]
                : []),
            ].join('\n'),
          out,
        );
        return EXIT_OK;
      });
    });

  // -------------------------------------------------------------------------
  // spawn：人这一侧的"按模板实例化"
  // -------------------------------------------------------------------------

  addScriptOptions(team.command('spawn'))
    .description('按模板起一个 Agent（Manager 那一侧的同款动作，同一个领域方法）')
    .argument('<团队>', '团队名')
    .argument('<成员>', '模板里的成员名')
    .option('--name <名称>', 'Agent 名，默认 <团队>-<成员>')
    .option('--cwd <目录>', '工作目录（绝对路径），默认当前目录')
    .option('--project <项目>', '归属项目（prj_…）')
    .option('--no-start', '只登记不拉起进程（不烧额度），等消息唤醒')
    .action(async (teamName: string, member: string, _options, command: Command) => {
      const out = scriptOptions(command);
      await runCommand(out, async () => {
        const opts = command.optsWithGlobals();
        // cwd 在 CLI 侧就地 resolve：把相对路径原样发给内核的话，它会按守护进程
        // 的当前目录解析，而那与你敲命令的地方毫无关系（同 agent create 的纪律）。
        const cwd = path.resolve(opts.cwd ? String(opts.cwd) : process.cwd());
        const teamRef = resolveTeamRef(teamName);
        const projectRef =
          opts.project === undefined ? undefined : resolveProjectRef(String(opts.project));
        const { client } = await connect(out, resolveAutoStart(command));
        const projectId =
          projectRef === undefined
            ? undefined
            : await resolveProjectId(client, projectRef);
        const result = await client.post<{
          agent: { id: string; name: string; vendor: string; role: string; state: string; cwd: string };
          team: string;
          member: string;
          promptFile: string;
        }>(`/api/teams/${encode(teamRef)}/instantiate`, {
          member,
          cwd,
          ...(opts.name ? { name: String(opts.name) } : {}),
          ...(projectId === undefined ? {} : { projectId }),
          ...(opts.start === false ? { autoStart: false } : {}),
        });
        printResult(
          result,
          () =>
            [
              `已按模板实例化：团队 ${result.team} 的成员 ${result.member}`,
              `  → Agent ${result.agent.name}（${result.agent.id}），${result.agent.vendor} / ${result.agent.role} / ${agentStateLabel(result.agent.state)}`,
              `  工作目录：${result.agent.cwd}`,
              `  身份提示词取自 ${result.promptFile}——改那个文件，下次拉起它就生效。`,
              '',
              `  派活：coagent do "…" --direct --agent ${result.agent.name}`,
            ].join('\n'),
          out,
        );
        return EXIT_OK;
      });
    });
}
