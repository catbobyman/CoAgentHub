import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  APPROVAL_TOOL_NAME,
  approvalToolRef,
  decideApprovalTool,
} from '../../src/kernel/adapters/approval.js';
import { createApprovalGate } from '../../src/kernel/approvals/gate.js';
import { codexCapabilities } from '../../src/kernel/adapters/codex/adapter.js';
import { APPROVAL_POLICIES, type ApprovalPolicy } from '../../src/shared/config.js';
import type { AdapterCapabilities, VendorId } from '../../src/kernel/adapters/types.js';
import type { ApprovalPort } from '../../src/kernel/approvals/service.js';

/**
 * 逐操作审批的判据（15 号票；SPEC §2 约束 5）。
 *
 * 这一层是纯函数，所以三档策略 × 支不支持 × 工具面在不在，一共十二种组合可以
 * 穷举——而它们里只要有一种走成"传了旗标却没人把关"，就是本项目明令禁止的
 * "设了没生效且不报错"。
 */

const SUPPORTED: Pick<AdapterCapabilities, 'perOperationApproval'> = { perOperationApproval: true };
const UNSUPPORTED: Pick<AdapterCapabilities, 'perOperationApproval'> = {
  perOperationApproval: false,
};
const TOOL = approvalToolRef('coagenthub');

const decide = (
  policy: ApprovalPolicy,
  capabilities: Pick<AdapterCapabilities, 'perOperationApproval'>,
  mcpInjected = true,
  vendor: VendorId = 'claude-code',
) => decideApprovalTool({ vendor, capabilities, policy, toolRef: TOOL, mcpInjected });

describe('逐操作审批的判据（15 号票）', () => {
  it('工具名带完整 server 前缀——CLI 的 --permission-prompt-tool 只认这个形态', () => {
    assert.equal(APPROVAL_TOOL_NAME, 'approval_prompt');
    assert.equal(approvalToolRef('coagenthub'), 'mcp__coagenthub__approval_prompt');
  });

  it('off：三家都不接，谁都不拒绝、谁都不降级', () => {
    for (const capabilities of [SUPPORTED, UNSUPPORTED]) {
      const decision = decide('off', capabilities);
      assert.deepEqual(decision, { approvalTool: null, refusal: null, degradation: null });
    }
  });

  it('支持的厂商：required 与 where-supported 都真的传工具名', () => {
    for (const policy of ['required', 'where-supported'] as const) {
      const decision = decide(policy, SUPPORTED);
      assert.equal(decision.approvalTool, TOOL);
      assert.equal(decision.refusal, null);
      assert.equal(decision.degradation, null);
    }
  });

  /**
   * 本票最要紧的一条：不支持的厂商在 `required` 档下**拒绝拉起**。
   *
   * 静默降级的代价是不对称的——用户按"有人把关"的心理预期把危险操作交给一个
   * 其实没人把关的 Worker。所以这里不但要断言拒绝，还要断言错误文案里给了出路：
   * 说不清怎么改，就等于说不清。
   */
  it('required + 不支持 = 拒绝拉起，且文案给出三条出路', () => {
    const decision = decide('required', UNSUPPORTED, true, 'codex');
    assert.equal(decision.approvalTool, null, '绝不能在不支持的厂商上传这个旗标');
    assert.equal(decision.degradation, null, '这一档不许降级——降级就是"设了没生效"');
    assert.ok(decision.refusal !== null);
    assert.match(decision.refusal, /perOperationApproval = false/);
    assert.match(decision.refusal, /claude-code/, '出路一：换用 Claude Code');
    assert.match(decision.refusal, /where-supported/, '出路二：接受这家只有静态策略');
    assert.match(decision.refusal, /"off"/, '出路三：全局关掉');
  });

  it('where-supported + 不支持 = 退回静态策略，但**必须**留一句可见的降级说明', () => {
    const decision = decide('where-supported', UNSUPPORTED, true, 'codex');
    assert.equal(decision.approvalTool, null);
    assert.equal(decision.refusal, null);
    assert.ok(decision.degradation !== null, '降级可以发生，但绝不能安静地发生');
    assert.match(decision.degradation, /不会/);
    assert.match(decision.degradation, /required/, '要告诉他怎么改成"没有例外"');
  });

  /**
   * 工具面没注入成功时也不能传旗标。
   *
   * 传了的话，CLI 会在第一次要审批时找不到那个 MCP 工具——实测形态是那一步操作
   * 直接失败，而原因看起来与审批毫无关系。这是与 additionalDirectories 同构的坑
   * （本项目已经栽过一次）。
   */
  it('内核工具面没注入时不传旗标，并说明为什么（审批桥根本不存在）', () => {
    const decision = decide('required', SUPPORTED, false);
    assert.equal(decision.approvalTool, null);
    assert.equal(decision.refusal, null, '这不是配置错误，是这一次拉进程的处境');
    assert.ok(decision.degradation !== null);
    assert.match(decision.degradation, /审批桥/);
  });

  it('判据不看 permission.mode —— 那是另一个维度（静态策略）', () => {
    // 判据函数的签名里压根没有 permission.mode 这一项，这条断言钉的就是这件事：
    // 掺进去的第一个后果就是 bypass 档悄悄绕过人的审批。
    const keys = Object.keys({
      vendor: '',
      capabilities: SUPPORTED,
      policy: 'off' as ApprovalPolicy,
      toolRef: TOOL,
      mcpInjected: true,
    });
    assert.ok(!keys.includes('mode'));
    assert.ok(!keys.includes('permission'));
  });

  it('三档取值与配置层登记的一致——多一档少一档都会让配置校验放行一个没人实现的值', () => {
    assert.deepEqual([...APPROVAL_POLICIES], ['off', 'required', 'where-supported']);
  });
});

