import { CoagentError } from '../../shared/errors.js';
import type { ApprovalPolicy } from '../../shared/config.js';
import type { AdapterCapabilities, VendorId } from './types.js';

export type { ApprovalPolicy };

/**
 * 逐操作审批的**判据一份**（15 号票；SPEC §2 约束 5）。
 *
 * ## 为什么单独一个文件
 *
 * 约束 5 是一条硬事实："运行中逐操作审批回调仅 Claude Code 支持
 * （`--permission-prompt-tool`/Agent SDK）；Codex/Kimi 只有静态策略。"
 * 这条事实有**两个执法点**：
 *
 *   1. {@link AgentSupervisor.startProcess} —— 拉进程之前决定要不要把审批工具塞进
 *      `PermissionPolicy.approvalTool`，以及这套配置该不该直接拒绝；
 *   2. `adapters/codex/adapter.ts` 的 `buildPermissionArgs` —— 唤醒时的兜底，
 *      挡住绕过监督者、直接拿着 approvalTool 调适配器的路径。
 *
 * 两处**必须调同一个函数**，谁都不许就地另写条件。这是 `windowsSandboxRefusal`
 * 已经立过的手法（见那里的"两个执法点必须共用这一个函数"），理由完全一样：
 * 写两份的下场是同一套配置在两个执法点给出不同答案，而这种分叉不报错，
 * 只会让某一条路径悄悄放行。
 *
 * ## 严禁"设了没生效且不报错"
 *
 * 这一条在本文件里是**主线而不是注意事项**：一个以为自己开了逐操作审批、
 * 实际跑在无审批状态下的 Codex Worker，是本项目所有失败形态里代价最高的一种——
 * 用户按"有人把关"的心理预期把危险操作交给它，而其实没有任何人在把关。
 * 所以不支持的组合要么当场拒绝（`required`），要么显式降级并留下事件
 * （`where-supported`），**没有第三种走法**。
 */

/**
 * ## 三档策略的完整语义（类型定义在 shared/config.ts，本段是它的权威说明）
 *
 * - `off`（默认）：谁都不接逐操作审批，一律走静态策略（`agents.permissionMode`）。
 *   **默认关着是有意的**：审批请求会**阻塞 Agent 的这一步操作**直到人回应，
 *   而 v1 的定位里 Agent 大量时间是无人值守跑的。零配置就开着等于零配置就卡住。
 * - `required`：**所有** Agent 都必须逐操作审批。不支持的厂商（Codex/Kimi）
 *   **拒绝拉起**，错误里给出三条出路。选这一档的人要的是"没有例外"，
 *   而"除了那台 Codex 之外没有例外"不叫没有例外。
 * - `where-supported`：支持的厂商开审批，不支持的**显式降级**回静态策略，
 *   每次拉进程留一条 `agent.error` 事件说清楚是哪一家、缺什么能力。
 *   降级是用户在这一档里主动选的，所以它可以发生——但绝不能安静地发生。
 */

/**
 * 内核审批桥的 MCP 工具名（不带 server 前缀）。
 *
 * 它**不在 SPEC §10 那张三层分权表里**，因为它根本不是给模型用的工具：
 * `--permission-prompt-tool` 是 CLI 自己在"模型要动危险操作"时回调的通道。
 * 分权表描述的是"这个角色能对平台做什么"，把审批桥写进去只会让读表的人
 * 以为 Worker 多了一项职权。
 */
export const APPROVAL_TOOL_NAME = 'approval_prompt';

/** 传给 `--permission-prompt-tool` 的完整工具名。 */
export function approvalToolRef(serverName: string): string {
  return `mcp__${serverName}__${APPROVAL_TOOL_NAME}`;
}

/** 判据的输出。三种结局互斥，写成判别式的三个字段是为了让调用方必须逐个处置。 */
export interface ApprovalDecision {
  /** 要传给适配器的工具名；null = 这次不接逐操作审批。 */
  approvalTool: string | null;
  /** 非 null 就是"这套配置不该拉起这个 Agent"，调用方必须抛出去。 */
  refusal: string | null;
  /** 非 null 表示发生了一次**显式降级**，必须落一条可见事件，不许静默。 */
  degradation: string | null;
}

