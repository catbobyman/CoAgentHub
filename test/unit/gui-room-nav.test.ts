import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { KernelEvent } from '../../src/kernel/events/types.js';
import type { RoomTarget } from '../../gui/src/api/contract.js';
import {
  conversationSpaceRef,
  materializedTaskIdOf,
  showsTaskAnchors,
  taskAnchorOf,
  TASK_MATERIALIZED_EVENT_TYPE,
} from '../../gui/src/room/room-logic.js';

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
    taskId: null,
    conversationId: null,
    agentId: null,
    payload,
    idempotencyKey: null,
    ...overrides,
  };
}

/**
 * 时间流导航判定（28 号票裁决 6）。
 *
 * 守的是哪条路：
 * - 锚点 id 的来源以内核发出点为准（tasks/service.ts：顶层 taskId 是关联字段，
 *   payload.taskId 只是 task_materialized / task_completed 的重复份）——
 *   顶层优先、payload 兜底，异形 payload（数字/空串）不许冒充；
 * - 物化卡只认 conversation.lifecycle.task_materialized 一种类型，
 *   旧事件拿不到任务 id 就返回 null（组件据此不渲染按钮，不渲染死链接）；
 * - 锚点 chip 只有团队频道房间挂（任务房间跳自己没有意义）。
 */
describe('GUI 时间流导航判定（物化卡 / 任务锚点 / 会话空间 ref）', () => {
  it('taskAnchorOf：顶层 taskId 优先，payload.taskId 兜底，异形 payload 返回 null', () => {
    const CASES: Array<[KernelEvent, string | null, string]> = [
      [evt(1, 'task.status.changed', {}, { taskId: 'tsk_top' }), 'tsk_top', '顶层 taskId'],
      [
        evt(2, TASK_MATERIALIZED_EVENT_TYPE, { taskId: 'tsk_pay' }, { taskId: 'tsk_top' }),
        'tsk_top',
        '两处都有时顶层优先',
      ],
      [evt(3, 'conversation.lifecycle.task_completed', { taskId: 'tsk_pay' }), 'tsk_pay', '只有 payload'],
      [evt(4, 'team.channel.message', { text: 'x' }), null, '两处都没有'],
      [evt(5, 'weird.event', { taskId: 42 }), null, '异形 payload：数字不算 id'],
      [evt(6, 'weird.event', { taskId: '' }), null, '异形 payload：空串不算 id'],
      [evt(7, 'weird.event', { taskId: null }), null, '异形 payload：null 不算 id'],
      [evt(8, 'task.result.submitted', { taskId: 'tsk_pay' }, { taskId: '' }), 'tsk_pay', '顶层空串落到 payload'],
    ];
    for (const [event, expected, label] of CASES) {
      assert.equal(taskAnchorOf(event), expected, label);
    }
  });

  it('materializedTaskIdOf：只认 task_materialized；旧事件缺 id 返回 null（不渲染按钮）', () => {
    const CASES: Array<[KernelEvent, string | null, string]> = [
      // 内核发出点（tasks/service.ts）：顶层与 payload 都写 taskId
      [
        evt(10, TASK_MATERIALIZED_EVENT_TYPE, { taskId: 'tsk_1', title: 'x' }, { taskId: 'tsk_1' }),
        'tsk_1',
        '标准物化事件',
      ],
      [evt(11, TASK_MATERIALIZED_EVENT_TYPE, { title: 'x' }, { taskId: 'tsk_1' }), 'tsk_1', '只有顶层'],
      [evt(12, TASK_MATERIALIZED_EVENT_TYPE, { taskId: 'tsk_1' }), 'tsk_1', '只有 payload'],
      [evt(13, TASK_MATERIALIZED_EVENT_TYPE, { title: 'x' }), null, '旧事件两处都缺 → 不渲染按钮'],
      [evt(14, TASK_MATERIALIZED_EVENT_TYPE, { taskId: 42 }), null, '异形 payload'],
      // 类型不对：带 taskId 也不算物化卡
      [evt(15, 'task.lifecycle.created', { taskId: 'tsk_1' }, { taskId: 'tsk_1' }), null, '别的类型不冒充'],
      [evt(16, 'conversation.lifecycle.task_completed', { taskId: 'tsk_1' }), null, '关单事件不是物化卡'],
    ];
    for (const [event, expected, label] of CASES) {
      assert.equal(materializedTaskIdOf(event), expected, label);
    }
  });

  it('showsTaskAnchors：只有团队频道挂锚点 chip（任务房间跳自己没有意义）', () => {
    const CASES: Array<[RoomTarget, boolean]> = [
      [{ kind: 'team', name: 'core' }, true],
      [{ kind: 'task', id: 'tsk_1' }, false],
      [{ kind: 'conversation', id: 'cnv_1' }, false],
    ];
    for (const [target, expected] of CASES) {
      assert.equal(showsTaskAnchors(target), expected, target.kind);
    }
  });

  it('conversationSpaceRef：/api/spaces/:ref 认 conversation:<id> 锚定引用', () => {
    assert.equal(conversationSpaceRef('cnv_abc'), 'conversation:cnv_abc');
  });
});
