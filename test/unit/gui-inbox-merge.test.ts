import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { InboxItem } from '../../src/kernel/inbox/projection.js';
import {
  archiveRows,
  mergePendingRows,
  moveSelection,
  retainSelection,
  sortRows,
  type InboxRow,
} from '../../gui/src/inbox/inbox-logic.js';

/**
 * resolved 归并与批量清空场景（18 号票验收项 3/4 的可演示形态）。
 *
 * 内核契约（inbox/projection.ts）：默认列表**排除** resolved 条目、原始记录
 * 保留；GUI 的显示契约：**处理后条目不消失**，标 resolved 留在列表里可溯。
 * 两者之间的桥就是 mergePendingRows——"上一轮还在、这一轮不在了"即刚被处理。
 *
 * 批量场景照票面:一次制造 审批 + 验收 + 告警(阻塞) + 观察者提醒 多条事件,
 * 键盘逐条清空,每一步验证:已处理的不消失、顺序稳定、选中不跳。
 * (e2e 假环境只造得出验收条目,混类批量落在这里,见交付报告。)
 */

let seqCounter = 0;

function makeItem(overrides: Partial<InboxItem> & { id: string; type: string }): InboxItem {
  seqCounter += 1;
  return {
    seq: seqCounter,
    ts: `2026-08-03T00:00:0${seqCounter % 10}.000Z`,
    severity: 'warn',
    title: `待办 ${overrides.id}`,
    detail: '',
    hint: null,
    taskId: null,
    conversationId: null,
    agentId: null,
    teamId: null,
    projectId: null,
    payload: {},
    ...overrides,
  };
}

function ids(rows: readonly InboxRow[]): string[] {
  return rows.map((row) => row.item.id);
}

function resolvedIds(rows: readonly InboxRow[]): string[] {
  return rows.filter((row) => row.resolved).map((row) => row.item.id);
}

describe('GUI Inbox resolved 归并与批量清空', () => {
  // 一次制造四类待办:观察者提醒(最早) → 阻塞告警 → 待验收 → 待审批(最新)
  const observer = makeItem({
    id: 'evt_observer',
    type: 'notification.observer.ownership_violation',
    taskId: 'tsk_d',
  });
  const blocked = makeItem({
    id: 'evt_blocked',
    type: 'notification.task.blocked',
    taskId: 'tsk_c',
    severity: 'error',
  });
  const review = makeItem({
    id: 'evt_review',
    type: 'notification.task.review_required',
    taskId: 'tsk_b',
  });
  const approval = makeItem({
    id: 'evt_approval',
    type: 'notification.approval.requested',
    // 审批请求刻意不挂顶层 taskId(16-api-surface.md §2.6)
    taskId: null,
  });

  it('排序:seq 严格递增序,最新在前;归并/归档共用同一排序', () => {
    const rows = sortRows([
      { item: observer, resolved: false },
      { item: approval, resolved: false },
      { item: review, resolved: true },
    ]);
    assert.deepEqual(ids(rows), ['evt_approval', 'evt_review', 'evt_observer']);
  });

  it('批量场景:审批+验收+告警+观察者逐条清空,已处理不消失、顺序稳定、选中不跳', () => {
    // 首拉:四条全待处理,最新在前
    let rows = mergePendingRows([], [observer, blocked, review, approval]);
    assert.deepEqual(ids(rows), ['evt_approval', 'evt_review', 'evt_blocked', 'evt_observer']);
    assert.deepEqual(resolvedIds(rows), []);

    // 初始选中落到首条(最新的审批请求)
    let selected = retainSelection(ids(rows), null);
    assert.equal(selected, 'evt_approval');

    // ① 放行审批 → 内核追加 item.resolved → 重拉的待处理列表少了它
    rows = mergePendingRows(rows, [observer, blocked, review]);
    assert.deepEqual(ids(rows), ['evt_approval', 'evt_review', 'evt_blocked', 'evt_observer']);
    assert.deepEqual(resolvedIds(rows), ['evt_approval']);
    // 选中保持在原条目上(条目没消失,人看得见"已处理"的回执)
    selected = retainSelection(ids(rows), selected);
    assert.equal(selected, 'evt_approval');

    // ② ↓ 换到验收条目,通过验收
    selected = moveSelection(ids(rows), selected, 'down');
    assert.equal(selected, 'evt_review');
    rows = mergePendingRows(rows, [observer, blocked]);
    assert.deepEqual(resolvedIds(rows), ['evt_approval', 'evt_review']);
    selected = retainSelection(ids(rows), selected);
    assert.equal(selected, 'evt_review');

    // ③ ↓ 换到阻塞告警,带理由打回(内核语义:解除阻塞重新派单)
    selected = moveSelection(ids(rows), selected, 'down');
    assert.equal(selected, 'evt_blocked');
    rows = mergePendingRows(rows, [observer]);
    assert.deepEqual(resolvedIds(rows), ['evt_approval', 'evt_review', 'evt_blocked']);

    // ④ ↓ 换到观察者提醒,划掉 → 全清
    selected = moveSelection(ids(rows), 'evt_blocked', 'down');
    assert.equal(selected, 'evt_observer');
    rows = mergePendingRows(rows, []);
    // 四条**全部还在**(原始记录保留可溯),全部标 resolved
    assert.deepEqual(ids(rows), ['evt_approval', 'evt_review', 'evt_blocked', 'evt_observer']);
    assert.deepEqual(resolvedIds(rows), ['evt_approval', 'evt_review', 'evt_blocked', 'evt_observer']);
    // 末条截停:继续按 ↓ 不回绕
    assert.equal(moveSelection(ids(rows), 'evt_observer', 'down'), 'evt_observer');
  });

  it('清空过程中新到的通知插进列表顶部,选中不被顶走', () => {
    let rows = mergePendingRows([], [review, approval]);
    // 处理掉审批的同时,新的告警到达
    const fresh = makeItem({
      id: 'evt_fresh',
      type: 'notification.quota.frozen',
    });
    rows = mergePendingRows(rows, [review, fresh]);
    assert.deepEqual(ids(rows), ['evt_fresh', 'evt_approval', 'evt_review']);
    assert.deepEqual(resolvedIds(rows), ['evt_approval']);
    // 正看着 evt_review 的人不被新事件顶走
    assert.equal(retainSelection(ids(rows), 'evt_review'), 'evt_review');
  });

  it('已标 resolved 的条目绝不复活成待办(取数竞态防御)', () => {
    let rows = mergePendingRows([], [review]);
    rows = mergePendingRows(rows, []); // 处理掉
    assert.deepEqual(resolvedIds(rows), ['evt_review']);
    // 竞态下待处理列表又带上了它:仍按已处理保留,不引导人重复处理
    rows = mergePendingRows(rows, [review]);
    assert.deepEqual(resolvedIds(rows), ['evt_review']);
  });

  it('归档视图:全量列表用"不在待处理"反推 resolved,两份同源投影', () => {
    const rows = archiveRows([observer, blocked, review, approval], [blocked]);
    assert.deepEqual(ids(rows), ['evt_approval', 'evt_review', 'evt_blocked', 'evt_observer']);
    assert.deepEqual(resolvedIds(rows), ['evt_approval', 'evt_review', 'evt_observer']);
    // 全部处理完的归档:全标 resolved
    assert.deepEqual(resolvedIds(archiveRows([review, approval], [])), ['evt_approval', 'evt_review']);
    // 空归档
    assert.deepEqual(archiveRows([], []), []);
  });
});