/** 拒绝与降级共用的一段事实陈述，抄两份迟早只有一处跟着实测结论更新。 */
function unsupportedFact(vendor: VendorId): string {
  return (
    `CLI 厂商 ${vendor} 不支持运行中的逐操作审批回调` +
    `（capabilities.perOperationApproval = false）——SPEC §2 约束 5：` +
    `三家里只有 Claude Code 有 --permission-prompt-tool 这类机制，其余只有静态策略。`
  );
}

/**
 * 这个 Agent 这一次该不该接逐操作审批。**两个执法点唯一的判据。**
 *
 * 判据只看三样东西：平台策略、这家 CLI 的能力声明、审批桥的工具名。
 * 刻意**不看** `permission.mode`——静态审批档位说的是"文件编辑要不要我点头"，
 * 逐操作审批说的是"危险操作要不要**人**点头"，两者不是一个维度。
 * 把它们掺在一起判，第一个后果就是 `bypass` 档悄悄绕过人的审批。
 */
export function decideApprovalTool(input: {
  vendor: VendorId;
  capabilities: Pick<AdapterCapabilities, 'perOperationApproval'>;
  policy: ApprovalPolicy;
  /** 审批桥的完整工具名（`mcp__<server>__approval_prompt`）。 */
  toolRef: string;
  /**
   * 这次拉进程有没有真的注入内核工具面。
   *
   * 没有 MCP 就没有审批桥可回调：此时把 `--permission-prompt-tool` 传下去，
   * CLI 会在第一次要审批时找不到那个工具——实测形态是这一步操作直接失败，
   * 而原因看起来与审批毫无关系。所以这也是一次要说出来的降级，不是可以忽略的细节。
   */
  mcpInjected: boolean;
}): ApprovalDecision {
  const none: ApprovalDecision = { approvalTool: null, refusal: null, degradation: null };
  if (input.policy === 'off') return none;

  if (!input.capabilities.perOperationApproval) {
    if (input.policy === 'required') {
      return {
        approvalTool: null,
        refusal:
          `拒绝以「逐操作审批」策略拉起 ${input.vendor} Agent。${unsupportedFact(input.vendor)}\n` +
          `你把 agents.approvalMode 设成了 "required"，意思是**没有例外**——` +
          `而"除了这台 ${input.vendor} 之外没有例外"不叫没有例外，所以平台不替你放行。\n` +
          `三条出路，选一条：\n` +
          `  1. 这个 Agent 换用 Claude Code（建 Agent 时加 \`--vendor claude-code\`）；\n` +
          `  2. 接受"这家只有静态策略"：把 agents.approvalMode 设为 "where-supported"` +
          `（或设环境变量 COAGENTHUB_AGENT_APPROVAL_MODE=where-supported）。` +
          `此后 ${input.vendor} Agent 退回 agents.permissionMode 那一档，且每次拉起都会留一条降级事件；\n` +
          `  3. 全局关掉逐操作审批：agents.approvalMode = "off"。`,
        degradation: null,
      };
    }
    return {
      approvalTool: null,
      refusal: null,
      degradation:
        `${unsupportedFact(input.vendor)}\n` +
        `本次按 agents.approvalMode = "where-supported" 降级：这个 Agent 的危险操作` +
        `**不会**进你的收件箱等审批，只受静态策略 agents.permissionMode 管辖。\n` +
        `要"没有例外"就把 agents.approvalMode 设为 "required"（那样这家 CLI 会被直接拒绝创建）。`,
    };
  }

  if (!input.mcpInjected) {
    return {
      approvalTool: null,
      refusal: null,
      degradation:
        `本次未能给这个 Agent 注入内核工具面，因此审批桥（${input.toolRef}）不存在，` +
        `逐操作审批无法接通，本次退回静态策略。` +
        `传 --permission-prompt-tool 而工具不存在的话，CLI 会在第一次要审批时让那步操作直接失败，` +
        `而失败原因看起来与审批毫无关系——所以这里宁可如实降级。`,
    };
  }

  return { approvalTool: input.toolRef, refusal: null, degradation: null };
}

/**
 * 把 {@link ApprovalDecision.refusal} 变成抛得出去的错误。
 *
 * 单独一个函数是为了让两个执法点抛出**逐字相同**的错误：一个从监督者出来、
 * 一个从适配器出来，用户不该看到两种说法（t23 的教训：同一动作的两个执法点
 * 必须给出完整一致的响应）。
 */
export function approvalRefusalError(vendor: VendorId, refusal: string): CoagentError {
  return new CoagentError('precondition_failed', refusal, {
    details: { vendor, reason: 'per_operation_approval_unsupported' },
  });
}
