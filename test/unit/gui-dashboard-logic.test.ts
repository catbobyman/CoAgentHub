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
  exceptionsAreaEmpty,
  firstErrorMessage,
  groupAgentsByTeam,
  isAgentsRefreshEvent,
  isDagRefreshEvent,
  CHANNEL_ACTIVITY_TYPES,
  channelActivityVersion,
  isChannelActivityEvent,
  isDecisionNotification,
  isInboxRefreshEvent,
  isLimitReached,
  isManagerMissing,
  isProjectArchived,
  isProjectDetailRefreshEvent,
  isQuotaRefreshEvent,
  RUNNING_TASK_STATUSES,
  agentIndex,
  mergeRunningTasks,
  resolveAssignee,
  runningTasksPath,
  teamTopology,
  isWindowTruncated,
  isWorkspaceStatusRefreshEvent,
  projectActivityVersion,
  projectInboxItems,
  projectOpenInput,
  projectQuotaOpenInput,
  projectStatusMessageKey,
  projectStatusTone,
  severityMessageKey,
  severityTone,
  shouldDebounceFetch,
  sortAgentsForWork,
  sortProjectsForWorkspace,
  splitInboxItems,
} from '../../gui/src/dashboard/dashboard-logic.js';
import { QUOTA_EVENT_TYPES } from '../../gui/src/store/event-refresh.js';
import { isQuotaRefreshEvent as inspectorIsQuotaRefreshEvent } from '../../gui/src/inspector/inspector-logic.js';
import { isInboxRefreshEvent as inboxIsInboxRefreshEvent } from '../../gui/src/inbox/inbox-logic.js';
import { t } from '../../gui/src/i18n/index.js';
import { PROJECT_STATUSES } from '../../src/kernel/projects/state-machine.js';
import { TASK_STATUSES } from '../../src/kernel/tasks/state-machine.js';
import { AGENT_ROLES, AGENT_STATES } from '../../src/kernel/agents/types.js';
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

  it('厂商池订阅与项目订阅分开：不带 projectId 过滤，只按 types 白名单', () => {
    const quota = projectQuotaOpenInput('prj_1');
    // quota 事件在内核里不挂 projectId（pool.ts 的 append 只给 type/actor/payload）：
    // 一旦这条订阅被加上 projectId 过滤，厂商池就永远刷不新——面板会一直显示「正常」
    assert.equal('projectId' in quota.filter, false);
    assert.deepEqual(quota.filter, { types: [...QUOTA_EVENT_TYPES] });
    assert.equal(quota.since, null);
  });

  it('厂商池订阅 id 与项目订阅 id 不撞车（hub.open 撞 id 会抛）', () => {
    const projectId = 'prj_1';
    assert.notEqual(projectQuotaOpenInput(projectId).id, projectOpenInput(projectId).id);
    assert.notEqual(projectQuotaOpenInput('prj_1').id, projectQuotaOpenInput('prj_2').id);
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

  it('判据只有一份：驾驶舱 / 检查器 / 收件箱三处导出的是同一个函数', () => {
    // 收口前 isQuotaRefreshEvent 两份且判据已分叉（一处前缀、一处白名单），
    // isInboxRefreshEvent 两份（一处硬编码字符串、一处用内核常量）。
    // 这条断言守的不是写法而是"同一条事件三处必然同答案"。
    assert.equal(isQuotaRefreshEvent, inspectorIsQuotaRefreshEvent);
    assert.equal(isInboxRefreshEvent, inboxIsInboxRefreshEvent);
  });

  it('厂商池判据是白名单不是前缀：quota 族新增类型不会被误当成冻结/解冻', () => {
    assert.equal(isQuotaRefreshEvent('notification.quota.frozen'), true);
    assert.equal(isQuotaRefreshEvent('notification.quota.unfrozen'), true);
    assert.equal(isQuotaRefreshEvent('notification.quota.future_kind'), false);
  });

  it('收件箱判据认开放前缀：将来新增的通知类型零成本触发重拉', () => {
    assert.equal(isInboxRefreshEvent('notification.future.whatever'), true);
    assert.equal(isInboxRefreshEvent('notificationx.task.blocked'), false);
  });
});

/**
 * useApiGet 的去抖判据（hooks.ts 只负责按它排 setTimeout）。
 *
 * 这条判据的存在理由是"换对象"与"同一对象重拉"要走两条路：后者压窗口合并
 * 事件突发，前者一秒都不能等——用户点了新对象正盯着白屏。收口前只按
 * `version === 0` 分叉，于是换了 path 但 version 非 0 时白等 400ms。
 */
