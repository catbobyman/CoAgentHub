import type { Command } from 'commander';
import { CoagentError, EXIT_OK } from '../shared/errors.js';
import { parseTargetRef } from '../shared/ids.js';
import { printProgress, printResult, runCommand, type OutputOptions } from './output.js';
import { addScriptOptions, resolveAutoStart, scriptOptions } from './options.js';
import {
  projectNextStep,
  projectStatusLabel,
  renderProjectDetail,
  renderProjectTable,
  type ProjectDetailView,
  type ProjectView,
} from './project-render.js';
import { renderEventLine } from './agent-render.js';
import type { ApiClient } from './api-client.js';
import type { DaemonState } from '../kernel/daemon-state.js';
import { resolveAgentId, resolveAgentRef } from './agent-commands.js';
import { assertProjectStatusOption } from './option-values.js';

/**
 * `coagent project list|show|create|pause|resume|archive`（SPEC §13）。
 *
 * 沿用 01–04 号票的 CLI 纪律：命令经 runCommand 包裹、输出走 output.ts、
 * 访问内核走 api-client。**这里没有任何业务判断**——项目状态怎么迁移、
 * 能不能收工、升格该挂哪些会话，全在内核的领域服务里；CLI 只解析参数与渲染。
 * 这正是 SPEC §4 那句"GUI / CLI / MCP 三面不得各自维护创建逻辑"在 CLI 这一侧的落地。
 */

export interface ProjectCommandContext {
  connect: (
    out: OutputOptions,
    autoStart: boolean,
  ) => Promise<{ client: ApiClient; state: DaemonState }>;
}

interface ProjectListResponse {
  projects: ProjectView[];
  count: number;
}

const encodeRef = (ref: string): string => encodeURIComponent(ref);

/**
 * 解析 `project:<id 或名称>`，也接受不带前缀的裸引用。
 *
 * 与 02 号票的 `resolveAgentRef` 同款：裸名是便利写法，但**前缀写错了必须报错**
 * （如把 `task:tsk_1` 传到项目的位置），那是拼错而不是简写，
 * 静默当成项目名会让人对着一个"找不到项目"的错误反复怀疑自己的 id。
 */
export function resolveProjectRef(raw: string): string {
  if (!raw.includes(':')) return raw;
  const target = parseTargetRef(raw);
  if (target.type !== 'project') {
    throw new CoagentError(
      'invalid_request',
      `这里只接受 project 目标，实得 "${raw}"。`,
      { details: { ref: raw, type: target.type } },
    );
  }
  return target.id;
}

/** 经项目详情端点把 id/名称便利别名收敛成规范 id，供筛选与外键参数复用。 */
export async function resolveProjectId(client: ApiClient, raw: string): Promise<string> {
  const project = await client.get<{ id: string }>(
    `/api/projects/${encodeRef(resolveProjectRef(raw))}`,
  );
  return project.id;
}

/** 解析 `--from <conversation:cnv_… | task:tsk_…>`（SPEC §4 的两种升格来源）。 */
export function parsePromotionSource(raw: string): { type: 'conversation' | 'task'; id: string } {
  const target = parseTargetRef(raw);
  if (target.type !== 'conversation' && target.type !== 'task') {
    throw new CoagentError(
      'invalid_request',
      `--from 只能是 conversation:<会话 id> 或 task:<任务 id>，实得 "${raw}"。` +
        '（SPEC §4：Conversation 可独立、可物化为 Task、可升格为 Project。）',
      { details: { ref: raw, type: target.type } },
    );
  }
  return { type: target.type, id: target.id };
}

