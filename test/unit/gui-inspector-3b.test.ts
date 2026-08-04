import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  agentStateView,
  asSpaceStatus,
  conversationDetailPath,
  conversationLinkRows,
  conversationLinkTarget,
  conversationSpaceDetailPath,
  conversationSubscriptionId,
  isConversationRefreshEvent,
  isProjectRefreshEvent,
  isTeamRefreshEvent,
  joinAgent,
  projectDetailPath,
  projectStatusView,
  projectSubscriptionId,
  spaceStatusView,
  taskCountRows,
  taskCountTotal,
  teamDetailPath,
  teamRepoRows,
  teamSlotRows,
  teamSubscriptionId,
  type AgentProfile,
} from '../../gui/src/inspector/inspector-logic.js';
import { TASK_STATUSES } from '../../src/kernel/tasks/state-machine.js';

/**
 * 3B 三个检查器（会话 / 频道 / 项目）的纯规则（28 号票三档）：
 * 刷新判据、端点路径、Agent join、taskCountByStatus 的缺键与求和、links 映射、
 * repos 的 exists 判定。
 */

// ---------------------------------------------------------------------------
// 刷新判据
// ---------------------------------------------------------------------------

describe('会话刷新判据（isConversationRefreshEvent）', () => {
  it('命中 conversation.* 与 space.*（线程状态与成员都靠后者）', () => {
    for (const type of [
      'conversation.thread.message',
      'conversation.lifecycle.created',
      'conversation.lifecycle.task_materialized',
      'space.member.added',
      'space.member.removed',
      'space.status.changed',
      'space.lifecycle.created',
    ]) {
      assert.equal(isConversationRefreshEvent(type), true, `${type} 应触发重拉`);
    }
  });

  it('不命中与会话本体无关的高频事件', () => {
    for (const type of [
      'agent.tool.result',
      'agent.message.sent',
      'task.status.changed',
      'team.channel.message',
      'notification.quota.frozen',
      'project.status.changed',
    ]) {
      assert.equal(isConversationRefreshEvent(type), false, `${type} 不应触发重拉`);
    }
  });

  it('前缀判据不误伤同名开头的别域事件', () => {
    assert.equal(isConversationRefreshEvent('spaces.member.added'), false);
    assert.equal(isConversationRefreshEvent('conversations.thread.message'), false);
  });
});

describe('团队刷新判据（isTeamRefreshEvent）', () => {
  it('命中 team.*（编制本身）与 agent.lifecycle.*（成员位上有没有活人）', () => {
    for (const type of [
      'team.asset.created',
      'team.member.added',
      'team.member.removed',
      'team.member.instantiated',
      'team.channel.message',
      'agent.lifecycle.created',
      'agent.lifecycle.state_changed',
    ]) {
      assert.equal(isTeamRefreshEvent(type), true, `${type} 应触发重拉`);
    }
  });

  it('不命中 Agent 的高频进程/工具流（那些不改变编制）', () => {
    for (const type of ['agent.tool.result', 'agent.message.sent', 'agent.process.spawned']) {
      assert.equal(isTeamRefreshEvent(type), false, `${type} 不应触发重拉`);
    }
  });
});

describe('项目刷新判据（isProjectRefreshEvent）', () => {
  it('命中 project.* 与 task.status.changed（计数直接跟着后者变）', () => {
    for (const type of [
      'project.lifecycle.created',
      'project.status.changed',
      'project.lifecycle.leader_changed',
      'project.lifecycle.task_attached',
      'task.status.changed',
    ]) {
      assert.equal(isProjectRefreshEvent(type), true, `${type} 应触发重拉`);
    }
  });

  it('刻意窄：任务的其余事件与 Agent 高频流不触发重拉', () => {
    for (const type of [
      'task.lifecycle.created',
      'task.result.submitted',
      'task.worktree.created',
      'agent.tool.result',
      'agent.message.sent',
    ]) {
      assert.equal(isProjectRefreshEvent(type), false, `${type} 不应触发重拉`);
    }
  });
});

// ---------------------------------------------------------------------------
// 端点路径与订阅 id
// ---------------------------------------------------------------------------