describe('useApiGet 去抖判据', () => {
  const path = '/api/tasks/t1';

  it('首挂立刻发：prev 为空 / version 为 0 都不压窗口', () => {
    assert.equal(shouldDebounceFetch(null, path, 0), false);
    assert.equal(shouldDebounceFetch(null, path, 7), false);
    assert.equal(shouldDebounceFetch({ path, version: 3 }, path, 0), false);
  });

  it('换了对象立刻发——即便 version 非 0（收口前就是在这里白等一个窗口）', () => {
    assert.equal(shouldDebounceFetch({ path: '/api/tasks/t0', version: 5 }, path, 5), false);
    assert.equal(shouldDebounceFetch({ path: '/api/tasks/t0', version: 5 }, path, 6), false);
  });

  it('同一路径、version 跳了＝事件驱动重拉，压窗口合并突发', () => {
    assert.equal(shouldDebounceFetch({ path, version: 1 }, path, 2), true);
    // 突发里每一跳都判定为重拉，窗口才会被持续顶到最后一跳（尾沿去抖）
    assert.equal(shouldDebounceFetch({ path, version: 2 }, path, 3), true);
  });

  it('同一 (path, version) 重入不压窗口——那是 StrictMode 的双挂，不是突发', () => {
    // version 单调递增，正常重拉撞不出相同值；撞上了只可能是 mount→cleanup→mount
    assert.equal(shouldDebounceFetch({ path, version: 4 }, path, 4), false);
  });
});

// ---------------------------------------------------------------------------
// 活动区刷新判据（总览「最近活动」与「活动」标签页必须同一个说法）
// ---------------------------------------------------------------------------

