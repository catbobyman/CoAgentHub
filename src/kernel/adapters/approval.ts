import { CoagentError } from '../../shared/errors.js';
import type { ApprovalPolicy } from '../../shared/config.js';
import type { AdapterCapabilities, PermissionPolicy, VendorId } from './types.js';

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

/**
 * 静态审批档位对逐操作审批的**覆盖范围**。
 *
 * ## 为什么必须有这个概念
 *
 * 逐操作审批不是一个独立开关：`--permission-prompt-tool` **只在 CLI 本来就要为某个
 * 工具求授权时才被回调**。所以 `agents.permissionMode` 那一档一旦把询问关掉，
 * 审批桥就一次都不会触发——用户显式配了"每步都要我点头"，实际每步都在无审批放行，
 * 而平台一声不吭。这正是本项目的头号红线（"设了没生效且不报错"），
 * 与 21 号票顺带修的"你要沙箱我给你无沙箱、只在日志留一条"是同一个病。
 *
 * - `full`：每一次需要授权的工具调用都会走审批桥（`default` 档）。
 * - `none`：CLI 跳过全部权限询问，审批桥**一次都不会被回调**（`bypass` 档）。
 * - `unreliable`：**说不清**。CLI 自己会自动接受一部分操作，到底还剩哪些会来问，
 *   取决于它的自动接受规则以及用户自己的 settings 允许清单——**平台控制不了，
 *   也就无从承诺**（`accept-edits` 档）。
 * - `not-applicable`：只读规划，压根没有要审批的操作（`plan` 档）。
 *   它不是缺口——比开着审批更严格，所以任何一档策略下都放行。
 *
 * `unreliable` 与 `none` 的处置**相同**（都拒绝），但保留成两个取值：前者是
 * "我们不知道"，后者是"我们知道没有"。把不知道的说成知道的，是另一种撒谎。
 */
export type ApprovalCoverage = 'full' | 'none' | 'unreliable' | 'not-applicable';

/**
 * 静态档位 → 覆盖范围。**这张表是判据的事实基础，改它之前先读证据等级。**
 *
 * 三档在真 Claude Code（本机 win32，已登录）上跑过，见
 * `test/integration/approval-real.test.ts`（`COAGENTHUB_TEST_REAL_CLAUDE=1` 门控）：
 *
 * - `default → full`：**实测**。让它写一个文件，`--permission-prompt-tool` 收到
 *   `{tool_name:"Write", input:{file_path,content}, tool_use_id:"toolu_…"}`，
 *   回 `{"behavior":"allow"}` 之后文件真的落盘。审批桥回调 **1 次**。
 * - `bypass → none`：**实测**。同样让它写文件，审批桥回调 **0 次**、文件照样落盘。
 *   审批被完全架空。
 * - `accept-edits → unreliable`：**实测，且推翻了先前的推测**。原以为它只豁免文件编辑、
 *   命令类工具照常询问，于是打算把这一档当成"可接受的部分缺口"。真跑一遍：
 *   一个回合里 Write 与 PowerShell（Windows 上 Bash 工具的实际形态）**各调用一次，
 *   审批桥回调 0 次**。也就是说这一档下命令类工具同样没有走审批。
 *
 *   成因至少有两个，而它们都不在平台手里：CLI 自己的自动接受规则，以及
 *   `--setting-sources user,project,local` 带进来的**用户个人允许清单**
 *   （见 shared/config.ts 关于 settingSources 默认含 user 的说明）。
 *   所以正确的结论不是"它豁免文件编辑"，而是"**这一档下还剩哪些操作会来问，
 *   平台说不清**"——说不清就不能承诺，于是与 `none` 同样拒绝。
 * - `plan → not-applicable`：**推导**。只读规划不执行改动性工具，没有要审批的操作；
 *   即使某个工具触发了询问，那也只会让审批更多而不是更少，不构成缺口。
 *
 * ## 一条残余风险，别以为这条已经关死
 *
 * 即便是 `default` 档，用户自己 `~/.claude/settings.json` 里的权限允许清单仍然可能
 * 把某些工具预先放行，那些操作不会来问、也就不会进收件箱。平台复用用户登录态与
 * 个人设置是 SPEC §1.2 的产品定位（去掉 `user` 会打断 apiKeyHelper 那一路用户的认证），
 * 所以这条只能如实登记而不能靠平台关死：**逐操作审批保证的是"平台不会替你跳过审批"，
 * 保证不了"你自己没在别处放行过"**。
 */
export function approvalCoverageOf(mode: PermissionPolicy['mode']): ApprovalCoverage {
  switch (mode) {
    case 'default':
      return 'full';
    case 'accept-edits':
      return 'unreliable';
    case 'bypass':
      return 'none';
    case 'plan':
      return 'not-applicable';
  }
}