describe('端点路径构造', () => {
  it('会话详情', () => {
    assert.equal(conversationDetailPath('cnv_a1'), '/api/conversations/cnv_a1');
  });

  it('会话的协作空间：ref 必须带 conversation: 前缀（冒号被百分号编码）', () => {
    assert.equal(conversationSpaceDetailPath('cnv_a1'), '/api/spaces/conversation%3Acnv_a1');
  });

  it('团队详情不带任何 query（内核 query 是空 strictObject，带参数直接 400）', () => {
    const path = teamDetailPath('core');
    assert.equal(path, '/api/teams/core');
    assert.equal(path.includes('?'), false);
  });

  it('项目详情不带任何 query（activityLimit 检查器用不上）', () => {
    const path = projectDetailPath('prj_1');
    assert.equal(path, '/api/projects/prj_1');
    assert.equal(path.includes('?'), false);
  });

  it('路径段一律编码（名字里的斜杠不许逃出这一段）', () => {
    assert.equal(teamDetailPath('a/b'), '/api/teams/a%2Fb');
    assert.equal(projectDetailPath('名 字'), `/api/projects/${encodeURIComponent('名 字')}`);
    assert.equal(conversationDetailPath('c d'), '/api/conversations/c%20d');
  });

  it('三个订阅 id 各自命名空间，互不撞车', () => {
    const ids = [
      conversationSubscriptionId('x'),
      teamSubscriptionId('x'),
      projectSubscriptionId('x'),
    ];
    assert.deepEqual(ids, ['inspector:conversation:x', 'inspector:team:x', 'inspector:project:x']);
    assert.equal(new Set(ids).size, 3);
  });
});

// ---------------------------------------------------------------------------
// Agent join
// ---------------------------------------------------------------------------

describe('Agent 画像 join（joinAgent）', () => {
  const agents = new Map<string, AgentProfile>([
    ['agt_1', { id: 'agt_1', name: '前端狗', state: 'active' }],
  ]);

  it('找得到：给名字与状态', () => {
    assert.deepEqual(joinAgent(agents, 'agt_1'), {
      id: 'agt_1',
      name: '前端狗',
      state: 'active',
      found: true,
    });
  });

  it('清单里没有这个 id：落回 id、状态 null，不编名字', () => {
    assert.deepEqual(joinAgent(agents, 'agt_gone'), {
      id: 'agt_gone',
      name: 'agt_gone',
      state: null,
      found: false,
    });
  });

  it('清单还没到（null）：同样落回 id 而不是空白', () => {
    assert.deepEqual(joinAgent(null, 'agt_1'), {
      id: 'agt_1',
      name: 'agt_1',
      state: null,
      found: false,
    });
  });
});

// ---------------------------------------------------------------------------
// 枚举展示投影（键与色调引现成的；这里只钉"认不出怎么办"）
// ---------------------------------------------------------------------------

describe('枚举展示投影', () => {
  it('空间状态：active/frozen 认得出，色调复用 spaces-logic', () => {
    assert.equal(asSpaceStatus('active'), 'active');
    assert.equal(asSpaceStatus('frozen'), 'frozen');
    assert.equal(asSpaceStatus('closed'), null);

    const active = spaceStatusView('active');
    assert.equal(active.labelKey, 'spaces.status.active');
    assert.equal(active.tone, 'ok');

    const frozen = spaceStatusView('frozen');
    assert.equal(frozen.labelKey, 'spaces.status.frozen');
    assert.equal(frozen.tone, 'warn');
  });

  it('认不出的空间状态：labelKey 为 null、原文留在 raw（视图直显，不猜标签）', () => {
    const unknown = spaceStatusView('closed');
    assert.deepEqual(unknown, { labelKey: null, raw: 'closed', tone: 'neutral' });
  });

  it('项目状态：五态各给键与色调，认不出退回原文', () => {
    const active = projectStatusView('active');
    assert.equal(active.labelKey, 'dashboard.projectStatus.active');
    assert.equal(active.tone, 'accent');
    assert.equal(projectStatusView('archived').labelKey, 'dashboard.projectStatus.archived');
    assert.deepEqual(projectStatusView('zombie'), {
      labelKey: null,
      raw: 'zombie',
      tone: 'neutral',
    });
  });

  it('Agent 状态：认得出给 dashboard 的键，认不出退回原文', () => {
    assert.equal(agentStateView('active').labelKey, 'dashboard.agentState.active');
    assert.equal(agentStateView('error').tone, 'danger');
    assert.deepEqual(agentStateView('napping'), {
      labelKey: null,
      raw: 'napping',
      tone: 'neutral',
    });
  });
});