describe('项目活动区刷新判据', () => {
  /**
   * 主脑实机坐实过的缺陷：总览「最近活动」跟着 isProjectDetailRefreshEvent 刷新，
   * 于是 observer.plan.parsed 到达时不刷（内核已有 4 条项目事件，面板仍显示 3 条），
   * 而「活动」标签页用 events.length 刷得正常。判据必须是同一个。
   */
  const ONLY_ACTIVITY_EVENTS = [
    { type: 'observer.plan.parsed' },
    { type: 'space.member.added' },
    { type: 'team.channel.message' },
    { type: 'approval.request.decided' },
    { type: 'notification.approval.requested' },
  ];

  it('订阅已按 projectId 过滤：落进来的每一条都算活动', () => {
    assert.equal(projectActivityVersion(ONLY_ACTIVITY_EVENTS), ONLY_ACTIVITY_EVENTS.length);
    assert.equal(projectActivityVersion([]), 0);
  });

  it('这几族事件项目详情判据一条都不认——所以活动区不能跟着详情判据走', () => {
    for (const event of ONLY_ACTIVITY_EVENTS) {
      assert.equal(isProjectDetailRefreshEvent(event.type), false, event.type);
    }
    // 但它们必须让活动版本号前进（否则活动区陈旧）
    assert.ok(projectActivityVersion(ONLY_ACTIVITY_EVENTS) > 0);
  });

  it('「活动」标签页只认团队频道消息——它是频道投影，不是事件流水（SPEC §12.2）', () => {
    assert.deepEqual(CHANNEL_ACTIVITY_TYPES, ['team.channel.message']);
    assert.equal(isChannelActivityEvent('team.channel.message'), true);
    for (const type of [
      'task.status.changed',
      'agent.tool.invoked',
      'observer.plan.parsed',
      'project.lifecycle.created',
      'team.member.added',
    ]) {
      assert.equal(isChannelActivityEvent(type), false, type);
    }
  });

  it('两个活动判据分工明确：频道版本号只被频道消息推动，总览版本号被全部事件推动', () => {
    const mixed = [
      { type: 'task.status.changed' },
      { type: 'team.channel.message' },
      { type: 'observer.plan.parsed' },
    ];
    assert.equal(channelActivityVersion(mixed), 1);
    assert.equal(projectActivityVersion(mixed), 3);
    // 一条频道消息都没有时，频道区不该被别的事件反复重拉
    assert.equal(channelActivityVersion(ONLY_ACTIVITY_EVENTS.filter((e) => e.type !== 'team.channel.message')), 0);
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

  it('拍板判据按审批**前缀** + 验收全等（加第二种审批类型不需要改这里）', () => {
    assert.equal(isDecisionNotification('notification.approval.requested'), true);
    // 将来的第二种审批：全等硬判会把它漏掉，前缀匹配认得出
    assert.equal(isDecisionNotification('notification.approval.batch_requested'), true);
    assert.equal(isDecisionNotification('notification.task.review_required'), true);
    assert.equal(isDecisionNotification('notification.task.blocked'), false);
    assert.equal(isDecisionNotification('notification.quota.frozen'), false);
    assert.equal(isDecisionNotification('approval.request.decided'), false);
  });

  it('第二种审批类型照样进 decisions（不会掉进 exceptions/rest）', () => {
    const split = splitInboxItems<FakeItem>([
      { type: 'notification.approval.batch_requested', severity: 'warn' },
    ]);
    assert.equal(split.decisions.length, 1);
    assert.equal(split.exceptions.length, 0);
    assert.equal(split.rest.length, 0);
  });

  it('projectInboxItems 只认 projectId 严格相等（null 不冒充任何项目）', () => {
    const items = [
      { projectId: 'prj_1' },
      { projectId: null },
      { projectId: 'prj_2' },
    ];
    assert.deepEqual(projectInboxItems(items, 'prj_1'), [{ projectId: 'prj_1' }]);
  });

  it('severity 映射：error→danger，warn→warn，认不出只是不加色（neutral）', () => {
    assert.equal(severityTone('error'), 'danger');
    assert.equal(severityTone('warn'), 'warn');
    assert.equal(severityTone('info'), 'neutral');
    assert.equal(severityTone('whatever'), 'neutral');
  });

  it('severity 文案键：三档各有键；**认不出返回 null**（调用侧原样直显，不猜成「提示」）', () => {
    for (const severity of ['info', 'warn', 'error']) {
      const key = severityMessageKey(severity);
      assert.notEqual(key, null, `${severity} 应有文案键`);
      const text = t(key!);
      assert.equal(typeof text, 'string');
      assert.ok(text.length > 0);
    }
    // 与同文件 asTaskStatus/asAgentState/asProjectStatus/asDagMark 同一条纪律：
    // 内核将来加一档 severity（比如 fatal），这里绝不能把它显示成最轻的「提示」
    assert.equal(severityMessageKey('fatal'), null);
    assert.equal(severityMessageKey('unknown'), null);
    assert.equal(severityMessageKey(''), null);
  });
});

// ---------------------------------------------------------------------------
// 取数失败与截断：不许把"没拿到"显示成"一切正常"，不许把窗口冒充全集
// ---------------------------------------------------------------------------

describe('异常区空态判定', () => {
  const ALL_ZERO = {
    inboxExceptions: 0,
    errorAgents: 0,
    frozenPools: 0,
    blockedTasks: 0,
  };

  it('四路全部到齐且全为 0 才算"一切正常"', () => {
    assert.equal(exceptionsAreaEmpty(ALL_ZERO), true);
  });

  it('任一路还没拿到（加载中**或拉失败**）就不许说"一切正常"', () => {
    for (const lane of ['inboxExceptions', 'errorAgents', 'frozenPools', 'blockedTasks'] as const) {
      assert.equal(exceptionsAreaEmpty({ ...ALL_ZERO, [lane]: null }), false, lane);
    }
  });

  it('任一路有内容就不是空态', () => {
    for (const lane of ['inboxExceptions', 'errorAgents', 'frozenPools', 'blockedTasks'] as const) {
      assert.equal(exceptionsAreaEmpty({ ...ALL_ZERO, [lane]: 1 }), false, lane);
    }
  });
});

describe('多来源错误合并', () => {
  it('第一条非空即展示；全空返回 null（null/undefined/空串都算没有）', () => {
    assert.equal(firstErrorMessage([null, undefined, 'inbox 炸了', '池子也炸了']), 'inbox 炸了');
    assert.equal(firstErrorMessage([null, undefined, '']), null);
    assert.equal(firstErrorMessage([]), null);
    // 收口前异常区只透传 errorAgents.error，inbox/pools/status 的错误全被吞
    assert.equal(firstErrorMessage([undefined, undefined, undefined, 'status 炸了']), 'status 炸了');
  });
});

describe('清单"没列全"的判定', () => {
  it('响应带投影总数时：窗口条数 < 总数即没列全', () => {
    assert.equal(isWindowTruncated(100, 137), true);
    assert.equal(isWindowTruncated(137, 137), false);
    assert.equal(isWindowTruncated(0, 0), false);
  });

  it('响应不带总数时：拿到的条数顶到 limit 即可能没列全', () => {
    // /api/projects 的 count 是 projects.length（截断**之后**），拿它当总数就是说谎
    assert.equal(isLimitReached(200, 200), true);
    assert.equal(isLimitReached(199, 200), false);
    assert.equal(isLimitReached(0, 200), false);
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

// ---------------------------------------------------------------------------
// 3C：工作台「执行中」泳道（两态合并 + 执行者 join）
// ---------------------------------------------------------------------------

describe('执行中泳道的两态合并', () => {
  it('两个状态都是状态机的合法取值（GUI 不自造状态字符串）', () => {
    for (const status of RUNNING_TASK_STATUSES) {
      assert.ok(
        (TASK_STATUSES as readonly string[]).includes(status),
        `${status} 不在 TASK_STATUSES 里`,
      );
    }
    // REST 的 status 只收单值，泳道必须是两次请求——元组长度是这条事实的编译期哨兵
    assert.equal(RUNNING_TASK_STATUSES.length, 2);
  });

  it('取数路径逐态独立、带 desc 与 limit（status 只收单值）', () => {
    assert.equal(
      runningTasksPath('in_progress', 50),
      '/api/tasks?status=in_progress&order=desc&limit=50',
    );
    assert.equal(runningTasksPath('assigned', 1), '/api/tasks?status=assigned&order=desc&limit=1');
  });

  it('合并后按 updatedAt 降序（最近活动在前）', () => {
    const merged = mergeRunningTasks(
      [
        { id: 't1', updatedAt: '2026-08-04T10:00:00Z' },
        { id: 't2', updatedAt: '2026-08-04T08:00:00Z' },
      ],
      [
        { id: 't3', updatedAt: '2026-08-04T12:00:00Z' },
        { id: 't4', updatedAt: '2026-08-04T09:00:00Z' },
      ],
    );
    assert.deepEqual(
      merged.map((task) => task.id),
      ['t3', 't1', 't4', 't2'],
    );
  });

  it('同一条任务出现在两份结果里只算一行（两次请求之间迁了态）', () => {
    const merged = mergeRunningTasks(
      [{ id: 't1', updatedAt: '2026-08-04T10:00:00Z' }],
      [{ id: 't1', updatedAt: '2026-08-04T09:00:00Z' }],
    );
    assert.deepEqual(
      merged.map((task) => task.id),
      ['t1'],
    );
  });

  it('时间相同按 id 降序（排序稳定，不会每次重拉都换一个次序）', () => {
    const merged = mergeRunningTasks([
      { id: 'a', updatedAt: '2026-08-04T10:00:00Z' },
      { id: 'c', updatedAt: '2026-08-04T10:00:00Z' },
      { id: 'b', updatedAt: '2026-08-04T10:00:00Z' },
    ]);
    assert.deepEqual(
      merged.map((task) => task.id),
      ['c', 'b', 'a'],
    );
  });

  it('时间戳解析不了的排最后，但绝不丢行', () => {
    const merged = mergeRunningTasks([
      { id: 'bad', updatedAt: 'not-a-date' },
      { id: 'ok', updatedAt: '2026-08-04T10:00:00Z' },
    ]);
    assert.deepEqual(
      merged.map((task) => task.id),
      ['ok', 'bad'],
    );
  });

  it('空输入不炸', () => {
    assert.deepEqual(mergeRunningTasks([], []), []);
  });
});

describe('执行者 join（TaskRecord 只有 assigneeAgentId）', () => {
  const agents = [
    { id: 'agent-1', name: 'Alice', vendor: 'claude-code' },
    { id: 'agent-2', name: 'Bob', vendor: 'codex' },
  ];
  const index = agentIndex(agents);

  it('join 得到时给名字与厂商', () => {
    assert.deepEqual(resolveAssignee(index, 'agent-2'), { name: 'Bob', vendor: 'codex' });
  });

  it('join 不到时显示 id 兜底（不显示空——空会被读成"这活没人接"）', () => {
    assert.deepEqual(resolveAssignee(index, 'agent-404'), { name: 'agent-404', vendor: null });
  });

  it('名册整个拉失败（索引为空）时每一行都落到 id 兜底', () => {
    const empty = agentIndex<{ id: string; name: string; vendor: string }>([]);
    assert.deepEqual(resolveAssignee(empty, 'agent-1'), { name: 'agent-1', vendor: null });
  });

  it('真的没指派返回 null（与 join 不到是两件事）', () => {
    assert.equal(resolveAssignee(index, null), null);
  });
});

// ---------------------------------------------------------------------------
// 3C：归档只读判定
// ---------------------------------------------------------------------------

describe('项目归档判定', () => {
  it('只有 archived 算归档；其余状态一律不算', () => {
    assert.equal(isProjectArchived('archived'), true);
    for (const status of PROJECT_STATUSES.filter((s) => s !== 'archived')) {
      assert.equal(isProjectArchived(status), false, status);
    }
  });

  it('认不出的线上值不算归档（不猜）', () => {
    assert.equal(isProjectArchived('nope'), false);
    assert.equal(isProjectArchived(''), false);
  });
});

// ---------------------------------------------------------------------------
// 3C：组织拓扑（Manager / Leader / Worker 三层）
// ---------------------------------------------------------------------------

describe('Manager 缺位判定', () => {
  it('404 是"未创建"这条正常分支，不是取数故障', () => {
    assert.equal(isManagerMissing({ code: 'not_found' }), true);
  });

  it('别的错误仍然是错误（不许一律吞成"未创建"）', () => {
    assert.equal(isManagerMissing({ code: 'internal' }), false);
    assert.equal(isManagerMissing({ code: 'unauthorized' }), false);
    assert.equal(isManagerMissing(null), false);
    assert.equal(isManagerMissing(undefined), false);
  });
});

describe('团队组织拓扑分层', () => {
  const agent = (
    id: string,
    role: string,
    teamId: string | null,
    state = 'active',
  ): { id: string; name: string; role: string; teamId: string | null; state: string } => ({
    id,
    name: id,
    role,
    teamId,
    state,
  });

  it('组内按 role 分成 Leader / Worker 两层', () => {
    const groups = teamTopology([
      agent('w1', 'worker', 'alpha'),
      agent('l1', 'leader', 'alpha'),
      agent('w2', 'worker', 'alpha'),
    ]);
    assert.equal(groups.length, 1);
    assert.deepEqual(groups[0]!.leaders.map((a) => a.id), ['l1']);
    assert.deepEqual(groups[0]!.workers.map((a) => a.id), ['w1', 'w2']);
    assert.deepEqual(groups[0]!.otherRoles, []);
  });

  it('没有 Leader 的团队照样成组（视图层据此说"还没有 Leader"）', () => {
    const groups = teamTopology([agent('w1', 'worker', 'alpha')]);
    assert.deepEqual(groups[0]!.leaders, []);
    assert.equal(groups[0]!.workers.length, 1);
  });

  it('未归队的成员单独一组且垫底（teamId 为 null）', () => {
    const groups = teamTopology([
      agent('loose', 'worker', null),
      agent('l1', 'leader', 'alpha'),
    ]);
    assert.deepEqual(groups.map((g) => g.teamId), ['alpha', null]);
    assert.deepEqual(groups[1]!.workers.map((a) => a.id), ['loose']);
  });

  it('role 认不出的成员按 role 值单列，不塞进 Worker 层', () => {
    const groups = teamTopology([
      agent('m1', 'manager', 'alpha'),
      agent('x1', 'reviewer', 'alpha'),
      agent('w1', 'worker', 'alpha'),
    ]);
    assert.deepEqual(groups[0]!.workers.map((a) => a.id), ['w1']);
    assert.deepEqual(
      groups[0]!.otherRoles.map((bucket) => bucket.role),
      ['manager', 'reviewer'],
    );
  });

  it('层内排序沿用 sortAgentsForWork：active 在前，error 排在 disabled 前', () => {
    const groups = teamTopology([
      agent('d', 'worker', 'alpha', 'disabled'),
      agent('e', 'worker', 'alpha', 'error'),
      agent('a', 'worker', 'alpha', 'active'),
      agent('s', 'worker', 'alpha', 'sleeping'),
    ]);
    assert.deepEqual(groups[0]!.workers.map((a) => a.id), ['a', 's', 'e', 'd']);
  });

  it('一个 Agent 都没有时不产生任何组（空项目）', () => {
    assert.deepEqual(teamTopology([]), []);
  });

  it('每个成员恰好出现一次（三层加起来不丢不重）', () => {
    const input = [
      agent('l1', 'leader', 'alpha'),
      agent('w1', 'worker', 'alpha'),
      agent('m1', 'manager', 'beta'),
      agent('loose', 'worker', null),
    ];
    const seen = teamTopology(input).flatMap((group) => [
      ...group.leaders,
      ...group.workers,
      ...group.otherRoles.flatMap((bucket) => bucket.agents),
    ]);
    assert.deepEqual(
      seen.map((a) => a.id).sort(),
      input.map((a) => a.id).sort(),
    );
  });

  it('内核三个角色里，leader/worker 是拓扑显式认得的两个（manager 走单例端点）', () => {
    assert.deepEqual([...AGENT_ROLES], ['manager', 'leader', 'worker']);
  });
});