/**
 * 配置自相矛盾的判据：要了逐操作审批，却又用一个会把它架空的静态档位。
 *
 * ## 与"厂商不支持"是两类不同的事，所以处置不同
 *
 * 厂商缺口是**能力**问题（Codex 压根没有这个机制），`where-supported` 那一档的
 * 全部意义就是"接受这类缺口、留一条事件"。而这里是**用户自己另一个设置**把审批
 * 关掉了——不是能力缺口，是两条配置互相矛盾。矛盾没有"尽力而为"这一说，
 * 所以**两档策略下都拒绝**：`where-supported` 从来没有承诺过要容忍一份自相矛盾的配置。
 *
 * ## 为什么 `accept-edits` 也拒（这一条是实测推翻推测得来的）
 *
 * 先前的设计打算区别对待：以为 `accept-edits` 只豁免文件编辑、命令类工具照常询问，
 * 于是 `where-supported` 下放行 + 留一条降级事件即可。**真跑一遍推翻了它**：
 * 一个回合里 Write 与 PowerShell 各调用一次，审批桥回调 **0 次**
 * （见 {@link approvalCoverageOf} 的证据段）。成因不在平台手里，所以平台说不清
 * 这一档下还剩哪些操作会来问——说不清就不能承诺。
 *
 * 代价要说清楚：`accept-edits` 是 `agents.permissionMode` 的**默认值**，所以打开
 * 逐操作审批必须同时改这一项。这是一个真实的两步操作，但它换来的是"开了就真的会问"。
 * 反过来只改一项就放行，等于把默认配置做成一个静默无效的开关。
 */
export function approvalModeConflict(input: {
  policy: ApprovalPolicy;
  permissionMode: PermissionPolicy['mode'];
}): { refusal: string | null; degradation: string | null } {
  const clean = { refusal: null, degradation: null };
  if (input.policy === 'off') return clean;
  const coverage = approvalCoverageOf(input.permissionMode);
  if (coverage === 'full' || coverage === 'not-applicable') return clean;

  const observed =
    coverage === 'none'
      ? `agents.permissionMode = "${input.permissionMode}" 让 CLI **跳过全部权限询问**` +
        `（实测：这一档下审批桥回调 0 次，而操作照常执行）`
      : `agents.permissionMode = "${input.permissionMode}" 让 CLI 自动接受一部分操作，` +
        `而"到底还剩哪些会来问"取决于 CLI 自己的规则与你个人 settings 里的允许清单，` +
        `平台控制不了、也就无从承诺（实测：这一档下 Write 与 Bash 各调用一次，审批桥回调 0 次）`;

  return {
    refusal:
      `配置自相矛盾：agents.approvalMode = "${input.policy}" 要求逐操作审批，而 ${observed}。\n` +
      `逐操作审批是靠 CLI 的权限询问触发的——\`--permission-prompt-tool\` 只在它本来就要求授权时才回调，` +
      `所以这套组合下你会以为每一步都有人把关，实际可能一步都没有。\n` +
      `平台拒绝在这种组合下运行，而不是留一条日志了事（"设了没生效且不报错"是本项目红线）。\n` +
      `两条出路，选一条：\n` +
      `  1. 让审批真的生效：把 agents.permissionMode 设为 "default"` +
      `（或设环境变量 COAGENTHUB_AGENT_PERMISSION_MODE=default）。` +
      `那一档实测每一次需要授权的操作都会进你的收件箱。` +
      `注意它是**两项一起改**：permissionMode 是默认 "accept-edits"，只开 approvalMode 不够；\n` +
      `  2. 承认自己不要逐操作审批：把 agents.approvalMode 设为 "off"（那是默认值）。`,
    degradation: null,
  };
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
 * 判据看四样东西：平台策略、这家 CLI 的能力声明、**静态审批档位**、工具面在不在。
 *
 * ## 关于 `permission.mode`：先前的判断是错的，这里记下反转
 *
 * 本函数最初刻意**不看** `permission.mode`，理由写的是"两者不是一个维度，
 * 掺在一起判的第一个后果就是 bypass 档悄悄绕过人的审批"。**反了**：正因为不看它，
 * `bypass` 档才会悄悄绕过人的审批——`--permission-prompt-tool` 只在 CLI 本来就要
 * 求授权时才回调，而 `bypass` 让它一次都不问。于是一份写着
 * `approvalMode: required` 的配置被另一条配置静默架空，平台一声不吭。
 *
 * 两者确实是两个维度，但它们**相乘**才等于"到底有没有人在把关"。判据必须看两个。
 * 详见 {@link approvalModeConflict}。
 */
export function decideApprovalTool(input: {
  vendor: VendorId;
  capabilities: Pick<AdapterCapabilities, 'perOperationApproval'>;
  policy: ApprovalPolicy;
  /** 这次拉进程用的静态审批档位。它决定 CLI 会不会来问，也就决定审批桥会不会被回调。 */
  permissionMode: PermissionPolicy['mode'];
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

  // 厂商能力排在最前：那是"这个 Agent 永远做不到"，而静态档位是"你另一个设置把它
  // 关掉了"。对一个 Codex Agent 说"去改 permissionMode"是误导——改了也没用。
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

  // 这家支持审批，那就轮到"你自己另一条配置有没有把它架空"。
  const conflict = approvalModeConflict({
    policy: input.policy,
    permissionMode: input.permissionMode,
  });
  if (conflict.refusal !== null) {
    return { approvalTool: null, refusal: conflict.refusal, degradation: null };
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

  // 桥真的接上了。`conflict.degradation` 非空表示接上了但**有例外**
  // （accept-edits 档：文件编辑不经审批），那一句必须原样带出去落成事件。
  return { approvalTool: input.toolRef, refusal: null, degradation: conflict.degradation };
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
