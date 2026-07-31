import type { Command } from 'commander';
import { CoagentError, EXIT_OK } from '../shared/errors.js';
import { ID_PREFIX, parseTargetRef } from '../shared/ids.js';
import { printResult, runCommand, type OutputOptions } from './output.js';
import { addScriptOptions, resolveAutoStart, scriptOptions } from './options.js';
import {
  memberRefOf,
  renderSpaceDetail,
  renderSpaceTable,
  spaceStatusLabel,
  type SpaceDetailView,
  type SpaceView,
} from './space-render.js';
import type { ApiClient } from './api-client.js';
import type { DaemonState } from '../kernel/daemon-state.js';
import { resolveAgentRef } from './agent-commands.js';
import { formatMemberRef, parseMemberRef } from '../kernel/spaces/state-machine.js';
import { assertSpaceKindOption, assertSpaceStatusOption } from './option-values.js';

/**
 * `coagent space create|list|show|add|remove|freeze|unfreeze|reach`（24 号票）。
 *
 * 这是**人的编排面**：把不同 Agent 拉进来自己组一套团队，可跨项目、跨团队——
 * 这是项目初衷，不是应急入口（用户定案原文）。Agent 的编排面在 MCP 工具上
 * （create_space / add_space_member / …），两个入口写的是同一张权威成员表。
 *
 * 沿用 CLI 纪律：命令经 runCommand 包裹、输出走 output.ts、访问内核走 api-client，
 * **这里没有任何业务判断**——谁能改成员、边界在哪，全在内核的领域服务里。
 */

export interface SpaceCommandContext {
  connect: (
    out: OutputOptions,
    autoStart: boolean,
  ) => Promise<{ client: ApiClient; state: DaemonState }>;
}

interface SpaceListResponse {
  spaces: SpaceView[];
  count: number;
}

interface MemberChangeResponse {
  spaceId: string;
  member: string;
  added?: boolean;
  removed?: boolean;
  memberCount: number;
}

const encodeRef = (ref: string): string => encodeURIComponent(ref);

/**
 * 解析空间引用：`spc_…`、`space:<id>`，或它锚定的对象
 * （`conversation:cnv_…` / `task:tsk_…` / `project:prj_…`）。
 *
 * 与项目命令的 resolveProjectRef 同款纪律：**前缀写错必须报错**，
 * 静默透传会让人对着一个"找不到空间"的错误反复怀疑自己的 id。
 */
export function resolveSpaceRef(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.startsWith(`${ID_PREFIX.space}_`)) return trimmed;
  if (!trimmed.includes(':')) {
    throw new CoagentError(
      'invalid_request',
      `认不出空间引用 "${raw}"。可用形态：spc_…、space:spc_…、` +
        'conversation:cnv_…、task:tsk_…、project:prj_…。',
      { details: { ref: raw } },
    );
  }
  const target = parseTargetRef(trimmed);
  if (target.type === 'space') return target.id;
  if (target.type === 'conversation' || target.type === 'task' || target.type === 'project') {
    return trimmed; // subject 形态原样透传，消解在内核（SPEC §13：解析不放 CLI）
  }
  throw new CoagentError(
    'invalid_request',
    `${target.type} 类型的对象没有协作空间。空间锚定在会话、项目、任务上。`,
    { details: { ref: raw, type: target.type } },
  );
}

