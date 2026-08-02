import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  inboxDecisionRequest,
  metaBarRequest,
  type ApiRequestPlan,
  type InboxDecision,
  type MetaBarAction,
} from '../../gui/src/room/room-logic.js';
import { apiErrorShape, errorText } from '../../gui/src/api/error-text.js';

/**
 * 验收/审批动作与 TaskMetaBar 介入原语的端点映射（16 号票交付物 7）。
 *
 * 守的是哪条路：
 * - 验收动作 = Inbox 双投影：[通过验收][打回] 与审批卡 [放行][拒绝] 都打
 *   `/api/inbox/:id/approve|reject`，不存在独立的任务验收端点；
 * - reject 必填 reason、cancel 必填 reason（后端 schema 如此，前端先执法一次
 *   免得白打一个 400）；force 只在显式 true 时上行（人类越权门）；
 * - strictObject：请求体 deepEqual 锁全形，多余键当场抓。
 */
describe('GUI 房间动作 → 端点映射（判决表）', () => {
  it('判决表：inbox approve / reject', () => {
    const CASES: Array<{ ref: string; decision: InboxDecision; expected: ApiRequestPlan }> = [
      {
        ref: 'evt_1',
        decision: { action: 'approve' },
        expected: { path: '/api/inbox/evt_1/approve', body: {} },
      },
      {
        ref: 'evt_1',
        decision: { action: 'approve', note: '做得不错' },
        expected: { path: '/api/inbox/evt_1/approve', body: { note: '做得不错' } },
      },
      {
        // 空白 note 不上行（strict schema 下空串也是值，语义上等于没写）
        ref: 'evt_1',
        decision: { action: 'approve', note: '   ' },
        expected: { path: '/api/inbox/evt_1/approve', body: {} },
      },
      {
        ref: 'evt_1',
        decision: { action: 'approve', note: '越权放行', force: true },
        expected: { path: '/api/inbox/evt_1/approve', body: { note: '越权放行', force: true } },
      },
      {
        // force=false 连键都不出现——"没勾"与"显式 false"对越权门必须同义
        ref: 'evt_1',
        decision: { action: 'approve', force: false },
        expected: { path: '/api/inbox/evt_1/approve', body: {} },
      },
      {
        ref: 'evt_2',
        decision: { action: 'reject', reason: '结论没有证据' },
        expected: { path: '/api/inbox/evt_2/reject', body: { reason: '结论没有证据' } },
      },
      {
        // 条目 ref 可能是 task:<id> 形态：路径段必须编码
        ref: 'task:tsk_9',
        decision: { action: 'approve' },
        expected: { path: '/api/inbox/task%3Atsk_9/approve', body: {} },
      },
    ];
    for (const { ref, decision, expected } of CASES) {
      assert.deepEqual(inboxDecisionRequest(ref, decision), expected, JSON.stringify(decision));
    }
  });

  it('reject 不带 reason 直接抛（打回理由必填，别白打 400）', () => {
    assert.throws(() => inboxDecisionRequest('evt_1', { action: 'reject', reason: '' }));
    assert.throws(() => inboxDecisionRequest('evt_1', { action: 'reject', reason: '   ' }));
  });

  it('判决表：TaskMetaBar 介入原语 → 端点', () => {
    const CASES: Array<{ input: MetaBarAction; expected: ApiRequestPlan }> = [
      {
        input: { action: 'pause', taskId: 'tsk_1' },
        expected: { path: '/api/tasks/tsk_1/pause', body: {} },
      },
      {
        input: { action: 'resume', taskId: 'tsk_1' },
        expected: { path: '/api/tasks/tsk_1/resume', body: {} },
      },
      {
        input: { action: 'retry', taskId: 'tsk_1', note: '已修好适配器' },
        expected: { path: '/api/tasks/tsk_1/retry', body: { note: '已修好适配器' } },
      },
      {
        input: { action: 'reassign', taskId: 'tsk_1', assignee: 'ag_2' },
        expected: { path: '/api/tasks/tsk_1/reassign', body: { assignee: 'ag_2' } },
      },
      {
        input: { action: 'cancel', taskId: 'tsk_1', reason: '需求已变更' },
        expected: { path: '/api/tasks/tsk_1/cancel', body: { reason: '需求已变更' } },
      },
      {
        // 急停走独立端点，target 是 task:<id> 形态（design/16-api-surface.md §1.6）
        input: { action: 'emergency_stop', taskId: 'tsk_1' },
        expected: { path: '/api/emergency-stop', body: { target: 'task:tsk_1' } },
      },
    ];
    for (const { input, expected } of CASES) {
      assert.deepEqual(metaBarRequest(input), expected, JSON.stringify(input));
    }
  });

  it('cancel 缺 reason、reassign 缺 assignee 直接抛', () => {
    assert.throws(() => metaBarRequest({ action: 'cancel', taskId: 'tsk_1', reason: ' ' }));
    assert.throws(() => metaBarRequest({ action: 'reassign', taskId: 'tsk_1', assignee: '' }));
  });

  it('错误还原：内核结构化错误取 message 直显；details.summary 可达（急停部分成功）', () => {
    const kernelError = Object.assign(new Error('任务当前状态是 completed，不能执行 pause_task'), {
      code: 'invalid_transition',
      details: { from: 'completed', allowedTriggers: [], summary: { pausedTaskIds: ['tsk_1'] } },
    });
    const shaped = apiErrorShape(kernelError);
    assert.ok(shaped !== null);
    assert.equal(shaped.code, 'invalid_transition');
    assert.deepEqual(shaped.details?.['summary'], { pausedTaskIds: ['tsk_1'] });
    assert.equal(errorText(kernelError), '任务当前状态是 completed，不能执行 pause_task');

    // 没有 code 的普通 Error：还原失败但 errorText 仍取 message 兜底
    const plain = new Error('boom');
    assert.equal(apiErrorShape(plain), null);
    assert.equal(errorText(plain), 'boom');
    assert.equal(errorText('oops'), 'oops');
  });
});
