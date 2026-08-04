/**
 * 28 号票二档纯判定层（gui/src/dashboard/agent-actions.ts）：
 * Agent 生命周期启用矩阵 + 动作请求计划 + 新建 Agent payload 构造。
 *
 * 覆盖重点：
 * - agentActionMatrix 四状态 × 四动作逐格判决（判据 = supervisor.ts 的拒绝规则：
 *   sleep/wake 仅 disabled 被拒，disable 全态收下（幂等），enable 仅 disabled）；
 *   状态全集迭代自内核 AGENT_STATES——内核加态时这张表编译期就得补格；
 * - createAgentSchema / agentDisableSchema / emptyBodySchema 都是 strictObject——
 *   请求体用 deepEqual 断言**键的全集**，多一键内核就 400（reason 空不带键、
 *   cwd 空不带键、autoStart 勾选不带键都是判决表的行）。
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  AGENT_ACTIONS,
  AGENT_NAME_MAX,
  AGENT_STATES,
  DEFAULT_AGENT_ROLE,
  DEFAULT_AGENT_VENDOR,
  DISABLE_REASON_MAX,
  agentActionMatrix,
  agentActionRequest,
  agentNameValid,
  buildAgentPayload,
  type AgentAction,
  type AgentState,
} from '../../gui/src/dashboard/agent-actions.js';

describe('agentActionMatrix：四状态 × 四动作判决表（判据 = supervisor.ts 拒绝规则）', () => {
  // Record<AgentState, ...> 保证内核加态时这里编译不过；期望值逐格写死，不复刻实现
  const expected: Record<AgentState, Record<AgentAction, boolean>> = {
    // sleep：active|sleeping|error 都收（supervisor.ts:723-729，"从 error 也允许睡"）
    // wake：仅 disabled 被拒（:790-797）；active 的 wake = 确保进程 + 补投欠账（:806-814）
    // disable：全态收下，disabled → disabled 幂等（:831-837）
    // enable：仅 disabled（:848-854）
    active: { sleep: true, wake: true, disable: true, enable: false },
    sleeping: { sleep: true, wake: true, disable: true, enable: false },
    error: { sleep: true, wake: true, disable: true, enable: false },
    disabled: { sleep: false, wake: false, disable: true, enable: true },
  };

  for (const state of AGENT_STATES) {
    it(`${state}：${AGENT_ACTIONS.map((a) => `${a}=${expected[state][a]}`).join(' ')}`, () => {
      assert.deepEqual(agentActionMatrix(state), expected[state]);
    });
  }

  it('矩阵覆盖动作全集（键集合与 AGENT_ACTIONS 一致，漏一个动作按钮就没判据）', () => {
    for (const state of AGENT_STATES) {
      assert.deepEqual(Object.keys(agentActionMatrix(state)).sort(), [...AGENT_ACTIONS].sort());
    }
  });
});

describe('agentActionRequest：路径 + 请求体（strictObject，键全集 deepEqual）', () => {
  it('sleep / wake / enable 一律发空对象 {}（emptyBodySchema 一个多余字段都不许有）', () => {
    for (const action of ['sleep', 'wake', 'enable'] as const) {
      const request = agentActionRequest('agt_1', action);
      assert.equal(request.path, `/api/agents/agt_1/${action}`);
      assert.deepEqual(request.body, {});
    }
  });

  it('enable 即便传了 reason 也不带进请求体（agentEnableSchema 没有 reason 字段）', () => {
    assert.deepEqual(agentActionRequest('agt_1', 'enable', '想让它动').body, {});
  });

  it(':ref 走 encodeURIComponent（名称可含空格/斜杠等 URL 不安全字符）', () => {
    assert.equal(
      agentActionRequest('my agent/2', 'sleep').path,
      '/api/agents/my%20agent%2F2/sleep',
    );
  });

  it('disable 带理由：trim 后带 reason 键', () => {
    assert.deepEqual(agentActionRequest('agt_1', 'disable', '  排查 cwd  ').body, {
      reason: '排查 cwd',
    });
  });

  it('disable 理由空白（含纯空格）不带键——reason:"" 会被 min(1) 拒', () => {
    for (const reason of [undefined, '', '   ', '\n\t']) {
      const request = agentActionRequest('agt_1', 'disable', reason);
      assert.deepEqual(request.body, {}, `reason=${JSON.stringify(reason)} 不该带键`);
    }
  });

  it('disable 理由超长在构造处兜底截到 2000（max(2000) 会拒 2001 字）', () => {
    const request = agentActionRequest('agt_1', 'disable', '长'.repeat(3000));
    assert.equal((request.body.reason as string).length, DISABLE_REASON_MAX);
  });
});

describe('buildAgentPayload：新建 Agent 请求体判决表（strictObject，多一键就 400）', () => {
  const base = {
    name: 'coder-1',
    vendor: DEFAULT_AGENT_VENDOR,
    role: DEFAULT_AGENT_ROLE,
  } as const;

  it('cwd 空 + autoStart 勾选：三键最小体（cwd/autoStart 都不带键，吃 schema 默认）', () => {
    assert.deepEqual(buildAgentPayload({ ...base, cwd: '', autoStart: true }), {
      name: 'coder-1',
      vendor: DEFAULT_AGENT_VENDOR,
      role: DEFAULT_AGENT_ROLE,
    });
  });

  it('cwd 纯空白等同留空（不带键——留空由平台分配家目录，07 号票路线 C）', () => {
    assert.equal('cwd' in buildAgentPayload({ ...base, cwd: '   ', autoStart: true }), false);
  });

  it('cwd 非空：trim 后带键', () => {
    assert.deepEqual(buildAgentPayload({ ...base, cwd: '  D:\\work\\repo  ', autoStart: true }), {
      name: 'coder-1',
      vendor: DEFAULT_AGENT_VENDOR,
      role: DEFAULT_AGENT_ROLE,
      cwd: 'D:\\work\\repo',
    });
  });

  it('autoStart 不勾：显式发 autoStart:false（省键 = 默认 true，语义相反）', () => {
    assert.deepEqual(buildAgentPayload({ ...base, cwd: '', autoStart: false }), {
      name: 'coder-1',
      vendor: DEFAULT_AGENT_VENDOR,
      role: DEFAULT_AGENT_ROLE,
      autoStart: false,
    });
  });

  it('cwd 非空 + 不勾 autoStart：五键齐全', () => {
    assert.deepEqual(
      buildAgentPayload({
        name: '  评审员  ',
        vendor: 'kimi',
        role: 'leader',
        cwd: '/srv/repo',
        autoStart: false,
      }),
      { name: '评审员', vendor: 'kimi', role: 'leader', cwd: '/srv/repo', autoStart: false },
    );
  });

  it('name 发 trim 后的值，超长兜底截到 100（手改绕过 maxLength 时的最后一道闸）', () => {
    const payload = buildAgentPayload({ ...base, name: `  ${'n'.repeat(300)}  `, cwd: '', autoStart: true });
    assert.equal(payload.name.length, AGENT_NAME_MAX);
  });
});

describe('agentNameValid：名称必填且 ≤100（trim 后判定）', () => {
  it('空 / 纯空白不合法', () => {
    assert.equal(agentNameValid(''), false);
    assert.equal(agentNameValid('   '), false);
  });

  it('100 字合法，101 字不合法；两侧空白不计入长度', () => {
    assert.equal(agentNameValid('n'.repeat(AGENT_NAME_MAX)), true);
    assert.equal(agentNameValid('n'.repeat(AGENT_NAME_MAX + 1)), false);
    assert.equal(agentNameValid(`  ${'n'.repeat(AGENT_NAME_MAX)}  `), true);
  });
});
