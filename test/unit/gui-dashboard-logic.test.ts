/**
 * 17 号票纯逻辑层判决表（gui/src/dashboard/dashboard-logic.ts）。
 *
 * 覆盖面按 16 号票测试策略层 1：DAG 分层的每条边界（环不悬挂、未知依赖、
 * 自依赖、节点不丢不重）、刷新判据、收件箱三分、排序/分组、展示映射的
 * 键完整性（状态机加态而目录没加键时在这里红）。
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  DECISION_ITEM_TYPES,
  WORKSPACE_OPEN_INPUT,
  agentOpenInput,
  agentStateMessageKey,
  agentStateTone,
  asAgentState,
  asDagMark,
  asProjectStatus,
  dagLayers,
  dagMarkMessageKey,
  dagMarkTone,
  eventCount,
  eventSummaryText,
  groupAgentsByTeam,
  isAgentsRefreshEvent,
  isDagRefreshEvent,
  isInboxRefreshEvent,
  isProjectDetailRefreshEvent,
  isQuotaRefreshEvent,
  isWorkspaceStatusRefreshEvent,
  projectInboxItems,
  projectOpenInput,
  projectStatusMessageKey,
  projectStatusTone,
  severityMessageKey,
  severityTone,
  sortAgentsForWork,
  sortProjectsForWorkspace,
  splitInboxItems,
} from '../../gui/src/dashboard/dashboard-logic.js';
import { t } from '../../gui/src/i18n/index.js';
import { PROJECT_STATUSES } from '../../src/kernel/projects/state-machine.js';
import { AGENT_STATES } from '../../src/kernel/agents/types.js';
import { PLAN_NODE_MARKS } from '../../src/kernel/observers/plan.js';

// ---------------------------------------------------------------------------
// 订阅装配
// ---------------------------------------------------------------------------

describe('订阅装配', () => {
  it('项目订阅：id 带命名空间，filter 按 projectId，since=null 只要新事件', () => {
    assert.deepEqual(projectOpenInput('prj_1'), {
      id: 'dashboard:project:prj_1',
      filter: { projectId: 'prj_1' },
      since: null,
    });
  });

  it('工作台订阅：无过滤 tail', () => {
    assert.equal(WORKSPACE_OPEN_INPUT.id, 'dashboard:workspace');
    assert.deepEqual(WORKSPACE_OPEN_INPUT.filter, {});
    assert.equal(WORKSPACE_OPEN_INPUT.since, null);
  });

  it('Agent 订阅：filter 按 agentId', () => {
    assert.deepEqual(agentOpenInput('agt_9'), {
      id: 'dashboard:agent:agt_9',
      filter: { agentId: 'agt_9' },
      since: null,
    });
  });
});

// ---------------------------------------------------------------------------
// 刷新判据（判决表）
// ---------------------------------------------------------------------------

describe('刷新判据', () => {
  const table: Array<[string, (type: string) => boolean, boolean]> = [
    // DAG：observer.plan.parsed 是核心（plan.md 重写后重拉 /dag 的铃）
    ['observer.plan.parsed', isDagRefreshEvent, true],
    ['observer.plan.cycle_detected', isDagRefreshEvent, true],
    ['observer.plan.node_status_drift', isDagRefreshEvent, true],
    ['task.status.changed', isDagRefreshEvent, true],
    ['task.lifecycle.created', isDagRefreshEvent, true],
    ['task.lifecycle.cancelled', isDagRefreshEvent, true],
    ['agent.message.text', isDagRefreshEvent, false],
    ['team.channel.message', isDagRefreshEvent, false],
    // 项目详情
    ['project.status.changed', isProjectDetailRefreshEvent, true],
    ['task.result.submitted', isProjectDetailRefreshEvent, true],
    ['conversation.lifecycle.created', isProjectDetailRefreshEvent, true],
    ['agent.tool.invoked', isProjectDetailRefreshEvent, false],
    // Agents 区：生命周期与进程事件；高频消息流不触发
    ['agent.lifecycle.state_changed', isAgentsRefreshEvent, true],
    ['agent.process.exited', isAgentsRefreshEvent, true],
    ['agent.message.text', isAgentsRefreshEvent, false],
    ['agent.tool.invoked', isAgentsRefreshEvent, false],
    // 收件箱与厂商池
    ['notification.task.review_required', isInboxRefreshEvent, true],
    ['notification.item.resolved', isInboxRefreshEvent, true],
    ['task.thread.message', isInboxRefreshEvent, false],
    ['notification.quota.frozen', isQuotaRefreshEvent, true],
    ['notification.quota.unfrozen', isQuotaRefreshEvent, true],
    ['notification.task.blocked', isQuotaRefreshEvent, false],
    // 工作台状态摘要
    ['task.status.changed', isWorkspaceStatusRefreshEvent, true],
    ['project.lifecycle.created', isWorkspaceStatusRefreshEvent, true],
    ['emergency.stop.completed', isWorkspaceStatusRefreshEvent, true],
    ['kernel.daemon.started', isWorkspaceStatusRefreshEvent, true],
    ['agent.message.text', isWorkspaceStatusRefreshEvent, false],
    ['space.member.added', isWorkspaceStatusRefreshEvent, false],
  ];
  for (const [type, predicate, expected] of table) {
    it(`${predicate.name}(${type}) = ${expected}`, () => {
      assert.equal(predicate(type), expected);
    });
  }

  it('eventCount 只数命中判据的事件', () => {
    const events = [
      { type: 'observer.plan.parsed' },
      { type: 'agent.message.text' },
      { type: 'task.status.changed' },
    ];
    assert.equal(eventCount(events, isDagRefreshEvent), 2);
    assert.equal(eventCount([], isDagRefreshEvent), 0);
  });
});

// ---------------------------------------------------------------------------
// DAG 分层
// ---------------------------------------------------------------------------

function node(id: string, dependsOn: string[] = []): { id: string; dependsOn: string[] } {
  return { id, dependsOn };
}

/** 分层结果展平成 id 集合（"节点不丢不重"的断言基元）。 */
function flatIds(layers: Array<Array<{ id: string }>>): string[] {
  return layers.flat().map((n) => n.id);
}

