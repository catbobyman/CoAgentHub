import { z } from 'zod';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { toCoagentError } from '../../shared/errors.js';
import type { KernelEvent } from '../events/types.js';
import { renderTaskBriefing } from '../prompts/dispatch.js';
import type { ProjectService } from '../projects/service.js';
import type { CollaborationSpaceService } from '../spaces/service.js';
import type { TaskService } from '../tasks/service.js';
import type { TeamAssetService } from '../teams/service.js';
import type { MessageDeliveryOutcome, TaskRecord } from '../tasks/types.js';
import type { AgentRecord } from '../agents/types.js';
import type { ApprovalPort } from '../approvals/service.js';
import type { AgentTurnCorrelation } from '../agents/supervisor.js';
// 只取类型，`import type` 在编译后被完全擦除，因此与 manager-tools 之间不构成运行时循环。
import type { AgentLifecyclePort } from './manager-tools.js';

/**
 * MCP 工具面的公共件（SPEC §10）。
 *
 * Worker 面与派单方面共用这些：返回形状、错误翻译、参数校验、任务/线程渲染。
 * 抄两份的话，"错误怎么回给模型"这类决定会在两处慢慢分叉，而分叉的症状是
 * 某一类 Agent 收到的错误信息突然变得没法自我修正。
 */

export interface ToolContext {
  /**
   * 调用方 Agent。带上 teamId / projectId 是因为审批桥要把请求事件挂上关联字段
   * （SPEC §7：消息只存一份，各视图按字段过滤投影）——不挂的话，一条审批请求
   * 在项目活动流与团队频道里都看不见。
   */
  agent: Pick<AgentRecord, 'id' | 'name' | 'role' | 'teamId' | 'projectId'>;
  /**
   * 触发本次 MCP 调用的 Agent 回合。一次 MCP HTTP 请求只承载一次工具调用，
   * 因而在注册本次 server 时快照即可；没有关联（测试、手工探测）时明确为 null。
   */
  turnCorrelation: AgentTurnCorrelation | null;
  taskService: TaskService;
  /**
   * 逐操作审批通道（15 号票；SPEC §2 约束 5）。
   *
   * **必填但可为 null**，两者都是刻意的：
   *   - 必填 → 忘了注入是一个编译错误，而不是"Worker 的危险操作从此无人把关"；
   *   - 可为 null → "这个 Agent 这次没有逐操作审批"是一个**合法且常见**的状态
   *     （策略关着、或这家 CLI 根本不支持）。本项目的第一原则是"能力必须可声明
   *     为没有，上层照它分支"，所以这里让"没有"能被写出来，而不是靠 undefined 蒙混。
   *
   * 判它是不是 null 的唯一权威是 approvals/gate.ts，别在工具里另写条件。
   */
  approvals: ApprovalPort | null;
  /**
   * Agent 生命周期的窄接口（10 号票的 Manager 专属组）。
   *
   * 与 projectService 同款理由做成**必填**：可选的话，忘了注入的后果是 Manager
   * 的工具列表悄悄少五个，而它只会表现为"不知道怎么起 Worker"，不报任何错。
   * 类型定义在 manager-tools.ts —— 它是这些工具的唯一使用者。
   */
  lifecycle: AgentLifecyclePort;
  /**
   * 协作空间领域服务（24 号票）。
   *
   * Worker 面用不到它（Worker 的工具面里没有任何编排工具，分权靠"没注册"），
   * 但它仍然是 ToolContext 的**必填字段**，理由同 projectService：做成可选的话，
   * 忘了注入的后果是派单方的工具列表悄悄少四个，而 Manager 只会表现为
   * "不知道怎么组队"，不报任何错。
   */
  spaceService: CollaborationSpaceService;
  /**
   * 项目领域服务（08 号票）。
   *
   * Worker 面用不到它（Worker 没有 create_project / close_project），但它仍然是
   * ToolContext 的**必填字段**：做成可选的话，忘了注入的后果是派单方的工具列表
   * 悄悄少两个工具，而 Manager 只会表现为"不知道该怎么建项目"，不报任何错。
   */
  projectService: ProjectService;
  /**
   * 团队资产领域服务（05 号票）。
   *
   * Manager 的 `spawn_worker` 靠它按模板实例化 Worker（SPEC §5：可从既有模板
   * 自主实例化）。与上面几个同款理由做成**必填**：可选的话，忘了注入的后果是
   * Manager 的 `spawn_worker` 悄悄退化成"只能手写提示词起一个通用 Worker"，
   * 而人以为它在按自己维护的模板起人。
   *
   * **注意这里只有读与实例化**：建团队、加成员不在任何 Agent 的工具面里——
   * SPEC §5 要求那条路必须经 `request_human`，分权靠"没注册"（见 tools.ts）。
   */
  teams: TeamAssetService;
}

export function ok(text: string): CallToolResult {
  return { content: [{ type: 'text', text }] };
}

/**
 * 失败结果。既给人话也给结构化错误——SPEC §10 要求结构化错误码，
 * 而工具的读者是语言模型，只给码它读不懂，只给话又没法程序化处理。
 */
export function fail(error: unknown): CallToolResult {
  const coagent = toCoagentError(error);
  const structured = {
    error: {
      code: coagent.code,
      message: coagent.message,
      ...(coagent.details !== undefined ? { details: coagent.details } : {}),
    },
  };
  return {
    isError: true,
    content: [
      {
        type: 'text',
        text: `【工具失败：${coagent.code}】${coagent.message}\n\n结构化错误：${JSON.stringify(structured)}`,
      },
    ],
  };
}