export function registerSpaceCommands(program: Command, ctx: SpaceCommandContext): void {
  const { connect } = ctx;

  const space = program
    .command('space')
    .description('协作空间：谁能看见谁、谁能跟谁通信（list / show / create / add / remove / freeze / unfreeze / reach）');

  // -------------------------------------------------------------------------
  // create
  // -------------------------------------------------------------------------

  addScriptOptions(space.command('create'))
    .description('组一套自己的 Agent 团队：建协作空间并把成员拉进来（可跨项目）')
    .argument('<名称>', '空间名字，一句话说清这拨人在一起干什么')
    .option(
      '--agent <Agent...>',
      '初始成员（id 或名称），可给多个；你自己（human）恒在里面',
    )
    .action(async (title: string, _options, command: Command) => {
      const out = scriptOptions(command);
      await runCommand(out, async () => {
        const agents: string[] = command.opts().agent ?? [];
        const members = agents.map((agent) => `agent:${resolveAgentRef(agent)}`);
        const { client } = await connect(out, resolveAutoStart(command));
        const detail = await client.post<SpaceDetailView & { conversation: { id: string } }>(
          '/api/spaces',
          {
            title,
            ...(members.length > 0 ? { members } : {}),
          },
        );
        printResult(
          detail,
          () =>
            `协作空间已建：${detail.space.title}（${detail.space.id}）\n` +
            `  成员 ${detail.memberCount} 位：${detail.members.map(memberRefOf).join('、')}\n\n` +
            '  空间里的成员现在可以互相发消息了。\n' +
            '  提醒：成员身份只给可见性与通信能力，派活仍然要派单。',
          out,
        );
        return EXIT_OK;
      });
    });

  // -------------------------------------------------------------------------
  // list / show
  // -------------------------------------------------------------------------

  addScriptOptions(space.command('list', { isDefault: true }))
    .description('列出协作空间')
    .option('--kind <类型>', '按类型过滤：conversation / project / task_thread')
    .option('--status <状态>', '按状态过滤：active / frozen')
    .option('--member <成员>', '只列这个成员所在的空间，如 agent:<id 或名称>')
    .action(async (_options, command: Command) => {
      const out = scriptOptions(command);
      await runCommand(out, async () => {
        const opts = command.opts();
        const kind = assertSpaceKindOption(opts.kind);
        const status = assertSpaceStatusOption(opts.status);
        const member =
          opts.member === undefined
            ? undefined
            : formatMemberRef(parseMemberRef(String(opts.member)));
        const { client } = await connect(out, resolveAutoStart(command));
        const params = new URLSearchParams();
        if (kind !== undefined) params.set('kind', kind);
        if (status !== undefined) params.set('status', status);
        if (member !== undefined) params.set('member', member);
        const query = params.toString();
        const body = await client.get<SpaceListResponse>(`/api/spaces${query ? `?${query}` : ''}`);
        printResult(body, () => renderSpaceTable(body.spaces), out);
        return EXIT_OK;
      });
    });

  addScriptOptions(space.command('show'))
    .description('查看空间详情：成员、来源、每个成员是谁加进来的')
    .argument('<空间>', '空间 id，也接受 conversation:<…> / task:<…> / project:<…>')
    .option('--limit <条数>', '最多显示多少个成员', '200')
    .action(async (ref: string, _options, command: Command) => {
      const out = scriptOptions(command);
      await runCommand(out, async () => {
        const limit = Number(command.opts().limit);
        if (!Number.isInteger(limit) || limit < 1) {
          throw new CoagentError(
            'invalid_request',
            `--limit 必须是正整数，实得 "${command.opts().limit}"`,
          );
        }
        const spaceRef = resolveSpaceRef(ref);
        const { client } = await connect(out, resolveAutoStart(command));
        const detail = await client.get<SpaceDetailView>(
          `/api/spaces/${encodeRef(spaceRef)}?memberLimit=${limit}`,
        );
        printResult(detail, () => renderSpaceDetail(detail), out);
        return EXIT_OK;
      });
    });

  // -------------------------------------------------------------------------
  // add / remove
  // -------------------------------------------------------------------------

  addScriptOptions(space.command('add'))
    .description('把成员拉进空间（人无边界：可跨项目、跨团队拉任何 Agent）')
    .argument('<空间>', '空间 id，也接受 conversation:<…> / project:<…>')
    .argument('<成员>', '成员引用：agent:<id 或名称>、team:<团队名>（整个团队一起拉进来）、human')
    .option('--note <说明>', '为什么拉它进来，会进事件流')
    .action(async (ref: string, member: string, _options, command: Command) => {
      const out = scriptOptions(command);
      await runCommand(out, async () => {
        const spaceRef = resolveSpaceRef(ref);
        const memberRef = formatMemberRef(parseMemberRef(member));
        const { client } = await connect(out, resolveAutoStart(command));
        const result = await client.post<MemberChangeResponse>(
          `/api/spaces/${encodeRef(spaceRef)}/members`,
          {
            member: memberRef,
            ...(command.opts().note ? { note: String(command.opts().note) } : {}),
          },
        );
        printResult(
          result,
          () =>
            result.added === true
              ? `已把 ${result.member} 加进空间 ${result.spaceId}，现在共 ${result.memberCount} 位成员。`
              : `${result.member} 本来就在空间 ${result.spaceId} 里，没有改变什么。`,
          out,
        );
        return EXIT_OK;
      });
    });

  addScriptOptions(space.command('remove'))
    .description('把成员移出空间：它此后收不到这个空间的消息，历史保留')
    .argument('<空间>', '空间 id，也接受 conversation:<…> / project:<…>')
    .argument('<成员>', '成员引用：agent:<id 或名称>、team:<团队名>、human')
    .option('--note <说明>', '为什么移除，会进事件流')
    .action(async (ref: string, member: string, _options, command: Command) => {
      const out = scriptOptions(command);
      await runCommand(out, async () => {
        const spaceRef = resolveSpaceRef(ref);
        const memberRef = formatMemberRef(parseMemberRef(member));
        const { client } = await connect(out, resolveAutoStart(command));
        const result = await client.request<MemberChangeResponse>(
          'DELETE',
          `/api/spaces/${encodeRef(spaceRef)}/members/${encodeRef(memberRef)}`,
          command.opts().note ? { note: String(command.opts().note) } : {},
        );
        printResult(
          result,
          () =>
            result.removed === true
              ? `已把 ${result.member} 移出空间 ${result.spaceId}，现在共 ${result.memberCount} 位成员。`
              : `${result.member} 本来就不在空间 ${result.spaceId} 里，没有改变什么。`,
          out,
        );
        return EXIT_OK;
      });
    });

  // -------------------------------------------------------------------------
  // freeze / unfreeze
  // -------------------------------------------------------------------------

  for (const [verb, endpoint, describe] of [
    [
      'freeze',
      'freeze',
      (s: SpaceView) =>
        `空间「${s.title}」已冻结（${s.id} → ${spaceStatusLabel(s.status)}）。\n` +
        '  冻结后不再投递，历史可读；解冻：coagent space unfreeze ' + s.id,
    ],
    [
      'unfreeze',
      'unfreeze',
      (s: SpaceView) => `空间「${s.title}」已解冻（${s.id} → ${spaceStatusLabel(s.status)}），恢复投递。`,
    ],
  ] as const) {
    addScriptOptions(space.command(verb))
      .description(
        verb === 'freeze'
          ? '冻结会话空间（任务线程与项目空间跟着任务/项目走，不能手工冻）'
          : '解冻会话空间',
      )
      .argument('<空间>', '空间 id，也接受 conversation:<…>')
      .option('--note <说明>', '说明，会进事件流')
      .action(async (ref: string, _options, command: Command) => {
        const out = scriptOptions(command);
        await runCommand(out, async () => {
          const spaceRef = resolveSpaceRef(ref);
          const { client } = await connect(out, resolveAutoStart(command));
          const updated = await client.post<SpaceView>(
            `/api/spaces/${encodeRef(spaceRef)}/${endpoint}`,
            command.opts().note ? { note: String(command.opts().note) } : {},
          );
          printResult(updated, () => describe(updated), out);
          return EXIT_OK;
        });
      });
  }

  // -------------------------------------------------------------------------
  // reach：可达性排查
  // -------------------------------------------------------------------------

  addScriptOptions(space.command('reach'))
    .description('查两个成员能不能互相发消息（共处同一个未冻结的空间才行）')
    .argument('<发件方>', '如 agent:<id 或名称>，或 human')
    .argument('<收件方>', '同上')
    .action(async (from: string, to: string, _options, command: Command) => {
      const out = scriptOptions(command);
      await runCommand(out, async () => {
        const fromRef = formatMemberRef(parseMemberRef(from));
        const toRef = formatMemberRef(parseMemberRef(to));
        const { client } = await connect(out, resolveAutoStart(command));
        const result = await client.get<
          | { reachable: true; via: SpaceView & { title: string }; alsoIn: SpaceView[] }
          | { reachable: false; reason: string; message: string }
        >(
          `/api/spaces/reachability?from=${encodeRef(fromRef)}&to=${encodeRef(toRef)}`,
        );
        printResult(
          result,
          () =>
            result.reachable
              ? `可达：经由空间「${result.via.title}」（${result.via.id}）。` +
                (result.alsoIn.length > 0
                  ? `\n  另外还共处：${result.alsoIn.map((s) => `${s.title}（${s.id}）`).join('、')}`
                  : '')
              : `不可达（${result.reason}）：\n  ${result.message}`,
          out,
        );
        return EXIT_OK;
      });
    });
}