describe('dagLayers 拓扑分层', () => {
  it('无依赖：全部第 0 层，保持原顺序', () => {
    const layers = dagLayers([node('a'), node('b')]);
    assert.equal(layers.length, 1);
    assert.deepEqual(flatIds(layers), ['a', 'b']);
  });

  it('链 a←b←c：三层各一', () => {
    const layers = dagLayers([node('a'), node('b', ['a']), node('c', ['b'])]);
    assert.deepEqual(
      layers.map((layer) => layer.map((n) => n.id)),
      [['a'], ['b'], ['c']],
    );
  });

  it('菱形 a←(b,c)←d：d 在第 2 层', () => {
    const layers = dagLayers([node('a'), node('b', ['a']), node('c', ['a']), node('d', ['b', 'c'])]);
    assert.deepEqual(
      layers.map((layer) => layer.map((n) => n.id)),
      [['a'], ['b', 'c'], ['d']],
    );
  });

  it('声明顺序与依赖顺序无关：先声明下游也分对层', () => {
    const layers = dagLayers([node('c', ['b']), node('b', ['a']), node('a')]);
    assert.deepEqual(
      layers.map((layer) => layer.map((n) => n.id)),
      [['a'], ['b'], ['c']],
    );
  });

  it('环 a↔b：不悬挂，每个节点恰好出现一次', () => {
    const layers = dagLayers([node('a', ['b']), node('b', ['a'])]);
    assert.deepEqual(flatIds(layers).sort(), ['a', 'b']);
  });

  it('三元环 + 下游节点：全员在场且只出现一次', () => {
    const layers = dagLayers([
      node('a', ['c']),
      node('b', ['a']),
      node('c', ['b']),
      node('d', ['a', 'b', 'c']),
    ]);
    const ids = flatIds(layers);
    assert.deepEqual([...ids].sort(), ['a', 'b', 'c', 'd']);
    assert.equal(new Set(ids).size, 4);
  });

  it('未知依赖不参与分层（它已在 problems 里如实呈现）', () => {
    const layers = dagLayers([node('a', ['ghost']), node('b', ['a'])]);
    assert.deepEqual(
      layers.map((layer) => layer.map((n) => n.id)),
      [['a'], ['b']],
    );
  });

  it('自依赖不参与分层', () => {
    const layers = dagLayers([node('a', ['a'])]);
    assert.deepEqual(flatIds(layers), ['a']);
  });

  it('深链不爆栈（显式栈实现，与内核 detectCycles 同款理由）', () => {
    const nodes = [node('n0')];
    for (let i = 1; i < 5000; i++) nodes.push(node(`n${i}`, [`n${i - 1}`]));
    const layers = dagLayers(nodes);
    assert.equal(layers.length, 5000);
    assert.equal(flatIds(layers).length, 5000);
  });
});

