import {
  approvalToolRef,
  decideApprovalTool,
  type ApprovalDecision,
  type ApprovalPolicy,
} from '../adapters/approval.js';
import type { AdapterCapabilities, VendorId } from '../adapters/types.js';
import type { ApprovalPort } from './service.js';

/**
 * 逐操作审批的**装配点**（15 号票）。
 *
 * ## 存在的理由：一个判断，两个消费者，不能各判各的
 *
 * 逐操作审批要成立，两件事必须同时为真：
 *   1. 监督者拉进程时把 `--permission-prompt-tool <工具名>` 传给了 CLI；
 *   2. 那个 Agent 的 MCP 工具面上**真的注册了**同名的审批桥。
 *
 * 这两件事发生在两个互不相识的模块里（`agents/supervisor.ts` 与 `mcp/server.ts`）。
 * 各自照着配置判一次的话，最容易出现的分叉是"传了旗标、工具没注册"——
 * 实测形态是 CLI 在第一次要审批时那一步操作直接失败，而失败原因看起来与审批
 * 毫无关系（本项目已经在 additionalDirectories 上栽过一次同构的坑）。
 *
 * 所以两边都只问这个网关，网关只调 {@link decideApprovalTool} 那一个判据函数。
 * 工具名也由网关给：写死两份字符串同样会分叉，且分叉后没有任何报错。
 */
export interface ApprovalGate {
  readonly policy: ApprovalPolicy;
  /**
   * 这个厂商的 Agent 这次该不该接审批。监督者用它决定传不传旗标、要不要拒绝拉起。
   *
   * `mcpInjected` 必须如实传：内核工具面没注入成功时审批桥根本不存在，
   * 此时传旗标是"设了没生效"的一种，见判据函数的说明。
   */
  decide(input: { vendor: VendorId; mcpInjected: boolean }): ApprovalDecision;
  /**
   * 这个 Agent 的工具面上要不要挂审批桥；不挂就是 null。
   *
   * 判据与 {@link decide} 完全相同（同一个函数），差别只在这里恒为
   * `mcpInjected: true`——它是被 MCP 调用时才问的，工具面显然已经在了。
   */
  portFor(vendor: VendorId): ApprovalPort | null;
}

export interface CreateApprovalGateOptions {
  policy: ApprovalPolicy;
  /** 审批请求的另一端。策略为 off 时也可以给——网关不会去用它。 */
  service: ApprovalPort;
  /** 按厂商取能力矩阵（生产环境就是 `registry.get(vendor).capabilities`）。 */
  capabilitiesOf: (vendor: VendorId) => Pick<AdapterCapabilities, 'perOperationApproval'>;
  /** 内核 MCP server 名（用于拼 `mcp__<server>__approval_prompt`）。 */
  serverName: string;
}

export function createApprovalGate(options: CreateApprovalGateOptions): ApprovalGate {
  const toolRef = approvalToolRef(options.serverName);
  const decide = (input: { vendor: VendorId; mcpInjected: boolean }): ApprovalDecision =>
    decideApprovalTool({
      vendor: input.vendor,
      capabilities: options.capabilitiesOf(input.vendor),
      policy: options.policy,
      toolRef,
      mcpInjected: input.mcpInjected,
    });

  return {
    policy: options.policy,
    decide,
    portFor: (vendor) =>
      decide({ vendor, mcpInjected: true }).approvalTool === null ? null : options.service,
  };
}