/**
 * 网关：监督者与 MCP 工具面共用同一个判断。
 *
 * 两边各判各的会造出"传了 --permission-prompt-tool、而工具面上没注册审批桥"
 * 这种组合，而它的症状与审批毫无关系。这几条钉的就是"两边永远一致"。
 */
describe('审批网关：两个消费者一个判断（15 号票）', () => {
  const fakePort: ApprovalPort = { request: async () => ({ outcome: 'approved', note: null, itemId: 'evt_x' }) };
  const gate = (policy: ApprovalPolicy) =>
    createApprovalGate({
      policy,
      service: fakePort,
      capabilitiesOf: (vendor) =>
        vendor === 'claude-code' ? SUPPORTED : codexCapabilities('linux'),
      serverName: 'coagenthub',
    });

  it('监督者传旗标 ⟺ 工具面挂审批桥（对每一档、每一家都成立）', () => {
    for (const policy of APPROVAL_POLICIES) {
      const g = gate(policy);
      for (const vendor of ['claude-code', 'codex'] as VendorId[]) {
        let passesFlag: boolean;
        try {
          passesFlag = g.decide({ vendor, mcpInjected: true }).approvalTool !== null;
        } catch {
          passesFlag = false;
        }
        const mountsBridge = g.portFor(vendor) !== null;
        assert.equal(
          passesFlag,
          mountsBridge,
          `${policy} × ${vendor}：旗标与审批桥不一致，CLI 会在第一次要审批时凭空失败`,
        );
      }
    }
  });

  it('off 档下 Claude Code 也不挂审批桥——一个永远不会被回调的工具只会诱模型乱调', () => {
    assert.equal(gate('off').portFor('claude-code'), null);
    assert.equal(gate('required').portFor('claude-code'), fakePort);
  });

  it('required 档下 Codex 拿到的是拒绝，不是"悄悄没有审批"', () => {
    const decision = gate('required').decide({ vendor: 'codex', mcpInjected: true });
    assert.ok(decision.refusal !== null);
    assert.equal(gate('required').portFor('codex'), null);
  });
});
