import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { KernelEvent } from '../../src/kernel/events/types.js';
import {
  worktreeLedger,
  type WorktreeLedgerRow,
} from '../../gui/src/inspector/worktree-ledger.js';
import {
  QUOTA_EVENT_TYPES,
  QUOTA_SUBSCRIPTION_ID,
  inspectorSubscriptionId,
  isMembersRefreshEvent,
  isQuotaRefreshEvent,
  memberSource,
  refreshVersion,
  taskSpaceDetailPath,
} from '../../gui/src/inspector/inspector-logic.js';
import { isTaskDetailRefreshEvent } from '../../gui/src/store/task-refresh.js';
import { errorText } from '../../gui/src/api/error-text.js';

/** 造一条最小合法 KernelEvent（taskId 默认 tsk_1）。 */
function evt(
  seq: number,
  type: string,
  payload: Record<string, unknown> = {},
  overrides: Partial<KernelEvent> = {},
): KernelEvent {
  return {
    seq,
    id: `evt_${seq}`,
    ts: new Date(1_722_556_800_000 + seq * 1000).toISOString(),
    type,
    actor: 'kernel',
    teamId: null,
    projectId: null,
    taskId: 'tsk_1',
    conversationId: null,
    agentId: null,
    payload,
    idempotencyKey: null,
    ...overrides,
  };
}

/** created 事件：payload.worktrees[]（一条事件天然可带多仓，tasks/service.ts:2047）。 */
function created(seq: number, repos: Array<Partial<Record<string, unknown>> & { repoName: string }>): KernelEvent {
  return evt(seq, 'task.worktree.created', {
    worktrees: repos.map((repo) => ({
      repoPath: `D:/repos/${repo.repoName}`,
      worktreePath: `D:/wt/tsk_1/${repo.repoName}`,
      branch: 'coagent/task/tsk_1',
      base: 'main',
      baseCommit: 'abc123',
      reused: false,
      ...repo,
    })),
  });
}

function rowOf(rows: WorktreeLedgerRow[], repoName: string): WorktreeLedgerRow {
  const row = rows.find((candidate) => candidate.repoName === repoName);
  assert.ok(row !== undefined, `台账里应有 ${repoName} 一行`);
  return row;
}

/**
 * worktree 台账还原器——判决表锁不变量：三种清理结局（真删 / 降级保留 / 失败）
 * 含义完全不同，cleanup_failed 是非终态，多仓并存，乱序容错。
 * worktree 台账没有 REST 面（16-api-surface.md §1.2 登记的现状），
 * 事件还原是 GUI 唯一的取数路径，规则错了就是台账在说谎。
 */
