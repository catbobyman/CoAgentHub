import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { KernelEvent } from '../../src/kernel/events/types.js';
import {
  APPROVAL_REQUESTED_TYPE,
  INBOX_SUBSCRIPTION_ID,
  TASK_BLOCKED_TYPE,
  actionSpecOf,
  anchorsOf,
  inboxDismissRequest,
  inboxItemPath,
  inboxListPath,
  inboxOpenInput,
  inboxRefreshVersion,
  isApprovalNotification,
  isInboxRefreshEvent,
  keyIntent,
  keyIntentOf,
  moveSelection,
  retainSelection,
  severityTone,
  typeMessageKey,
  type InboxActionSpec,
  type KeyIntent,
} from '../../gui/src/inbox/inbox-logic.js';

/**
 * Inbox 分屏纯逻辑层判决表（18 号票）：订阅装配 / 刷新判据 / 键盘导航状态机 /
 * 动作可用性判定 / dismiss 端点映射 / 展示辅助。
 *
 * 守的是哪几条路：
 * - 列表真相在 REST（GET /api/inbox），WS 只当刷新铃：刷新判据必须认全
 *   notification.* 开放前缀（含 item.resolved 与 observer 族），认漏一类就是
 *   "那一类待办永远不自动出现/清除"的静默失效；
 * - 动作判据只有一份：approve/reject 的请求映射在 room-logic（此处不重验，
 *   见 gui-room-actions.test.ts），本层只判"哪条能按哪个键"——判序错了会把
 *   观察者提醒误当验收条目，approve 顺手推动任务状态机（09 号票明令禁止）；
 * - 键盘换条不许回绕：批处理场景按住 ↓ 清到底，回绕会冲回顶部。
 */