// ---------------------------------------------------------------------------
// 会话关联对象
// ---------------------------------------------------------------------------

describe('会话关联对象的 kind 映射', () => {
  it('四种 targetType 各自映到对应选中态（team 走 name 而不是 id）', () => {
    assert.deepEqual(conversationLinkTarget({ targetType: 'project', targetId: 'prj_1' }), {
      kind: 'project',
      id: 'prj_1',
    });
    assert.deepEqual(conversationLinkTarget({ targetType: 'task', targetId: 'tsk_1' }), {
      kind: 'task',
      id: 'tsk_1',
    });
    assert.deepEqual(conversationLinkTarget({ targetType: 'team', targetId: 'core' }), {
      kind: 'team',
      name: 'core',
    });
    assert.deepEqual(conversationLinkTarget({ targetType: 'agent', targetId: 'agt_1' }), {
      kind: 'agent',
      id: 'agt_1',
    });
  });

  it('认不出的 targetType：不可点（target 为 null），但条目仍在', () => {
    const rows = conversationLinkRows([{ targetType: 'wormhole', targetId: 'w_1' }]);
    assert.equal(rows.length, 1);
    assert.equal(rows[0]?.target, null);
    assert.equal(rows[0]?.labelKey, null);
    assert.equal(rows[0]?.targetId, 'w_1');
    assert.equal(rows[0]?.targetType, 'wormhole');
  });

  it('行序照内核给的顺序，标签键逐类登记', () => {
    const rows = conversationLinkRows([
      { targetType: 'task', targetId: 'tsk_2' },
      { targetType: 'project', targetId: 'prj_9' },
    ]);
    assert.deepEqual(
      rows.map((row) => row.labelKey),
      ['inspector.conversation.link.task', 'inspector.conversation.link.project'],
    );
    assert.deepEqual(
      rows.map((row) => row.targetId),
      ['tsk_2', 'prj_9'],
    );
  });

  it('空 links 给空行', () => {
    assert.deepEqual(conversationLinkRows([]), []);
  });
});

// ---------------------------------------------------------------------------
// 团队编制与管辖范围
// ---------------------------------------------------------------------------

describe('团队编制行（teamSlotRows）', () => {
  it('成员位是槽、instances 才是活人：无实例的位标为未实例化', () => {
    const rows = teamSlotRows([
      {
        name: 'dev',
        role: 'worker',
        vendor: 'claude',
        instances: [
          { id: 'agt_1', name: 'frontend-dev', state: 'active' },
          { id: 'agt_2', name: 'backend-dev', state: 'sleeping' },
        ],
      },
      { name: 'qa', role: 'worker', vendor: 'codex', instances: [] },
    ]);
    assert.equal(rows.length, 2);
    assert.equal(rows[0]?.instanceCount, 2);
    assert.equal(rows[0]?.instantiated, true);
    assert.equal(rows[1]?.instanceCount, 0);
    assert.equal(rows[1]?.instantiated, false);
  });

  it('instances 字段缺席（列表投影不带它）时按 0 个实例算，不炸', () => {
    const rows = teamSlotRows([{ name: 'lead', role: 'leader', vendor: 'claude' }]);
    assert.deepEqual(rows[0]?.instances, []);
    assert.equal(rows[0]?.instantiated, false);
  });

  it('成员位的名字与实例的名字是两个命名空间，逐行原样保留', () => {
    const rows = teamSlotRows([
      {
        name: 'dev',
        role: 'worker',
        vendor: 'claude',
        instances: [{ id: 'agt_1', name: 'frontend-dev', state: 'active' }],
      },
    ]);
    assert.equal(rows[0]?.name, 'dev');
    assert.equal(rows[0]?.instances[0]?.name, 'frontend-dev');
  });
});