describe('检查器 worktree 台账还原（纯函数判决表）', () => {
  it('created → active，登记 branch / worktreePath / reused', () => {
    const rows = worktreeLedger([created(1, [{ repoName: 'core' }])]);
    assert.equal(rows.length, 1);
    const row = rowOf(rows, 'core');
    assert.equal(row.state, 'active');
    assert.equal(row.branch, 'coagent/task/tsk_1');
    assert.equal(row.worktreePath, 'D:/wt/tsk_1/core');
    assert.equal(row.reused, false);
    assert.equal(row.taskId, 'tsk_1');
  });

  it('created 一条事件多仓 → 逐仓一行（列表设计不写死单仓）', () => {
    const rows = worktreeLedger([created(1, [{ repoName: 'core' }, { repoName: 'docs' }])]);
    assert.equal(rows.length, 2);
    assert.equal(rowOf(rows, 'core').state, 'active');
    assert.equal(rowOf(rows, 'docs').state, 'active');
  });

  it('cleaned removed=true（delete 档）→ removed', () => {
    const rows = worktreeLedger([
      created(1, [{ repoName: 'core' }]),
      evt(2, 'task.worktree.cleaned', {
        trigger: 'accept',
        repoName: 'core',
        worktreePath: 'D:/wt/tsk_1/core',
        branch: 'coagent/task/tsk_1',
        policy: 'delete',
        removed: true,
        archivePath: null,
        downgraded: false,
        downgradeReason: null,
        headCommit: 'def456',
      }),
    ]);
    const row = rowOf(rows, 'core');
    assert.equal(row.state, 'removed');
    assert.equal(row.policy, 'delete');
    assert.equal(row.downgradeReason, null);
  });

  it('cleaned removed=true 且 policy=archive → archived，记归档落点', () => {
    const rows = worktreeLedger([
      created(1, [{ repoName: 'core' }]),
      evt(2, 'task.worktree.cleaned', {
        trigger: 'accept',
        repoName: 'core',
        worktreePath: 'D:/wt/tsk_1/core',
        policy: 'archive',
        removed: true,
        archivePath: 'D:/tasks/tsk_1/deliverables/worktree-archive/core',
        downgraded: false,
        downgradeReason: null,
      }),
    ]);
    const row = rowOf(rows, 'core');
    assert.equal(row.state, 'archived');
    assert.equal(row.archivePath, 'D:/tasks/tsk_1/deliverables/worktree-archive/core');
  });

  it('cleaned downgraded=true → kept + 降级原因（不许说成"已清理"）', () => {
    const rows = worktreeLedger([
      created(1, [{ repoName: 'core' }]),
      evt(2, 'task.worktree.cleaned', {
        trigger: 'accept',
        repoName: 'core',
        policy: 'keep',
        removed: false,
        downgraded: true,
        downgradeReason: '工作区不干净，delete 自动降级为 keep：M src/a.ts',
        archivePath: null,
      }),
    ]);
    const row = rowOf(rows, 'core');
    assert.equal(row.state, 'kept');
    assert.equal(row.downgradeReason, '工作区不干净，delete 自动降级为 keep：M src/a.ts');
  });

  it('cleaned removed=false 且未降级（显式 keep 档）→ kept，无降级原因', () => {
    const rows = worktreeLedger([
      created(1, [{ repoName: 'core' }]),
      evt(2, 'task.worktree.cleaned', {
        trigger: 'cancel',
        repoName: 'core',
        policy: 'keep',
        removed: false,
        downgraded: false,
        downgradeReason: null,
        archivePath: null,
      }),
    ]);
    const row = rowOf(rows, 'core');
    assert.equal(row.state, 'kept');
    assert.equal(row.downgradeReason, null);
  });

  it('cleanup_failed → cleanup_failed + 错误；后续 cleaned 可翻转（非终态）', () => {
    const base = [
      created(1, [{ repoName: 'core' }]),
      evt(2, 'task.worktree.cleanup_failed', {
        trigger: 'accept',
        repoName: 'core',
        worktreePath: 'D:/wt/tsk_1/core',
        policy: 'delete',
        error: 'EBUSY: 目录被占用',
      }),
    ];
    const failed = rowOf(worktreeLedger(base), 'core');
    assert.equal(failed.state, 'cleanup_failed');
    assert.equal(failed.cleanupError, 'EBUSY: 目录被占用');

    // 台账语义（worktrees/types.ts）：cleanup_failed 不是终态，下次 cleanup 接着清
    const flipped = rowOf(
      worktreeLedger([
        ...base,
        evt(3, 'task.worktree.cleaned', {
          trigger: 'accept',
          repoName: 'core',
          policy: 'delete',
          removed: true,
          downgraded: false,
          downgradeReason: null,
          archivePath: null,
        }),
      ]),
      'core',
    );
    assert.equal(flipped.state, 'removed');
    assert.equal(flipped.cleanupError, null, '翻转后失败原因要清空');
  });

  it('submit 时 downgraded 事件 → 现场仍 active，但记降级原因与 keep 档', () => {
    const rows = worktreeLedger([
      created(1, [{ repoName: 'core' }]),
      evt(2, 'task.worktree.downgraded', {
        repoName: 'core',
        worktreePath: 'D:/wt/tsk_1/core',
        detail: 'M src/dirty.ts',
        previousPolicy: 'delete',
        downgradedTo: 'keep',
        reason: 'submit_task 时工作区不干净，清理档自动降级为 keep：M src/dirty.ts',
      }),
    ]);
    const row = rowOf(rows, 'core');
    assert.equal(row.state, 'active', 'submit 降档不改现场状态');
    assert.equal(row.policy, 'keep');
    assert.equal(row.downgradeReason, 'M src/dirty.ts');
  });

  it('handoff_unhealthy → 状态不变，problems 如实记录', () => {
    const rows = worktreeLedger([
      created(1, [{ repoName: 'core' }]),
      evt(2, 'task.worktree.handoff_unhealthy', {
        repoName: 'core',
        worktreePath: 'D:/wt/tsk_1/core',
        branch: 'coagent/task/tsk_1',
        problems: ['worktree 目录不存在', '任务分支缺失'],
      }),
    ]);
    const row = rowOf(rows, 'core');
    assert.equal(row.state, 'active');
    assert.deepEqual(row.problems, ['worktree 目录不存在', '任务分支缺失']);
  });

  it('多仓并存：一仓清理不影响另一仓', () => {
    const rows = worktreeLedger([
      created(1, [{ repoName: 'core' }, { repoName: 'docs' }]),
      evt(2, 'task.worktree.cleaned', {
        trigger: 'accept',
        repoName: 'core',
        policy: 'delete',
        removed: true,
        downgraded: false,
        downgradeReason: null,
        archivePath: null,
      }),
    ]);
    assert.equal(rowOf(rows, 'core').state, 'removed');
    assert.equal(rowOf(rows, 'docs').state, 'active');
  });

  it('乱序容错：按 seq 排序后折叠，与顺序投喂结果一致', () => {
    const ordered = [
      created(1, [{ repoName: 'core' }]),
      evt(2, 'task.worktree.cleanup_failed', {
        trigger: 'accept',
        repoName: 'core',
        policy: 'delete',
        error: 'EBUSY',
      }),
      evt(3, 'task.worktree.cleaned', {
        trigger: 'accept',
        repoName: 'core',
        policy: 'delete',
        removed: true,
        downgraded: false,
        downgradeReason: null,
        archivePath: null,
      }),
    ];
    const shuffled = [ordered[2]!, ordered[0]!, ordered[1]!];
    assert.deepEqual(worktreeLedger(shuffled), worktreeLedger(ordered));
    assert.equal(rowOf(worktreeLedger(shuffled), 'core').state, 'removed');
  });

  it('回炉重建（cleaned 后再 created）→ 回 active，上一轮残留清空', () => {
    const rows = worktreeLedger([
      created(1, [{ repoName: 'core' }]),
      evt(2, 'task.worktree.cleanup_failed', {
        trigger: 'cancel',
        repoName: 'core',
        policy: 'delete',
        error: 'EBUSY',
      }),
      created(3, [{ repoName: 'core', reused: true }]),
    ]);
    const row = rowOf(rows, 'core');
    assert.equal(row.state, 'active');
    assert.equal(row.cleanupError, null);
    assert.equal(row.reused, true);
  });

  it('创建窗口之外的 cleaned（无 created 前置）也立行——补收不全时不吞事实', () => {
    const rows = worktreeLedger([
      evt(5, 'task.worktree.cleaned', {
        trigger: 'accept',
        repoName: 'core',
        worktreePath: 'D:/wt/tsk_1/core',
        policy: 'keep',
        removed: false,
        downgraded: false,
        downgradeReason: null,
        archivePath: null,
      }),
    ]);
    const row = rowOf(rows, 'core');
    assert.equal(row.state, 'kept');
    assert.equal(row.worktreePath, 'D:/wt/tsk_1/core');
  });

  it('非 worktree 事件与未知子类型：跳过不抛、不立行（渲染路径不许白屏，也不编造现场）', () => {
    const rows = worktreeLedger([
      evt(1, 'task.status.changed', { from: 'assigned', to: 'in_progress' }),
      evt(2, 'task.worktree.someday_new_thing', { repoName: 'core' }),
      evt(3, 'task.thread.message', { kind: 'human' }),
    ]);
    assert.deepEqual(rows, []);
  });

  it('空事件流 → 空台账（组件据此显示"本任务无 worktree"）', () => {
    assert.deepEqual(worktreeLedger([]), []);
  });
});

