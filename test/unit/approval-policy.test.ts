import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  APPROVAL_TOOL_NAME,
  approvalCoverageOf,
  approvalToolRef,
  decideApprovalTool,
} from '../../src/kernel/adapters/approval.js';
import { createApprovalGate } from '../../src/kernel/approvals/gate.js';
import { codexCapabilities } from '../../src/kernel/adapters/codex/adapter.js';
import { APPROVAL_POLICIES, loadConfig, type ApprovalPolicy } from '../../src/shared/config.js';
import type {
  AdapterCapabilities,
  PermissionPolicy,
  VendorId,
} from '../../src/kernel/adapters/types.js';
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
  // 默认取 `default` 档：它是唯一实测过"每一次授权都走审批桥"的档位，
  // 拿它当基准，别的用例改这一个参数就能把注意力集中在自己要验的那一条上。
  permissionMode: PermissionPolicy['mode'] = 'default',
) => decideApprovalTool({ vendor, capabilities, policy, permissionMode, toolRef: TOOL, mcpInjected });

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

  it('三档取值与配置层登记的一致——多一档少一档都会让配置校验放行一个没人实现的值', () => {
    assert.deepEqual([...APPROVAL_POLICIES], ['off', 'required', 'where-supported']);
  });
});

/**
 * 判据**必须**看静态审批档位（15 号票收尾时补的一条，记下判断反转）。
 *
 * 先前这里有一条断言写着"判据不看 permission.mode——掺进去的第一个后果就是
 * bypass 档悄悄绕过人的审批"。**反了**：正因为不看它，`bypass` 才会悄悄绕过审批。
 * `--permission-prompt-tool` 只在 CLI 本来就要求授权时才回调，而 `bypass` 让它
 * 一次都不问——于是一份写着 `approvalMode: required` 的配置被另一条配置静默架空，
 * 平台一声不吭。这与 21 号票顺带修掉的"你要沙箱我给你无沙箱、只在日志留一条"
 * 是同一个病，也正是本项目的头号红线。
 *
 * 两者确实是两个维度，但它们**相乘**才等于"到底有没有人在把关"。
 */