// ---------------------------------------------------------------------------
// 收件箱三分与项目投影
// ---------------------------------------------------------------------------

interface FakeItem {
  type: string;
  severity: string;
  projectId?: string | null;
}

describe('收件箱条目分流', () => {
  it('拍板类进 decisions（即便 severity 是 warn）', () => {
    const items: FakeItem[] = [
      { type: 'notification.approval.requested', severity: 'warn' },
      { type: 'notification.task.review_required', severity: 'info' },
    ];
    const split = splitInboxItems(items);
    assert.equal(split.decisions.length, 2);
    assert.equal(split.exceptions.length, 0);
    assert.equal(split.rest.length, 0);
  });

  it('warn/error 的非拍板类进 exceptions，info 进 rest', () => {
    const split = splitInboxItems<FakeItem>([
      { type: 'notification.task.blocked', severity: 'error' },
      { type: 'notification.quota.frozen', severity: 'warn' },
      { type: 'notification.quota.unfrozen', severity: 'info' },
    ]);
    assert.equal(split.exceptions.length, 2);
    assert.equal(split.rest.length, 1);
  });

  it('DECISION_ITEM_TYPES 恰好是审批与验收两类', () => {
    assert.deepEqual(
      [...DECISION_ITEM_TYPES].sort(),
      ['notification.approval.requested', 'notification.task.review_required'],
    );
  });

  it('projectInboxItems 只认 projectId 严格相等（null 不冒充任何项目）', () => {
    const items = [
      { projectId: 'prj_1' },
      { projectId: null },
      { projectId: 'prj_2' },
    ];
    assert.deepEqual(projectInboxItems(items, 'prj_1'), [{ projectId: 'prj_1' }]);
  });

  it('severity 映射：error→danger，warn→warn，其余 neutral；键可解析', () => {
    assert.equal(severityTone('error'), 'danger');
    assert.equal(severityTone('warn'), 'warn');
    assert.equal(severityTone('info'), 'neutral');
    assert.equal(severityTone('whatever'), 'neutral');
    for (const severity of ['info', 'warn', 'error', 'unknown']) {
      const text = t(severityMessageKey(severity));
      assert.equal(typeof text, 'string');
      assert.ok(text.length > 0);
    }
  });
});

// ---------------------------------------------------------------------------
// 排序 / 分组
// ---------------------------------------------------------------------------