describe('GUI Inbox 纯逻辑（判决表）', () => {
  // ---- 订阅装配与刷新判据 --------------------------------------------------

  it('订阅装配:id 自命名空间,since:null 只要新事件(列表真相在 REST)', () => {
    assert.equal(INBOX_SUBSCRIPTION_ID, 'inbox:list');
    assert.deepEqual(inboxOpenInput(), { id: 'inbox:list', since: null });
  });

  it('判决表:刷新判据认全 notification.* 开放前缀', () => {
    const CASES: Array<{ type: string; refresh: boolean }> = [
      { type: 'notification.task.review_required', refresh: true },
      { type: 'notification.task.blocked', refresh: true },
      { type: 'notification.task.review_undeliverable', refresh: true },
      { type: 'notification.task.message_escalated', refresh: true },
      { type: 'notification.agent.failed', refresh: true },
      { type: 'notification.agent.human_requested', refresh: true },
      { type: 'notification.quota.frozen', refresh: true },
      { type: 'notification.quota.unfrozen', refresh: true },
      { type: 'notification.approval.requested', refresh: true },
      // 处理标记本身也要触发重拉——resolved 归并全靠它
      { type: 'notification.item.resolved', refresh: true },
      // observer 族在七类之外,开放前缀必须照收(09 号票)
      { type: 'notification.observer.ownership_violation', refresh: true },
      // 将来新增的通知类型零成本进投影,GUI 也必须零成本认它
      { type: 'notification.future.whatever', refresh: true },
      { type: 'task.status.changed', refresh: false },
      { type: 'agent.message.text', refresh: false },
      { type: 'approval.request.decided', refresh: false },
      // 前缀必须带点:notificationx 不是这一族
      { type: 'notificationx.task.blocked', refresh: false },
    ];
    for (const { type, refresh } of CASES) {
      assert.equal(isInboxRefreshEvent(type), refresh, type);
    }
  });

  it('刷新版本号只数 notification.* 事件', () => {
    const evt = (seq: number, type: string): KernelEvent => ({
      seq,
      id: `evt_${seq}`,
      ts: '2026-08-03T00:00:00.000Z',
      type,
      actor: 'kernel',
      teamId: null,
      projectId: null,
      taskId: null,
      conversationId: null,
      agentId: null,
      payload: {},
      idempotencyKey: null,
    });
    assert.equal(inboxRefreshVersion([]), 0);
    assert.equal(
      inboxRefreshVersion([
        evt(1, 'agent.message.text'),
        evt(2, 'notification.task.review_required'),
        evt(3, 'task.status.changed'),
        evt(4, 'notification.item.resolved'),
      ]),
      2,
    );
  });

  // ---- REST 路径 -----------------------------------------------------------

  it('列表与详情路径:归档语义 includeResolved;条目 ref 编码路径段', () => {
    assert.equal(inboxListPath(false), '/api/inbox');
    assert.equal(inboxListPath(true), '/api/inbox?includeResolved=true');
    assert.equal(inboxItemPath('evt_1'), '/api/inbox/evt_1');
    // 条目 ref 可能是 task:<id> 形态:路径段必须编码
    assert.equal(inboxItemPath('task:tsk_9'), '/api/inbox/task%3Atsk_9');
  });

  // ---- 键盘导航状态机 ------------------------------------------------------

  it('判决表:按键 → 意图(认不出的键交还浏览器)', () => {
    const CASES: Array<{ key: string; intent: KeyIntent | null }> = [
      { key: 'ArrowUp', intent: 'up' },
      { key: 'k', intent: 'up' },
      { key: 'K', intent: 'up' },
      { key: 'ArrowDown', intent: 'down' },
      { key: 'j', intent: 'down' },
      { key: 'J', intent: 'down' },
      { key: 'Home', intent: 'home' },
      { key: 'End', intent: 'end' },
      { key: 'a', intent: 'approve' },
      { key: 'A', intent: 'approve' },
      { key: 'r', intent: 'reject' },
      { key: 'R', intent: 'reject' },
      { key: 'd', intent: 'dismiss' },
      { key: 'D', intent: 'dismiss' },
      { key: 'Enter', intent: null },
      { key: 'Escape', intent: null },
      { key: 'Tab', intent: null },
      { key: 'x', intent: null },
      { key: 'ArrowLeft', intent: null },
    ];
    for (const { key, intent } of CASES) {
      assert.equal(keyIntent(key), intent, key);
    }
  });

  it('修饰键判决表:Ctrl/Meta/Alt 组合一律交还浏览器,Shift 保留', () => {
    /**
     * 收口前 onListKeyDown 对任何命中意图无条件 preventDefault,而判据只看
     * event.key:焦点在列表上按 Ctrl+R 想刷新页面会变成弹「打回理由」表单,
     * Ctrl+A 想全选会变成弹验收表单。Shift 不能一起挡掉——A/R/D/J/K 的
     * 大写形态就是靠它敲出来的。
     */
    const CASES: Array<{ stroke: Parameters<typeof keyIntentOf>[0]; intent: KeyIntent | null }> = [
      // 裸键:与 keyIntent 同答案
      { stroke: { key: 'a' }, intent: 'approve' },
      { stroke: { key: 'r' }, intent: 'reject' },
      { stroke: { key: 'd' }, intent: 'dismiss' },
      { stroke: { key: 'ArrowDown' }, intent: 'down' },
      // Ctrl:浏览器/系统快捷键,一条都不许吞
      { stroke: { key: 'r', ctrlKey: true }, intent: null },
      { stroke: { key: 'a', ctrlKey: true }, intent: null },
      { stroke: { key: 'd', ctrlKey: true }, intent: null },
      { stroke: { key: 'j', ctrlKey: true }, intent: null },
      { stroke: { key: 'ArrowDown', ctrlKey: true }, intent: null },
      { stroke: { key: 'Home', ctrlKey: true }, intent: null },
      // Meta(macOS Cmd+R / Cmd+A)同理
      { stroke: { key: 'r', metaKey: true }, intent: null },
      { stroke: { key: 'a', metaKey: true }, intent: null },
      // Alt(Alt+← 后退一类)同理
      { stroke: { key: 'ArrowUp', altKey: true }, intent: null },
      { stroke: { key: 'd', altKey: true }, intent: null },
      // Shift **必须**保留:大写就是 Shift 打出来的
      { stroke: { key: 'A', shiftKey: true }, intent: 'approve' },
      { stroke: { key: 'R', shiftKey: true }, intent: 'reject' },
      { stroke: { key: 'D', shiftKey: true }, intent: 'dismiss' },
      { stroke: { key: 'J', shiftKey: true }, intent: 'down' },
      { stroke: { key: 'K', shiftKey: true }, intent: 'up' },
      // 组合里只要有 Ctrl/Meta/Alt 就交还,即便同时按着 Shift
      { stroke: { key: 'A', ctrlKey: true, shiftKey: true }, intent: null },
    ];
    for (const { stroke, intent } of CASES) {
      const label = `${stroke.ctrlKey === true ? 'Ctrl+' : ''}${stroke.metaKey === true ? 'Meta+' : ''}${stroke.altKey === true ? 'Alt+' : ''}${stroke.shiftKey === true ? 'Shift+' : ''}${stroke.key}`;
      assert.equal(keyIntentOf(stroke), intent, label);
    }
  });

  it('选中移动:空列表恒 null;未选中落到端点;两端截停不回绕', () => {
    const ids = ['evt_3', 'evt_2', 'evt_1'];
    // 空列表
    for (const intent of ['up', 'down', 'home', 'end'] as const) {
      assert.equal(moveSelection([], null, intent), null, intent);
      assert.equal(moveSelection([], 'evt_9', intent), null, intent);
    }
    // 未选中:down/home 落首条,up/end 落末条
    assert.equal(moveSelection(ids, null, 'down'), 'evt_3');
    assert.equal(moveSelection(ids, null, 'home'), 'evt_3');
    assert.equal(moveSelection(ids, null, 'up'), 'evt_1');
    assert.equal(moveSelection(ids, null, 'end'), 'evt_1');
    // 中间移动
    assert.equal(moveSelection(ids, 'evt_2', 'up'), 'evt_3');
    assert.equal(moveSelection(ids, 'evt_2', 'down'), 'evt_1');
    // 两端截停(不回绕:批处理按住 ↓ 清到底不许冲回顶部)
    assert.equal(moveSelection(ids, 'evt_3', 'up'), 'evt_3');
    assert.equal(moveSelection(ids, 'evt_1', 'down'), 'evt_1');
    // 选中的 id 已不在列表(极端竞态):按未选中处理
    assert.equal(moveSelection(ids, 'evt_gone', 'down'), 'evt_3');
    assert.equal(moveSelection(ids, 'evt_gone', 'up'), 'evt_1');
    // Home/End 恒跳端点
    assert.equal(moveSelection(ids, 'evt_2', 'home'), 'evt_3');
    assert.equal(moveSelection(ids, 'evt_2', 'end'), 'evt_1');
  });

  it('选中保持:还在就保持(resolved 条目留在列表,选中不跳);不在落首条;空清空', () => {
    const ids = ['evt_3', 'evt_2', 'evt_1'];
    assert.equal(retainSelection(ids, 'evt_2'), 'evt_2');
    assert.equal(retainSelection(ids, 'evt_gone'), 'evt_3');
    assert.equal(retainSelection(ids, null), 'evt_3');
    assert.equal(retainSelection([], 'evt_2'), null);
    assert.equal(retainSelection([], null), null);
  });

  // ---- 动作可用性判定 ------------------------------------------------------

  it('判决表:条目 → 可用动作(七类 + observer 族 + 未知类型)', () => {
    const spec = (
      flavor: InboxActionSpec['flavor'],
      canApprove: boolean,
      canReject: boolean,
      canDismiss: boolean,
    ): InboxActionSpec => ({ flavor, canApprove, canReject, canDismiss });
    const CASES: Array<{ type: string; taskId: string | null; expected: InboxActionSpec }> = [
      // 任务验收双投影(approve 推状态机,reject 打回/解除阻塞)
      { type: 'notification.task.review_required', taskId: 'tsk_1', expected: spec('review', true, true, false) },
      { type: 'notification.task.blocked', taskId: 'tsk_1', expected: spec('review', true, true, false) },
      { type: 'notification.task.review_undeliverable', taskId: 'tsk_1', expected: spec('review', true, true, false) },
      { type: 'notification.task.message_escalated', taskId: 'tsk_1', expected: spec('review', true, true, false) },
      // agent 族:挂了任务就走验收路;没挂任务无收件箱内动作
      { type: 'notification.agent.failed', taskId: 'tsk_1', expected: spec('review', true, true, false) },
      { type: 'notification.agent.failed', taskId: null, expected: spec('none', false, false, false) },
      { type: 'notification.agent.human_requested', taskId: 'tsk_1', expected: spec('review', true, true, false) },
      { type: 'notification.agent.human_requested', taskId: null, expected: spec('none', false, false, false) },
      // 逐操作审批:刻意不挂顶层 taskId(16-api-surface.md §2.6),仍是 approval
      { type: APPROVAL_REQUESTED_TYPE, taskId: null, expected: spec('approval', true, true, false) },
      // **第二种审批类型**(前缀匹配):照既有约定不挂顶层 taskId。全等硬判会让它
      // 落进 flavor:'none'——一条等着人放行的审批在 GUI 里连按钮都没有
      {
        type: 'notification.approval.batch_requested',
        taskId: null,
        expected: spec('approval', true, true, false),
      },
      // quota 族没有收件箱内动作(解冻走厂商池端点,条目 hint 已写明)
      { type: 'notification.quota.frozen', taskId: null, expected: spec('none', false, false, false) },
      { type: 'notification.quota.unfrozen', taskId: null, expected: spec('none', false, false, false) },
      // observer 族**先判**:它们也挂 taskId,但只许 dismiss——approve 会顺手
      // 推动任务状态机,那正是 09 号票禁止的"提醒被顺手清掉"
      {
        type: 'notification.observer.ownership_violation',
        taskId: 'tsk_1',
        expected: spec('observer', false, false, true),
      },
      // 未知通知类型:挂了任务按验收路(内核状态机最终裁决),没挂任务无动作
      { type: 'notification.future.whatever', taskId: 'tsk_1', expected: spec('review', true, true, false) },
      { type: 'notification.future.whatever', taskId: null, expected: spec('none', false, false, false) },
    ];
    for (const { type, taskId, expected } of CASES) {
      assert.deepEqual(actionSpecOf({ type, taskId }), expected, `${type} taskId=${String(taskId)}`);
    }
    assert.equal(TASK_BLOCKED_TYPE, 'notification.task.blocked');
  });

  it('审批判据是前缀不是全等（真正的分流在内核响应的 kind 字段，这里只是画不画按钮）', () => {
    assert.equal(isApprovalNotification(APPROVAL_REQUESTED_TYPE), true);
    assert.equal(isApprovalNotification('notification.approval.batch_requested'), true);
    assert.equal(isApprovalNotification('notification.task.review_required'), false);
    // 前缀必须带点:approvalx 不是这一族;也不认非 notification 域的审批事件
    assert.equal(isApprovalNotification('notification.approvalx.requested'), false);
    assert.equal(isApprovalNotification('approval.request.decided'), false);
  });

  it('dismiss 端点映射:strictObject 下空白 note 不上行,ref 编码路径段', () => {
    assert.deepEqual(inboxDismissRequest('evt_1'), {
      path: '/api/inbox/evt_1/dismiss',
      body: {},
    });
    assert.deepEqual(inboxDismissRequest('evt_1', '   '), {
      path: '/api/inbox/evt_1/dismiss',
      body: {},
    });
    assert.deepEqual(inboxDismissRequest('evt_1', ' 已知晓，规则另行收紧 '), {
      path: '/api/inbox/evt_1/dismiss',
      body: { note: '已知晓，规则另行收紧' },
    });
    assert.deepEqual(inboxDismissRequest('task:tsk_9', undefined), {
      path: '/api/inbox/task%3Atsk_9/dismiss',
      body: {},
    });
  });

  // ---- 展示辅助 ------------------------------------------------------------

  it('severity → 语义色调(颜色绑定留在视图层)', () => {
    assert.equal(severityTone('info'), 'neutral');
    assert.equal(severityTone('warn'), 'warn');
    assert.equal(severityTone('error'), 'danger');
  });

  it('类型徽章键:七类 + observer 族统配;认不出返回 null(原样直显)', () => {
    assert.equal(typeMessageKey('notification.task.review_required'), 'inbox.type.review_required');
    assert.equal(typeMessageKey('notification.task.blocked'), 'inbox.type.task_blocked');
    assert.equal(
      typeMessageKey('notification.task.review_undeliverable'),
      'inbox.type.review_undeliverable',
    );
    assert.equal(typeMessageKey('notification.task.message_escalated'), 'inbox.type.message_escalated');
    assert.equal(typeMessageKey('notification.agent.failed'), 'inbox.type.agent_failed');
    assert.equal(typeMessageKey('notification.agent.human_requested'), 'inbox.type.human_requested');
    assert.equal(typeMessageKey('notification.quota.frozen'), 'inbox.type.quota_frozen');
    assert.equal(typeMessageKey('notification.quota.unfrozen'), 'inbox.type.quota_unfrozen');
    assert.equal(typeMessageKey(APPROVAL_REQUESTED_TYPE), 'inbox.type.approval_requested');
    assert.equal(typeMessageKey('notification.observer.ownership_violation'), 'inbox.type.observer');
    assert.equal(typeMessageKey('notification.observer.future_kind'), 'inbox.type.observer');
    assert.equal(typeMessageKey('notification.future.whatever'), null);
  });

  it('跳转锚点:挂了哪些关联字段就给哪些锚,任务→会话→项目→Agent→团队定序', () => {
    assert.deepEqual(
      anchorsOf({
        taskId: 'tsk_1',
        conversationId: 'cnv_1',
        projectId: 'prj_1',
        agentId: 'ag_1',
        teamId: 'team-a',
      }),
      [
        { kind: 'task', id: 'tsk_1' },
        { kind: 'conversation', id: 'cnv_1' },
        { kind: 'project', id: 'prj_1' },
        { kind: 'agent', id: 'ag_1' },
        { kind: 'team', name: 'team-a' },
      ],
    );
    assert.deepEqual(
      anchorsOf({ taskId: null, conversationId: null, projectId: null, agentId: null, teamId: null }),
      [],
    );
    assert.deepEqual(
      anchorsOf({ taskId: 'tsk_1', conversationId: null, projectId: null, agentId: null, teamId: null }),
      [{ kind: 'task', id: 'tsk_1' }],
    );
  });
});