describe('检查器纯逻辑（订阅装配 / 刷新判据 / 成员来源）', () => {
  it('订阅 id 与端点路径', () => {
    assert.equal(inspectorSubscriptionId('tsk_9'), 'inspector:task:tsk_9');
    assert.equal(QUOTA_SUBSCRIPTION_ID, 'inspector:quota');
    // /api/spaces/:ref 接受 task:tsk_… 的 subject 引用（space-routes.ts:106-121）
    assert.equal(taskSpaceDetailPath('tsk_9'), '/api/spaces/task%3Atsk_9');
  });

  it('状态区刷新判据（共享判据 store/task-refresh）：status.changed / result.submitted / lifecycle 族命中，其余不命中', () => {
    assert.equal(isTaskDetailRefreshEvent('task.status.changed'), true);
    assert.equal(isTaskDetailRefreshEvent('task.result.submitted'), true);
    assert.equal(isTaskDetailRefreshEvent('task.lifecycle.reassigned'), true);
    assert.equal(isTaskDetailRefreshEvent('task.lifecycle.cancelled'), true);
    assert.equal(isTaskDetailRefreshEvent('task.thread.message'), false);
    assert.equal(isTaskDetailRefreshEvent('task.worktree.cleaned'), false);
    assert.equal(isTaskDetailRefreshEvent('agent.tool.invoked'), false);
  });

  it('参与者区刷新判据：space.member.* 与 space.lifecycle.created 命中', () => {
    assert.equal(isMembersRefreshEvent('space.member.added'), true);
    assert.equal(isMembersRefreshEvent('space.member.removed'), true);
    assert.equal(isMembersRefreshEvent('space.member.replacement_rolled_back'), true);
    assert.equal(isMembersRefreshEvent('space.lifecycle.created'), true);
    assert.equal(isMembersRefreshEvent('space.status.changed'), false);
    assert.equal(isMembersRefreshEvent('task.status.changed'), false);
  });

  it('厂商池刷新判据：只认 notification.quota.frozen / unfrozen', () => {
    assert.deepEqual(
      [...QUOTA_EVENT_TYPES],
      ['notification.quota.frozen', 'notification.quota.unfrozen'],
    );
    assert.equal(isQuotaRefreshEvent('notification.quota.frozen'), true);
    assert.equal(isQuotaRefreshEvent('notification.quota.unfrozen'), true);
    assert.equal(isQuotaRefreshEvent('agent.quota.limited'), false, 'quota.limited 不等于耗尽');
    assert.equal(isQuotaRefreshEvent('notification.task.blocked'), false);
  });

  it('memberSource 判决表：kernel / human / agent:<id> / 认不出如实透传', () => {
    assert.deepEqual(memberSource('kernel'), { kind: 'kernel' });
    assert.deepEqual(memberSource('human'), { kind: 'human' });
    assert.deepEqual(memberSource('agent:agt_7'), { kind: 'agent', agentId: 'agt_7' });
    // 认不出不许猜成 kernel——猜错的审计标注比没有更糟
    assert.deepEqual(memberSource('worker:agt_7'), { kind: 'unknown', raw: 'worker:agt_7' });
    assert.deepEqual(memberSource('agent:'), { kind: 'unknown', raw: 'agent:' });
  });

  it('refreshVersion：只数命中判据的事件', () => {
    const events = [
      evt(1, 'task.status.changed'),
      evt(2, 'task.thread.message'),
      evt(3, 'task.lifecycle.paused'),
      evt(4, 'space.member.added'),
    ];
    assert.equal(refreshVersion(events, isTaskDetailRefreshEvent), 2);
    assert.equal(refreshVersion(events, isMembersRefreshEvent), 1);
    assert.equal(refreshVersion([], isTaskDetailRefreshEvent), 0);
  });

  it('errorText（共享 helper api/error-text）：结构化错误取 message，Error 取 message，其余 String()', () => {
    assert.equal(
      errorText({ code: 'not_found', message: '找不到任务' }),
      '找不到任务',
    );
    assert.equal(errorText(new Error('网络断了')), '网络断了');
    assert.equal(errorText('boom'), 'boom');
  });
});
