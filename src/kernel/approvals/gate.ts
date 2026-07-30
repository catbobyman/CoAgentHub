import {
  approvalToolRef,
  decideApprovalTool,
  type ApprovalDecision,
  type ApprovalPolicy,
} from '../adapters/approval.js';
import type { AdapterCapabilities, PermissionPolicy, VendorId } from '../adapters/types.js';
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
  decide(input: {
    vendor: VendorId;
    /**
     * 这次拉进程用的静态审批档位——它决定 CLI 会不会来问，也就决定审批桥会不会被回调。
     * 省略时用平台级那一档（`agents.permissionMode`）。监督者一律显式传：
     * 它手上那份才是真正会传给 CLI 的。
     */
    permissionMode?: PermissionPolicy['mode'];
    mcpInjected: boolean;
  }): ApprovalDecision;
  /**
   * 这个 Agent 的工具面上要不要挂审批桥；不挂就是 null。
   *
   * 判据与 {@link decide} 完全相同（同一个函数），差别只在这里恒为
   * `mcpInjected: true`（被 MCP 调用时才问，工具面显然已经在了）与平台的默认
   * 静态档位——MCP 这一侧看不到某个 Agent 是用哪一档拉起来的，而它也不需要看：
   * 静态档位是**平台级**配置，与监督者拉进程时用的是同一份。
   */
  portFor(vendor: VendorId): ApprovalPort | null;
}

export interface CreateApprovalGateOptions {
  policy: ApprovalPolicy;
  /** 审批请求的另一端。策略为 off 时也可以给——网关不会去用它。 */
  service: ApprovalPort;
  /** 按厂商取能力矩阵（生产环境就是 `registry.get(vendor).capabilities`）。 */
  capabilitiesOf: (vendor: VendorId) => Pick<AdapterCapabilities, 'perOperationApproval'>;
  /**
   * 平台级的静态审批档位（`agents.permissionMode`）。
   *
   * 网关必须知道它：`--permission-prompt-tool` 只在 CLI 本来就要求授权时才回调，
   * 所以这一档决定了审批桥会不会被触发。不看它就会出现"配了 required、
   * 而 bypass 让 CLI 一次都不问"——用户以为每步都有人把关，实际一步都没有。
   */
  permissionMode: PermissionPolicy['mode'];
  /** 内核 MCP server 名（用于拼 `mcp__<server>__approval_prompt`）。 */
  serverName: string;
}

export function createApprovalGate(options: CreateApprovalGateOptions): ApprovalGate {
  const toolRef = approvalToolRef(options.serverName);
  const decide = (input: {
    vendor: VendorId;
    permissionMode?: PermissionPolicy['mode'];
    mcpInjected: boolean;
  }): ApprovalDecision =>
    decideApprovalTool({
      vendor: input.vendor,
      capabilities: options.capabilitiesOf(input.vendor),
      policy: options.policy,
      // 调用方没给就用平台级那一档。两者本来就该一致——监督者拉进程用的正是它，
      // 留一个参数只是为了让"这个 Agent 用了别的档"这件事将来可表达。
      permissionMode: input.permissionMode ?? options.permissionMode,
      toolRef,
      mcpInjected: input.mcpInjected,
    });

  return {
    policy: options.policy,
    decide: (input) => decide(input),
    portFor: (vendor) =>
      decide({ vendor, mcpInjected: true }).approvalTool === null ? null : options.service,
  };
}