export async function guard(run: () => Promise<CallToolResult>): Promise<CallToolResult> {
  try {
    return await run();
  } catch (error) {
    return fail(error);
  }
}

export const taskIdArg = z
  .string()
  .min(1)
  .max(128)
  .optional()
  .describe('任务 id；省略时自动解析成你名下唯一那个未完成任务');

export const idempotencyArg = z
  .string()
  .min(1)
  .max(200)
  .optional()
  .describe('客户端幂等键：同键重复调用只生效一次，返回首次结果');

/**
 * 任务详情。现场描述复用派单消息那一份（{@link renderTaskBriefing}）——
 * 任务目录协议改动时只有一处要跟着改，Agent 从哪条路径拿到的都是同一份。
 */
export function describeTask(task: TaskRecord, spec: string | null): string {
  return [
    `状态：${task.status}`,
    `派单方：${task.delegatedBy}`,
    `执行者：${task.assigneeAgentId ?? '（无）'}`,
    // 归属项目要说出来：派单方在验收时常常要判断"这活是哪个项目的一环"，
    // 缺了它只能靠猜，而猜错的代价是把 A 项目的验收标准套到 B 项目上
    task.projectId ? `归属项目：${task.projectId}` : null,
    `验收方式：${task.requiresHumanAcceptance ? '需人工验收（派单方通过后仍要人放行）' : '自动验收'}`,
    task.resultStatus ? `已提交结果：${task.resultStatus}` : null,
    task.revisionCount > 0 ? `已返工次数：${task.revisionCount}` : null,
    task.lastNote ? `最近附注：${task.lastNote}` : null,
    '',
    renderTaskBriefing(task),
    ...(spec === null ? [] : ['', '--- spec.md ---', spec]),
  ]
    .filter((line): line is string => line !== null)
    .join('\n');
}

/**
 * `get_task` 的返回文本：状态 + 目录布局 + spec.md 全文。
 *
 * Worker 面与派单方面共用一份（两边的 `get_task` 只在"taskId 能不能省"上不同）。
 * 分成两份抄的话，任务目录协议改动时总有一边会漏改，而症状是某一类 Agent
 * 收到一份过期的现场描述。
 */
export function describeTaskForTool(ctx: ToolContext, task: TaskRecord): string {
  let spec: string | null = null;
  try {
    spec = ctx.taskService.readSpec(task);
  } catch {
    // 需求文件读不到不该让整个查询失败——状态与目录信息仍然有用
    spec = null;
  }
  return describeTask(task, spec);
}

/** 任务列表里的一行。给模型看的，所以状态与谁在做要一眼可辨。 */
export function taskLine(task: TaskRecord): string {
  return (
    `${task.id}  [${task.status}]  ${task.title}` +
    `（执行者 ${task.assigneeAgentId ?? '无'}` +
    `${task.resultStatus ? `，结果 ${task.resultStatus}` : ''}` +
    `${task.revisionCount > 0 ? `，返工 ${task.revisionCount} 次` : ''}）`
  );
}

const clip = (text: string, limit = 600): string =>
  text.length <= limit ? text : `${text.slice(0, limit)}…`;

const str = (value: unknown): string =>
  value === undefined || value === null ? '' : String(value);

/**
 * 把 `postTaskMessage` 的投递结果翻译成一句给模型看的话（21 号票）。
 *
 * Worker 面与派单方面共用一份：kind 的四种收尾（不投递 / 投成 / 撞熔断转人 /
 * escalate 解析不到人转人）分叉写两遍的话，措辞迟早不一致，而模型据此判断
 * "对方到底收到了没有"，含糊的措辞会让它反复重发。
 *
 * `recipient_undeliverable` 不在这里处理——那一档由 `postTaskMessage` 直接
 * throw，走的是 `fail()` 那条路，不会走到这个函数。
 */
export function describeMessageDelivery(delivery: MessageDeliveryOutcome): string {
  if (!delivery.attempted) {
    return '这是 inform，不投递也不唤醒任何人——只落了这条日志，人在 GUI/CLI 上看得见。';
  }
  if (delivery.delivered) {
    return (
      `已投递给 ${delivery.toAgentName}（经协作空间 ${delivery.viaSpaceId} 判定可达），` +
      '它会被唤醒处理（正在忙的话会在这一回合结束后收到）。'
    );
  }
  if (delivery.reason === 'escalated_to_human') {
    return `内核沿派单边解析不到 Agent，已转人处理：${delivery.detail}`;
  }
  // chain_ttl / no_progress_budget：撞上防循环熔断
  return `触发了防循环熔断（${delivery.reason}），已转人处理，不再投给原定收件人：${delivery.detail}`;
}

/**
 * 线程里的一条事件渲染成一行（`read_thread` 用）。
 *
 * 刻意不复用 CLI 的渲染器：那是给人看的（带颜色宽度考量、中文标签），
 * 而这里是给模型看的——**类型原样保留**比翻译成中文标签更有用，
 * 模型可以据此判断"这条是状态迁移还是谁在说话"。
 */
export function threadLine(event: KernelEvent): string {
  const payload = event.payload;
  const body =
    str(payload.text) ||
    str(payload.message) ||
    str(payload.summary) ||
    str(payload.detail) ||
    str(payload.note) ||
    (payload.from !== undefined ? `${str(payload.from)} → ${str(payload.to)}` : '') ||
    str(payload.title);
  return `[${event.seq}] ${event.ts} ${event.type} ${event.actor}${body ? `：${clip(body)}` : ''}`;
}