describe('排序与分组', () => {
  it('工作台项目排序：未归档按更新降序，已归档垫底', () => {
    const sorted = sortProjectsForWorkspace([
      { status: 'archived', updatedAt: '2026-08-03T00:00:00Z', name: 'old' },
      { status: 'active', updatedAt: '2026-08-01T00:00:00Z', name: 'a' },
      { status: 'draft', updatedAt: '2026-08-02T00:00:00Z', name: 'b' },
    ]);
    assert.deepEqual(
      sorted.map((p) => p.name),
      ['b', 'a', 'old'],
    );
  });

  it('Agent 工作排序：active < sleeping < error < disabled，同态按名字', () => {
    const sorted = sortAgentsForWork([
      { state: 'disabled', name: 'd' },
      { state: 'error', name: 'e' },
      { state: 'active', name: 'b' },
      { state: 'active', name: 'a' },
      { state: 'sleeping', name: 's' },
    ]);
    assert.deepEqual(
      sorted.map((a) => a.name),
      ['a', 'b', 's', 'e', 'd'],
    );
  });

  it('认不出的 Agent 状态按最低优先级排、不抛错', () => {
    const sorted = sortAgentsForWork([
      { state: 'weird', name: 'w' },
      { state: 'active', name: 'a' },
    ]);
    assert.deepEqual(
      sorted.map((a) => a.name),
      ['a', 'w'],
    );
  });

  it('按团队分组：团队名排序，未挂团队垫底', () => {
    const groups = groupAgentsByTeam([
      { teamId: null, name: 'x' },
      { teamId: 'beta', name: 'b1' },
      { teamId: 'alpha', name: 'a1' },
      { teamId: 'beta', name: 'b2' },
    ]);
    assert.deepEqual(
      groups.map((g) => [g.teamId, g.agents.length]),
      [
        ['alpha', 1],
        ['beta', 2],
        [null, 1],
      ],
    );
  });

  it('没有游离 Agent 时不产生 null 组', () => {
    const groups = groupAgentsByTeam([{ teamId: 'alpha' }]);
    assert.deepEqual(groups.map((g) => g.teamId), ['alpha']);
  });
});

// ---------------------------------------------------------------------------
// 展示映射的完整性（状态机加态而目录没加键 → 这里红）
// ---------------------------------------------------------------------------

describe('展示映射完整性', () => {
  it('项目状态全集：归一 / tone / 文案键逐个可用', () => {
    for (const status of PROJECT_STATUSES) {
      assert.equal(asProjectStatus(status), status);
      assert.equal(typeof projectStatusTone(status), 'string');
      const text = t(projectStatusMessageKey(status));
      assert.ok(text.length > 0, `dashboard.projectStatus.${status} 缺文案`);
    }
    assert.equal(asProjectStatus('nope'), null);
  });

  it('Agent 四态全集：归一 / tone / 文案键逐个可用（error 必须是 danger）', () => {
    for (const state of AGENT_STATES) {
      assert.equal(asAgentState(state), state);
      const text = t(agentStateMessageKey(state));
      assert.ok(text.length > 0, `dashboard.agentState.${state} 缺文案`);
    }
    assert.equal(agentStateTone('error'), 'danger');
    assert.equal(agentStateTone('active'), 'accent');
    assert.equal(asAgentState('nope'), null);
  });

  it('计划标记全集：归一 / tone / 文案键逐个可用（blocked 必须是 danger）', () => {
    for (const mark of PLAN_NODE_MARKS) {
      assert.equal(asDagMark(mark), mark);
      const text = t(dagMarkMessageKey(mark));
      assert.ok(text.length > 0, `dashboard.dag.mark.${mark} 缺文案`);
    }
    assert.equal(dagMarkTone('blocked'), 'danger');
    assert.equal(dagMarkTone('done'), 'ok');
    assert.equal(asDagMark('nope'), null);
  });
});

// ---------------------------------------------------------------------------
// 事件摘要
// ---------------------------------------------------------------------------

describe('eventSummaryText', () => {
  it('按 message > title > text 的顺序取第一句', () => {
    assert.equal(eventSummaryText({ payload: { message: 'm', title: 't' } }), 'm');
    assert.equal(eventSummaryText({ payload: { title: 't', text: 'x' } }), 't');
    assert.equal(eventSummaryText({ payload: { text: 'x' } }), 'x');
  });

  it('空串/非字符串不算数；一个都没有返回 null', () => {
    assert.equal(eventSummaryText({ payload: { message: '   ', title: 42 } }), null);
    assert.equal(eventSummaryText({ payload: {} }), null);
  });
});