export function registerProjectCommands(program: Command, ctx: ProjectCommandContext): void {
  const { connect } = ctx;

  const project = program
    .command('project')
    .description('项目的确定性控制平面（list / show / create / pause / resume / complete / archive）');

  // -------------------------------------------------------------------------
  // create（直接创建与升格是同一条命令，对应同一个领域服务）
  // -------------------------------------------------------------------------

  addScriptOptions(project.command('create'))
    .description('新建项目；给了 --from 就是把会话/任务升格成项目')
    .argument('<名称>', '项目名，唯一；同时是 `project:<名称>` 的便利别名')
    .option('--goal <目标>', '目标与范围：做成什么样算完')
    .option('--from <来源>', '由 conversation:<会话 id> 或 task:<任务 id> 升格')
    .option('--leader <Agent>', 'Team Leader 的 id 或名称；可省——无 Leader 的项目合法')
    .option('--activate', '建完直接启动（默认落在 draft）')
    .option('--strict', '标记为 strict 项目（派单拦截由后续版本实现，当前只是标记）')
    .option('--plan <路径>', 'Leader 那份 plan.md 的路径；不给即"无 DAG"，合法')
    .action(async (name: string, _options, command: Command) => {
      const out = scriptOptions(command);
      await runCommand(out, async () => {
        const opts = command.opts();
        // 参数解析失败要在连内核之前发生：拼错 --from 不值得先把守护进程拉起来
        const from = opts.from === undefined ? undefined : parsePromotionSource(String(opts.from));
        const leaderRef =
          opts.leader === undefined ? undefined : resolveAgentRef(String(opts.leader));

        const { client } = await connect(out, resolveAutoStart(command));
        const leaderAgentId =
          leaderRef === undefined ? undefined : await resolveAgentId(client, leaderRef);
        const created = await client.post<ProjectView>('/api/projects', {
          name,
          ...(opts.goal ? { goal: String(opts.goal) } : {}),
          ...(leaderAgentId ? { leaderAgentId } : {}),
          ...(opts.strict ? { strict: true } : {}),
          ...(opts.plan ? { planPath: String(opts.plan) } : {}),
          ...(opts.activate ? { activate: true } : {}),
          ...(from ? { from } : {}),
        });

        printResult(
          created,
          () =>
            `${from ? '已升格为项目' : '项目已创建'}：${created.name}\n` +
            `  ${created.id} → ${projectStatusLabel(created.status)}\n\n` +
            projectNextStep(created),
          out,
        );
        return EXIT_OK;
      });
    });

  // -------------------------------------------------------------------------
  // list / show
  // -------------------------------------------------------------------------

  addScriptOptions(project.command('list', { isDefault: true }))
    .description('列出项目')
    .option('--status <状态>', '按状态过滤：draft / active / paused / completed / archived')
    .option('--leader <Agent>', '按 Leader 过滤')
    .action(async (_options, command: Command) => {
      const out = scriptOptions(command);
      await runCommand(out, async () => {
        const opts = command.opts();
        const status = assertProjectStatusOption(opts.status);
        const leaderRef =
          opts.leader === undefined ? undefined : resolveAgentRef(String(opts.leader));
        const { client } = await connect(out, resolveAutoStart(command));
        const params = new URLSearchParams();
        if (status !== undefined) params.set('status', status);
        if (leaderRef !== undefined) {
          params.set('leaderAgentId', await resolveAgentId(client, leaderRef));
        }
        const query = params.toString();
        const body = await client.get<ProjectListResponse>(
          `/api/projects${query ? `?${query}` : ''}`,
        );
        printResult(body, () => renderProjectTable(body.projects), out);
        return EXIT_OK;
      });
    });

  addScriptOptions(project.command('show'))
    .description('查看项目详情：状态、任务、关联会话与最近活动')
    .argument('<项目>', '项目 id 或名称，也接受 project:<…>')
    .option('-n, --activity <条数>', '最近活动显示多少条', '20')
    .action(async (ref: string, _options, command: Command) => {
      const out = scriptOptions(command);
      await runCommand(out, async () => {
        const activityLimit = Number(command.opts().activity);
        if (!Number.isInteger(activityLimit) || activityLimit < 1) {
          throw new CoagentError(
            'invalid_request',
            `--activity 必须是正整数，实得 "${command.opts().activity}"`,
          );
        }
        const projectRef = resolveProjectRef(ref);
        const { client } = await connect(out, resolveAutoStart(command));
        const detail = await client.get<ProjectDetailView>(
          `/api/projects/${encodeRef(projectRef)}?activityLimit=${activityLimit}`,
        );
        // 活动流里混着项目、任务、Agent 三个域的事件，交给总渲染器接力
        printResult(detail, () => renderProjectDetail(detail, renderEventLine), out);
        return EXIT_OK;
      });
    });

  // -------------------------------------------------------------------------
  // 状态迁移
  // -------------------------------------------------------------------------

  /** 三个迁移命令形状一样，只有动词与那句话不同。 */
  const transitionCommand = (
    verb: string,
    description: string,
    endpoint: string,
    describe: (project: ProjectView) => string,
  ): void => {
    addScriptOptions(project.command(verb))
      .description(description)
      .argument('<项目>', '项目 id 或名称，也接受 project:<…>')
      .option('--note <说明>', '说明，会记进项目活动流')
      .action(async (ref: string, _options, command: Command) => {
        const out = scriptOptions(command);
        await runCommand(out, async () => {
          const projectRef = resolveProjectRef(ref);
          const { client } = await connect(out, resolveAutoStart(command));
          const updated = await client.post<ProjectView>(
            `/api/projects/${encodeRef(projectRef)}/${endpoint}`,
            command.opts().note ? { note: String(command.opts().note) } : {},
          );
          printResult(updated, () => describe(updated), out);
          return EXIT_OK;
        });
      });
  };

  transitionCommand(
    'resume',
    '让项目跑起来：草稿启动，或把暂停的恢复',
    'resume',
    (p) => `项目「${p.name}」已在跑：${p.id} → ${projectStatusLabel(p.status)}\n\n${projectNextStep(p)}`,
  );

  transitionCommand(
    'pause',
    '暂停项目：暂停期间不再接新任务，已在跑的任务不受影响',
    'pause',
    (p) =>
      `项目「${p.name}」已暂停：${p.id} → ${projectStatusLabel(p.status)}\n` +
      `  暂停期间 \`coagent do --project ${p.id}\` 会被拒绝；已在跑的任务不受影响。\n\n` +
      projectNextStep(p),
  );

  transitionCommand(
    'archive',
    '归档项目（终态）：从活跃工作树里收走，内容与历史全部保留',
    'archive',
    (p) =>
      `项目「${p.name}」已归档：${p.id} → ${projectStatusLabel(p.status)}\n` +
      `  它的任务、事件与关联会话都还在，随时可查；归档是终态，不能再改回去。`,
  );

  // -------------------------------------------------------------------------
  // complete
  // -------------------------------------------------------------------------

  addScriptOptions(project.command('complete'))
    .description('项目收工：要求项目下的任务全部已验收或已撤单')
    .argument('<项目>', '项目 id 或名称，也接受 project:<…>')
    .option('--note <说明>', '收工说明，会记进项目活动流')
    .option('--force', '项目下还有没完的任务时仍然收工（默认拒绝）')
    .action(async (ref: string, _options, command: Command) => {
      const out = scriptOptions(command);
      await runCommand(out, async () => {
        const opts = command.opts();
        const projectRef = resolveProjectRef(ref);
        const { client } = await connect(out, resolveAutoStart(command));
        if (opts.force) printProgress('已指定 --force：将连着未完成的任务一起收工。', out);
        const updated = await client.post<ProjectView>(
          `/api/projects/${encodeRef(projectRef)}/complete`,
          {
            ...(opts.note ? { note: String(opts.note) } : {}),
            ...(opts.force ? { force: true } : {}),
          },
        );
        printResult(
          updated,
          () =>
            `项目「${updated.name}」已收工：${updated.id} → ${projectStatusLabel(updated.status)}\n\n` +
            projectNextStep(updated),
          out,
        );
        return EXIT_OK;
      });
    });
}