describe('团队管辖范围（teamRepoRows）', () => {
  it('exists=true → 路径在（ok）；exists=false → 路径不在了（danger）', () => {
    const rows = teamRepoRows([
      { name: 'app', path: '/repos/app', exists: true },
      { name: 'gone', path: '/repos/gone', exists: false },
    ]);
    assert.deepEqual(rows[0], {
      name: 'app',
      path: '/repos/app',
      exists: true,
      statusKey: 'inspector.team.repoExists',
      tone: 'ok',
    });
    assert.deepEqual(rows[1], {
      name: 'gone',
      path: '/repos/gone',
      exists: false,
      statusKey: 'inspector.team.repoMissing',
      tone: 'danger',
    });
  });

  it('每一行都带 statusKey——exists 不许被省略成"没显示就是在"', () => {
    const rows = teamRepoRows([
      { name: 'a', path: '/a', exists: true },
      { name: 'b', path: '/b', exists: false },
      { name: 'c', path: '/c', exists: true },
    ]);
    assert.equal(
      rows.every((row) => row.statusKey.length > 0),
      true,
    );
  });

  it('空 repos 给空行（视图落"未声明管辖仓库"）', () => {
    assert.deepEqual(teamRepoRows([]), []);
  });
});

// ---------------------------------------------------------------------------
// 项目任务计数
// ---------------------------------------------------------------------------

describe('taskCountByStatus 的行与求和', () => {
  it('缺键按 0 读（Record 不是全键对象，直接读会拿到 undefined）', () => {
    const rows = taskCountRows({ completed: 3 });
    const byStatus = new Map(rows.map((row) => [row.status, row.count]));
    assert.equal(byStatus.get('completed'), 3);
    for (const status of TASK_STATUSES) {
      const count = byStatus.get(status);
      assert.equal(typeof count, 'number', `${status} 必须有一个数，不能是 undefined`);
      if (status !== 'completed') assert.equal(count, 0);
    }
  });

  it('行序照状态机 TASK_STATUSES，标签键复用 taskStatusMessageKey（九态映射不重抄）', () => {
    const rows = taskCountRows({});
    assert.deepEqual(
      rows.map((row) => row.status),
      [...TASK_STATUSES],
    );
    assert.deepEqual(
      rows.map((row) => row.labelKey),
      TASK_STATUSES.map((status) => `task.status.${status}`),
    );
  });

  it('认不出的状态键追加在后面且如实显示原文（labelKey 为 null）', () => {
    const rows = taskCountRows({ in_progress: 1, zombie: 2 });
    const extra = rows.find((row) => row.status === 'zombie');
    assert.equal(rows.length, TASK_STATUSES.length + 1);
    assert.equal(rows[rows.length - 1]?.status, 'zombie');
    assert.equal(extra?.labelKey, null);
    assert.equal(extra?.count, 2);
    assert.equal(extra?.tone, 'neutral');
  });

  it('总数 = 各值之和（含认不出的状态；缺键不计）', () => {
    assert.equal(taskCountTotal({}), 0);
    assert.equal(taskCountTotal({ completed: 3, in_progress: 2 }), 5);
    assert.equal(taskCountTotal({ completed: 3, zombie: 4 }), 7);
  });

  it('总数不受 tasks 数组 limit 500 影响：聚合值原样相加', () => {
    assert.equal(taskCountTotal({ completed: 480, in_progress: 120 }), 600);
  });

  it('非数字值不污染总数（线上给了 null/字符串也不出 NaN）', () => {
    const dirty = { completed: 2, broken: undefined, weird: 'x' } as unknown as Record<
      string,
      number
    >;
    assert.equal(taskCountTotal(dirty), 2);
    const row = taskCountRows(dirty).find((candidate) => candidate.status === 'broken');
    assert.equal(row?.count, 0);
  });
});