describe('approvalMode × permissionMode 的判决表（15 号票）', () => {
  const MODES: Array<PermissionPolicy['mode']> = ['default', 'accept-edits', 'plan', 'bypass'];

  it('覆盖范围表：哪一档会让审批桥失效，一眼看得出来', () => {
    assert.equal(approvalCoverageOf('default'), 'full', '实测：写一个文件，审批桥回调 1 次');
    assert.equal(approvalCoverageOf('bypass'), 'none', '实测：审批桥回调 0 次，操作照常执行');
    // 这一格是**实测推翻推测**得来的：原以为它只豁免文件编辑、命令类照常问，
    // 真跑一遍是 Write 与 PowerShell 各调用一次而审批桥回调 0 次。
    // 成因（CLI 自己的自动接受规则 + 用户个人 settings 允许清单）不在平台手里，
    // 所以正确的结论是"说不清"，而不是"部分豁免"。
    assert.equal(approvalCoverageOf('accept-edits'), 'unreliable', '实测：Write 与 Bash 都没走审批桥');
    assert.equal(approvalCoverageOf('plan'), 'not-applicable', '推导：只读规划没有要审批的操作');
  });

  /**
   * 逐格断言。八格（两档非 off 策略 × 四档静态档位）里，
   * 每一格的结局都必须是"接上 / 明确拒绝 / 接上但留一条说清缺口的事件"三者之一，
   * **没有第四种**——第四种就是静默架空。
   */
  const table: Array<{
    policy: Exclude<ApprovalPolicy, 'off'>;
    mode: PermissionPolicy['mode'];
    outcome: 'tool' | 'refuse' | 'tool-with-degradation';
    why: string;
  }> = [
    { policy: 'required', mode: 'default', outcome: 'tool', why: '每一步都问，名副其实' },
    { policy: 'required', mode: 'plan', outcome: 'tool', why: '只读规划没有要审批的操作，比开着审批更严格' },
    { policy: 'required', mode: 'accept-edits', outcome: 'refuse', why: '实测这一档下审批桥零回调，说不清就不能承诺' },
    { policy: 'required', mode: 'bypass', outcome: 'refuse', why: 'CLI 一次都不问，审批桥零回调' },
    { policy: 'where-supported', mode: 'default', outcome: 'tool', why: '同上' },
    { policy: 'where-supported', mode: 'plan', outcome: 'tool', why: '同上' },
    {
      // 这一格原先设计成"接受缺口 + 留事件"，**被实测推翻**：accept-edits 下
      // Write 与 Bash 都没走审批桥。缺口是能力问题，可以接受；这里是"平台说不清
      // 到底有没有人把关"，那不能接受。
      policy: 'where-supported',
      mode: 'accept-edits',
      outcome: 'refuse',
      why: '实测零回调，且成因不在平台手里——说不清就不能承诺',
    },
    {
      policy: 'where-supported',
      mode: 'bypass',
      outcome: 'refuse',
      why: '配置自相矛盾不是能力缺口——where-supported 从没承诺容忍一份自相矛盾的配置',
    },
  ];

  for (const row of table) {
    it(`${row.policy} × ${row.mode} → ${row.outcome}（${row.why}）`, () => {
      const decision = decide(row.policy, SUPPORTED, true, 'claude-code', row.mode);
      if (row.outcome === 'refuse') {
        assert.equal(decision.approvalTool, null, '既然拒绝就不该同时把工具名传下去');
        assert.ok(decision.refusal !== null, `这一格必须拒绝，否则用户的配置被静默架空`);
        // 拒绝文案要自带出路，否则等于只说"不行"
        assert.match(decision.refusal, /permissionMode/);
        assert.match(decision.refusal, /approvalMode/);
        return;
      }
      assert.equal(decision.refusal, null);
      assert.equal(decision.approvalTool, TOOL);
      assert.equal(decision.degradation, null, '接上了就是接上了，别发噪声');
    });
  }

  it('off 档下静态档位怎么设都不报错——用户压根没要审批', () => {
    for (const mode of MODES) {
      const decision = decide('off', SUPPORTED, true, 'claude-code', mode);
      assert.deepEqual(decision, { approvalTool: null, refusal: null, degradation: null });
    }
  });

  it('厂商缺口排在静态档位之前——对 Codex 说"去改 permissionMode"是误导', () => {
    const decision = decide('required', UNSUPPORTED, true, 'codex', 'bypass');
    assert.ok(decision.refusal !== null);
    assert.match(decision.refusal, /perOperationApproval = false/, '主要原因是这家做不到，不是档位');
  });

  /**
   * 启动即报错，而不是等第一个 Agent 被拉起来才失败。
   *
   * 与 `maxNoProgressMessages > maxChainDepth` 同款处置：这条矛盾没有任何运行时症状
   * ——收件箱永远是空的，而"没人给我发审批"与"Agent 今天没干危险的事"长得一模一样。
   */
  it('自相矛盾的配置在 loadConfig 就报错，不等到拉进程', () => {
    const base = { home: '/tmp/coagenthub-test-approval-home', readFile: () => null };
    assert.throws(
      () =>
        loadConfig({
          ...base,
          env: {
            COAGENTHUB_AGENT_APPROVAL_MODE: 'required',
            COAGENTHUB_AGENT_PERMISSION_MODE: 'bypass',
          },
        }),
      (error: any) => {
        assert.equal(error.code, 'invalid_request');
        assert.match(String(error.message), /自相矛盾/);
        return true;
      },
    );
    // 合法组合照常通过
    const ok = loadConfig({
      ...base,
      env: {
        COAGENTHUB_AGENT_APPROVAL_MODE: 'required',
        COAGENTHUB_AGENT_PERMISSION_MODE: 'default',
      },
    });
    assert.equal(ok.agents.approvalMode, 'required');
    assert.equal(ok.agents.permissionMode, 'default');
  });

  /**
   * 打开逐操作审批**必须两项一起改**，这是实测逼出来的结论而不是设计洁癖。
   *
   * `permissionMode` 默认是 `accept-edits`，而实测那一档下审批桥零回调
   * （Write 与 Bash 都没走）。只改 `approvalMode` 就放行，等于把默认配置做成一个
   * 静默无效的开关——正是本票要消灭的形态。所以只开一项时启动即报错，
   * 而且错误里必须明说"这是两项一起改"，否则用户会以为平台坏了。
   */
  it('只开 approvalMode 而不改默认的 permissionMode → 启动即报错，并说明要两项一起改', () => {
    const base = { home: '/tmp/coagenthub-test-approval-home', readFile: () => null };
    for (const policy of ['required', 'where-supported']) {
      assert.throws(
        () => loadConfig({ ...base, env: { COAGENTHUB_AGENT_APPROVAL_MODE: policy } }),
        (error: any) => {
          assert.equal(error.code, 'invalid_request');
          assert.equal(error.details.permissionMode, 'accept-edits', '默认静态档就是它');
          assert.match(String(error.message), /两项一起改/);
          assert.match(String(error.message), /"default"/);
          return true;
        },
        `${policy} + 默认 accept-edits 必须报错，否则开关是静默无效的`,
      );
    }
  });

  it('默认零配置不受影响：approvalMode 默认 off，不会因为静态档位而报错', () => {
    const cfg = loadConfig({ home: '/tmp/coagenthub-test-approval-home', env: {}, readFile: () => null });
    assert.equal(cfg.agents.approvalMode, 'off');
    assert.equal(cfg.agents.approvalTimeoutMs, 30 * 60_000);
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
      permissionMode: 'default',
      serverName: 'coagenthub',
    });

  it('监督者传旗标 ⟺ 工具面挂审批桥（对每一档、每一家都成立）', () => {
    for (const policy of APPROVAL_POLICIES) {
      const g = gate(policy);
      for (const vendor of ['claude-code', 'codex'] as VendorId[]) {
        let passesFlag: boolean;
        try {
          passesFlag = g.decide({ vendor, permissionMode: 'default', mcpInjected: true }).approvalTool !== null;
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
    const decision = gate('required').decide({ vendor: 'codex', permissionMode: 'default', mcpInjected: true });
    assert.ok(decision.refusal !== null);
    assert.equal(gate('required').portFor('codex'), null);
  });
});
