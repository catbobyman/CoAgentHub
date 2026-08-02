import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { KernelEvent } from '../../src/kernel/events/types.js';
import {
  cardVariant,
  channelModeOf,
  isItemResolved,
  reassignOutcome,
  type CardVariant,
} from '../../gui/src/room/room-logic.js';
import { isTaskDetailRefreshEvent } from '../../gui/src/store/task-refresh.js';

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

/**
 * 事件 → 卡片变体判决表（16 号票交付物 7）。
 *
 * 守的是哪条路：
 * - 三族专属形态（P0-7）逐个锁死，worktree 三义不许合并、审批四档两两可辨、
 *   nudged / human 插话 / 打断各有其形——变体名错了组件就会拿错渲染分支；
 * - 分类只消费 classifyEvent（store 的唯一真相），这里锁的是房间层细分不回退。
 */
describe('GUI 房间卡片变体（事件 → 变体名判决表）', () => {
  it('判决表：全家族逐条', () => {
    const CASES: Array<[KernelEvent, CardVariant]> = [
      // ---- 监督事件族 ----
      [evt(1, 'task.monitor.nudged', { delivered: true }), 'supervision.monitor_nudged'],
      [evt(2, 'task.monitor.nudged', { delivered: false }), 'supervision.monitor_nudged'],
      [evt(3, 'agent.process.exited'), 'supervision.process_exited'],
      [evt(4, 'agent.process.resumed'), 'supervision.process_resumed'],
      [evt(5, 'agent.process.failed'), 'supervision.process_failed'],
      [evt(6, 'notification.task.blocked'), 'supervision.task_blocked'],
      [evt(7, 'notification.agent.failed'), 'supervision.agent_failed'],
      [evt(8, 'agent.lifecycle.reconciled'), 'supervision.reconciled'],
      // ---- worktree 清理结果族（真删 / keep / 脏降级 keep 三义分明）----
      [evt(10, 'task.worktree.created'), 'worktree.created'],
      [evt(11, 'task.worktree.cleaned', { removed: true, downgraded: false }), 'worktree.removed'],
      [
        evt(12, 'task.worktree.cleaned', { removed: false, downgraded: true, downgradeReason: '脏' }),
        'worktree.kept_downgraded',
      ],
      [evt(13, 'task.worktree.cleaned', { removed: false, downgraded: false }), 'worktree.kept'],
      [evt(14, 'task.worktree.downgraded', { detail: '工作区不干净' }), 'worktree.downgraded'],
      [evt(15, 'task.worktree.cleanup_failed', { error: 'EBUSY' }), 'worktree.cleanup_failed'],
      [evt(16, 'task.worktree.handoff_unhealthy'), 'worktree.handoff_unhealthy'],
      // ---- 人工介入生效族 ----
      [evt(20, 'task.thread.message', { kind: 'human', interrupt: false }), 'intervention.human_message'],
      [evt(21, 'task.thread.message', { kind: 'human', interrupt: true }), 'intervention.human_interrupt'],
      [evt(22, 'task.thread.message_undelivered'), 'intervention.message_undelivered'],
      [evt(23, 'agent.turn.interrupted'), 'intervention.turn_interrupted'],
      [evt(24, 'task.lifecycle.paused', { notified: true }), 'intervention.paused'],
      [evt(25, 'task.status.changed', { trigger: 'resume_task' }), 'intervention.status_changed'],
      [evt(26, 'task.lifecycle.reassigned', { notificationState: 'pending' }), 'intervention.reassigned'],
      [
        evt(27, 'task.lifecycle.reassign_notifications_completed'),
        'intervention.reassign_completed',
      ],
      [evt(28, 'task.lifecycle.reassign_rolled_back'), 'intervention.reassign_rolled_back'],
      [evt(29, 'task.lifecycle.cancelled'), 'intervention.cancelled'],
      [evt(30, 'emergency.stop.completed'), 'intervention.emergency_stop'],
      // 机器触发器不冒充人：ack 触发的 status.changed 落回 generic
      [evt(31, 'task.status.changed', { trigger: 'ack_task' }), 'generic.task'],
      // ---- 审批四档（超时是自动拒绝不是放行，但都得有自己的变体）----
      [evt(40, 'approval.request.decided', { outcome: 'approved' }), 'approval.approved'],
      [evt(41, 'approval.request.decided', { outcome: 'rejected' }), 'approval.rejected'],
      [evt(42, 'approval.request.decided', { outcome: 'timeout' }), 'approval.timeout'],
      [evt(43, 'approval.request.decided', { outcome: 'kernel_shutdown' }), 'approval.kernel_shutdown'],
      // 未知 outcome 不许猜：落回 generic
      [evt(44, 'approval.request.decided', { outcome: 'maybe' }), 'generic.approval'],
      // ---- 验收 / 审批的双投影卡 ----
      [evt(50, 'notification.task.review_required'), 'review_required'],
      [evt(51, 'notification.approval.requested'), 'approval_requested'],
      // ---- 消息卡 ----
      [evt(60, 'task.thread.message', { kind: 'inform', text: 'x' }), 'agent_message.inform'],
      [evt(61, 'task.thread.message', { kind: 'request', text: 'x' }), 'agent_message.request'],
      [evt(62, 'task.thread.message', { kind: 'escalate', text: 'x' }), 'agent_message.escalate'],
      // kind 缺失的线程消息按域兜底，不冒充任何一族
      [evt(63, 'task.thread.message', { text: 'x' }), 'generic.task'],
      [evt(64, 'team.channel.message', { text: 'x', mention: null }), 'channel.publish'],
      [evt(65, 'team.channel.message', { text: 'x', mention: 'worker-a' }), 'channel.mention'],
      [
        evt(66, 'team.channel.message', { text: 'x', coordinator: true, recipient: 'ag_1' }),
        'channel.coordinator',
      ],
      [evt(67, 'conversation.thread.message', { text: 'x' }), 'conversation_message'],
      [evt(68, 'agent.message.text', { text: 'x' }), 'agent_text'],
      [evt(69, 'agent.message.thinking', { text: 'x' }), 'agent_thinking'],
      // ---- generic 按域兜底 ----
      [evt(70, 'kernel.daemon.started'), 'generic.kernel'],
      [evt(71, 'task.result.submitted', { status: 'DONE' }), 'generic.task'],
      [evt(72, 'weird-without-dots'), 'generic.weird-without-dots'],
    ];
    for (const [event, expected] of CASES) {
      assert.equal(cardVariant(event), expected, `type=${event.type} payload=${JSON.stringify(event.payload)}`);
    }
  });

  it('频道档位判别：coordinator 优先于 mention，双缺省为 publish', () => {
    assert.equal(channelModeOf({ coordinator: true, mention: null }), 'coordinator');
    assert.equal(channelModeOf({ mention: 'worker-a' }), 'mention');
    assert.equal(channelModeOf({ mention: null }), 'publish');
    assert.equal(channelModeOf({}), 'publish');
  });

  it('改派收口读法：pending + rolled_back 即判已撤销，不得继续等 completed', () => {
    const reassigned = evt(100, 'task.lifecycle.reassigned', { notificationState: 'pending' });

    // 尚无收口事件 → pending
    assert.equal(reassignOutcome([reassigned], reassigned), 'pending');

    // 之后出现 rolled_back → rolled_back（tasks/events.ts:93-99 的二选一收口）
    const rolledBack = evt(101, 'task.lifecycle.reassign_rolled_back');
    assert.equal(reassignOutcome([reassigned, rolledBack], reassigned), 'rolled_back');

    // 之后出现 completed → completed
    const completed = evt(101, 'task.lifecycle.reassign_notifications_completed');
    assert.equal(reassignOutcome([reassigned, completed], reassigned), 'completed');

    // 别的任务的收口不算数
    const otherTask = evt(101, 'task.lifecycle.reassign_rolled_back', {}, { taskId: 'tsk_2' });
    assert.equal(reassignOutcome([reassigned, otherTask], reassigned), 'pending');

    // seq 在改派之前的事件不算收口（收口只会在其后）
    const earlier = evt(99, 'task.lifecycle.reassign_rolled_back');
    assert.equal(reassignOutcome([earlier, reassigned], reassigned), 'pending');

    // 没有 notificationState:'pending' 的改派视作已收口（同步完成）
    const settled = evt(200, 'task.lifecycle.reassigned', {});
    assert.equal(reassignOutcome([settled], settled), 'completed');
  });

  it('待办 resolved 判定：notification.item.resolved 的 targetEventId 指回原条目', () => {
    const review = evt(300, 'notification.task.review_required');
    const resolvedOther = evt(301, 'notification.item.resolved', { targetEventId: 'evt_999' });
    const resolvedThis = evt(302, 'notification.item.resolved', { targetEventId: review.id });

    assert.equal(isItemResolved([review], review.id), false);
    assert.equal(isItemResolved([review, resolvedOther], review.id), false);
    assert.equal(isItemResolved([review, resolvedOther, resolvedThis], review.id), true);
  });

  it('TaskMetaBar 刷新触发面（共享判据 store/task-refresh）：状态迁移 / lifecycle 族 / result 提交都要触发重取', () => {
    const CASES: Array<[string, boolean]> = [
      ['task.status.changed', true],
      ['task.result.submitted', true],
      ['task.lifecycle.reassigned', true],
      ['task.lifecycle.cancelled', true],
      ['task.lifecycle.paused', true],
      ['task.thread.message', false],
      ['agent.message.text', false],
      ['task.worktree.cleaned', false],
    ];
    for (const [type, expected] of CASES) {
      assert.equal(isTaskDetailRefreshEvent(type), expected, type);
    }
  });
});
