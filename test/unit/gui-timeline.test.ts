import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { KernelEvent } from '../../src/kernel/events/types.js';
import {
  applyEvent,
  applyServerMessage,
  applySubscribed,
  backfillRemaining,
  closeSubscription,
  connectionLost,
  connectionOpened,
  createTimelineStore,
  initialState,
  openSubscription,
  resubscribeMessage,
  type TimelineState,
} from '../../gui/src/store/timeline.js';
import { classifyEvent, domainOf } from '../../gui/src/store/event-shapes.js';

/** 造一条最小合法 KernelEvent；seq 是唯一必须区分的字段。 */
function evt(seq: number, type = 'task.thread.message', overrides: Partial<KernelEvent> = {}): KernelEvent {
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
    payload: {},
    idempotencyKey: null,
    ...overrides,
  };
}

/** 依次投一串事件，模拟服务端按 seq 顺序推送。 */
function feed(state: TimelineState, subscriptionId: string, events: KernelEvent[]): TimelineState {
  let next = state;
  for (const event of events) next = applyEvent(next, subscriptionId, event);
  return next;
}

function seqsOf(state: TimelineState, id: string): number[] {
  return (state.subscriptions[id]?.events ?? []).map((event) => event.seq);
}

/**
 * GUI 时间流 store —— api/ws.ts 服务端补投模型的客户端对偶。
 *
 * 守的是哪条路：断线重连 + 补投与实时衔接是 16 号票风险清单第一条
 * （"雷埋最深爆最晚"），这里把它做成 DOM 无关的纯 reducer 并穷举交错场景，
 * 真浏览器 E2E 只验接线。
 */
describe('GUI 时间流 store（WS 补收客户端对偶）', () => {
  it('连接状态机：connecting → open → 断线 reconnecting → 重连回 open；首连失败仍是 connecting', () => {
    let state = initialState();
    assert.equal(state.connection, 'connecting');

    // 首连尚未成功过就失败：没有"重连"可言，横幅仍应是"连接中"
    state = connectionLost(state);
    assert.equal(state.connection, 'connecting');

    state = connectionOpened(state);
    assert.equal(state.connection, 'open');

    state = connectionLost(state);
    assert.equal(state.connection, 'reconnecting');

    // 重连尝试再失败：保持 reconnecting，不回退成 connecting（用户已有旧数据在看）
    state = connectionLost(state);
    assert.equal(state.connection, 'reconnecting');

    state = connectionOpened(state);
    assert.equal(state.connection, 'open');
  });

  it('补收计数：subscribe 回执带 latestSeq，latestSeq - deliveredSeq 从 N 递减到 0，追平后清零', () => {
    let state = openSubscription(initialState(), { id: 'flow', since: 0 });
    // 回执未到之前不知道要补多少，不许瞎报数字
    assert.equal(backfillRemaining(state, 'flow'), 0);

    state = applySubscribed(state, 'flow', 3);
    assert.equal(backfillRemaining(state, 'flow'), 3);

    state = applyEvent(state, 'flow', evt(1));
    assert.equal(backfillRemaining(state, 'flow'), 2);
    state = applyEvent(state, 'flow', evt(2));
    assert.equal(backfillRemaining(state, 'flow'), 1);
    state = applyEvent(state, 'flow', evt(3));
    assert.equal(backfillRemaining(state, 'flow'), 0);

    // 追平之后到达的实时事件不能把计数打成负数
    state = applyEvent(state, 'flow', evt(4));
    assert.equal(backfillRemaining(state, 'flow'), 0);
    assert.deepEqual(seqsOf(state, 'flow'), [1, 2, 3, 4]);
  });

  it('重复 seq（≤ deliveredSeq）丢弃，且丢弃时整棵状态引用不变（不触发重渲染）', () => {
    let state = openSubscription(initialState(), { id: 'flow', since: 0 });
    state = applySubscribed(state, 'flow', 3);
    state = feed(state, 'flow', [evt(1), evt(2), evt(3)]);

    const before = state;
    state = applyEvent(state, 'flow', evt(2));
    assert.equal(state, before, '重复事件必须原样返回同一个状态对象');
    assert.deepEqual(seqsOf(state, 'flow'), [1, 2, 3]);
  });

  it('since 是排他游标：seq == since 的事件不会出现第二次', () => {
    let state = openSubscription(initialState(), { id: 'flow', since: 5 });
    state = applySubscribed(state, 'flow', 8);

    // 服务端不该发 seq=5，但真发了也必须丢——排他语义是客户端自己也要执法的
    state = applyEvent(state, 'flow', evt(5));
    assert.deepEqual(seqsOf(state, 'flow'), []);

    state = feed(state, 'flow', [evt(6), evt(7), evt(8)]);
    assert.deepEqual(seqsOf(state, 'flow'), [6, 7, 8]);
    assert.equal(backfillRemaining(state, 'flow'), 0);
  });

  it('断线重连：以 since=deliveredSeq 重订，重叠补投正确去重、无缺口，计数从 N 递减', () => {
    let state = openSubscription(initialState(), {
      id: 'flow',
      filter: { taskId: 'tsk_1' },
      since: 0,
    });
    state = connectionOpened(state);
    state = applySubscribed(state, 'flow', 4);
    state = feed(state, 'flow', [evt(1), evt(2), evt(3), evt(4)]);

    state = connectionLost(state);
    assert.equal(state.connection, 'reconnecting');
    // 断线期间订阅数据必须原样保留——用户还在看
    assert.deepEqual(seqsOf(state, 'flow'), [1, 2, 3, 4]);

    // 重订消息必须带原 filter 和 since=deliveredSeq（排他，=4 的那条不会重来）
    const resub = resubscribeMessage(state, 'flow');
    assert.deepEqual(resub, {
      type: 'subscribe',
      id: 'flow',
      filter: { taskId: 'tsk_1' },
      since: 4,
    });

    state = connectionOpened(state);
    state = applySubscribed(state, 'flow', 9);
    assert.equal(backfillRemaining(state, 'flow'), 5);

    // 服务端若把边界那条（seq=4）多投一次，客户端必须丢
    state = applyEvent(state, 'flow', evt(4));
    assert.equal(backfillRemaining(state, 'flow'), 5);

    state = feed(state, 'flow', [evt(5), evt(6), evt(7), evt(8), evt(9)]);
    assert.equal(backfillRemaining(state, 'flow'), 0);

    // 无重复、无缺口、严格单调
    assert.deepEqual(seqsOf(state, 'flow'), [1, 2, 3, 4, 5, 6, 7, 8, 9]);
  });

  it('只订新事件（since 省略）：回执把 deliveredSeq 钉在 latestSeq，重连后改用数字游标', () => {
    let state = openSubscription(initialState(), { id: 'tail' });
    // 尚未拿到回执：重订仍然只能要新事件
    assert.deepEqual(resubscribeMessage(state, 'tail'), {
      type: 'subscribe',
      id: 'tail',
      filter: {},
      since: null,
    });

    state = applySubscribed(state, 'tail', 7);
    assert.equal(backfillRemaining(state, 'tail'), 0);

    // latestSeq 自己那条属于"旧闻"，到了也得丢
    state = applyEvent(state, 'tail', evt(7));
    assert.deepEqual(seqsOf(state, 'tail'), []);

    state = applyEvent(state, 'tail', evt(8));
    assert.deepEqual(seqsOf(state, 'tail'), [8]);

    // 拿到过回执之后断线，重订必须带数字游标——否则断线窗口内的事件就漏了
    state = connectionLost(state);
    assert.deepEqual(resubscribeMessage(state, 'tail'), {
      type: 'subscribe',
      id: 'tail',
      filter: {},
      since: 8,
    });
  });

  it('前缀稳定性：新事件到达时，已有元素的引用与位置一字不动（不闪烁不乱序的可测化）', () => {
    let state = openSubscription(initialState(), { id: 'flow', since: 0 });
    state = applySubscribed(state, 'flow', 3);
    state = feed(state, 'flow', [evt(1), evt(2), evt(3)]);

    const prefixArray = state.subscriptions['flow']!.events;
    const prefixRefs = [...prefixArray];

    // 补收追平后接实时事件（也混入一条迟到的重复）
    state = applyEvent(state, 'flow', evt(4));
    state = applyEvent(state, 'flow', evt(2));
    state = applyEvent(state, 'flow', evt(5));

    const after = state.subscriptions['flow']!.events;
    for (let i = 0; i < prefixRefs.length; i++) {
      assert.equal(after[i], prefixRefs[i], `第 ${i} 个元素的引用/位置变了`);
    }
    // 旧数组本身不许被就地改动
    assert.equal(prefixArray.length, 3);
    // 输出严格单调
    const seqs = after.map((event) => event.seq);
    assert.deepEqual(seqs, [1, 2, 3, 4, 5]);
    for (let i = 1; i < seqs.length; i++) {
      assert.ok(seqs[i]! > seqs[i - 1]!, 'seq 必须严格递增');
    }
  });

  it('多订阅隔离：deliveredSeq、补收进度、事件列表互不串扰，关一个不伤另一个', () => {
    let state = initialState();
    state = openSubscription(state, { id: 'tree', filter: {}, since: 0 });
    state = openSubscription(state, { id: 'flow', filter: { taskId: 'tsk_1' }, since: 2 });
    state = applySubscribed(state, 'tree', 4);
    state = applySubscribed(state, 'flow', 4);
    assert.equal(backfillRemaining(state, 'tree'), 4);
    assert.equal(backfillRemaining(state, 'flow'), 2);

    // 同一条事件对象可以投给多个订阅，各自记账
    const three = evt(3);
    state = applyEvent(state, 'tree', three);
    assert.deepEqual(seqsOf(state, 'tree'), [3]);
    assert.deepEqual(seqsOf(state, 'flow'), [], 'flow 不许被 tree 的投递波及');

    state = applyEvent(state, 'flow', three);
    assert.deepEqual(seqsOf(state, 'flow'), [3]);
    assert.equal(state.subscriptions['tree']!.deliveredSeq, 3);
    assert.equal(state.subscriptions['flow']!.deliveredSeq, 3);

    // seq=2 对 flow 是排他游标本身，对 tree 是……也已经被 3 盖过（服务端保证单调，
    // 迟到的 2 属于重复投递）——两边都丢，但判定各自独立
    state = applyEvent(state, 'tree', evt(2));
    state = applyEvent(state, 'flow', evt(2));
    assert.deepEqual(seqsOf(state, 'tree'), [3]);
    assert.deepEqual(seqsOf(state, 'flow'), [3]);

    state = closeSubscription(state, 'tree');
    assert.equal(state.subscriptions['tree'], undefined);
    assert.deepEqual(seqsOf(state, 'flow'), [3], '关掉 tree 不许动 flow');
  });

  it('applyServerMessage 路由：subscribed/event/unsubscribed 各归各位，pong 与陌生订阅不改状态', () => {
    let state = openSubscription(initialState(), { id: 'flow', since: 0 });
    state = applyServerMessage(state, { type: 'subscribed', id: 'flow', latestSeq: 2 });
    assert.equal(backfillRemaining(state, 'flow'), 2);

    state = applyServerMessage(state, { type: 'event', subscription: 'flow', event: evt(1) });
    state = applyServerMessage(state, { type: 'event', subscription: 'flow', event: evt(2) });
    assert.deepEqual(seqsOf(state, 'flow'), [1, 2]);

    // 陌生订阅 id（已退订后的迟到事件）：静默丢弃，状态引用不变
    const before = state;
    state = applyServerMessage(state, { type: 'event', subscription: 'ghost', event: evt(3) });
    assert.equal(state, before);
    state = applyServerMessage(state, { type: 'pong' });
    assert.equal(state, before);

    state = applyServerMessage(state, { type: 'unsubscribed', id: 'flow' });
    assert.equal(state.subscriptions['flow'], undefined);
  });

  it('createTimelineStore：监听器只在状态真变时收到通知（重复事件零通知）', () => {
    const store = createTimelineStore();
    let notified = 0;
    const unsubscribe = store.subscribe(() => {
      notified += 1;
    });

    store.openSubscription({ id: 'flow', since: 0 });
    store.applyServerMessage({ type: 'subscribed', id: 'flow', latestSeq: 1 });
    store.applyServerMessage({ type: 'event', subscription: 'flow', event: evt(1) });
    assert.equal(notified, 3);
    assert.deepEqual(store.getState().subscriptions['flow']!.events.map((e) => e.seq), [1]);

    // 重复事件：状态没变，不许通知（否则 React 白渲染一轮）
    store.applyServerMessage({ type: 'event', subscription: 'flow', event: evt(1) });
    assert.equal(notified, 3);

    store.connectionOpened();
    assert.equal(notified, 4);
    assert.equal(store.getState().connection, 'open');

    unsubscribe();
    store.connectionLost();
    assert.equal(notified, 4, '退订后的监听器不许再被叫');
  });

  it('openSubscription 撞已有 id 必须炸——静默替换会把另一栏的时间流整个吞掉', () => {
    const state = openSubscription(initialState(), { id: 'flow', since: 0 });
    assert.throws(() => openSubscription(state, { id: 'flow', since: 0 }), /flow/);
  });
});

/**
 * 事件分类器 —— 时间流卡片按 <域>.<对象>.<动作> 的域分组（events/types.ts 既有约定），
 * 形态家族输出可辨识联合，供组件按形态渲染。
 *
 * 守的是哪条路：worktree cleaned 的真删 / keep / 脏降级三种含义不许合并成一句
 * "已清理"（briefing P0-7）；审批超时是自动拒绝不是放行。
 */
describe('事件分类器（域分组与形态家族）', () => {
  it('domainOf 取类型第一段', () => {
    assert.equal(domainOf('task.worktree.cleaned'), 'task');
    assert.equal(domainOf('agent.process.exited'), 'agent');
    assert.equal(domainOf('notification.task.blocked'), 'notification');
    assert.equal(domainOf('kernel.daemon.started'), 'kernel');
    assert.equal(domainOf('emergency.stop.completed'), 'emergency');
    // 不合三段式的类型也不许炸——数据里出现怪类型时 GUI 要能兜底渲染
    assert.equal(domainOf('weird'), 'weird');
  });

  it('监督事件族：nudged 的 delivered 必须透传，进程退出/重试/耗尽与两类通知各有变体', () => {
    const nudged = classifyEvent(
      evt(1, 'task.monitor.nudged', { payload: { delivered: false } }),
    );
    assert.deepEqual(nudged, {
      kind: 'supervision',
      variant: 'monitor_nudged',
      delivered: false,
    });

    assert.equal(classifyEvent(evt(2, 'agent.process.exited')).kind, 'supervision');
    assert.deepEqual(classifyEvent(evt(3, 'agent.process.resumed')), {
      kind: 'supervision',
      variant: 'process_resumed',
    });
    assert.deepEqual(classifyEvent(evt(4, 'agent.process.failed')), {
      kind: 'supervision',
      variant: 'process_failed',
    });
    assert.deepEqual(classifyEvent(evt(5, 'notification.task.blocked')), {
      kind: 'supervision',
      variant: 'task_blocked',
    });
    assert.deepEqual(classifyEvent(evt(6, 'notification.agent.failed')), {
      kind: 'supervision',
      variant: 'agent_failed',
    });
    assert.deepEqual(classifyEvent(evt(7, 'agent.lifecycle.reconciled')), {
      kind: 'supervision',
      variant: 'reconciled',
    });
  });

  it('worktree 清理结果族：cleaned 按 removed/downgraded 拆成真删、keep、脏降级 keep 三种，绝不合并', () => {
    const removed = classifyEvent(
      evt(1, 'task.worktree.cleaned', {
        payload: { trigger: 'accept', removed: true, policy: 'remove', downgraded: false },
      }),
    );
    assert.deepEqual(removed, {
      kind: 'worktree',
      variant: 'removed',
      retryable: false,
      policy: 'remove',
    });

    const kept = classifyEvent(
      evt(2, 'task.worktree.cleaned', {
        payload: { trigger: 'accept', removed: false, policy: 'keep', downgraded: false },
      }),
    );
    assert.deepEqual(kept, {
      kind: 'worktree',
      variant: 'kept',
      retryable: false,
      policy: 'keep',
    });

    const dirty = classifyEvent(
      evt(3, 'task.worktree.cleaned', {
        payload: {
          trigger: 'cancel',
          removed: false,
          policy: 'remove',
          downgraded: true,
          downgradeReason: '工作区有未提交改动',
        },
      }),
    );
    assert.deepEqual(dirty, {
      kind: 'worktree',
      variant: 'kept_downgraded',
      retryable: false,
      policy: 'remove',
      downgradeReason: '工作区有未提交改动',
    });

    // 三种形态必须两两可辨识
    const variants = new Set(
      [removed, kept, dirty].map((shape) => (shape.kind === 'worktree' ? shape.variant : '')),
    );
    assert.equal(variants.size, 3);
  });

  it('worktree 家族其余成员：created、执行期降级、cleanup_failed（可重试）、handoff_unhealthy', () => {
    assert.deepEqual(classifyEvent(evt(1, 'task.worktree.created')), {
      kind: 'worktree',
      variant: 'created',
      retryable: false,
    });
    assert.deepEqual(
      classifyEvent(
        evt(2, 'task.worktree.downgraded', {
          payload: { detail: '有未提交改动', previousPolicy: 'remove', downgradedTo: 'keep' },
        }),
      ),
      {
        kind: 'worktree',
        variant: 'downgraded',
        retryable: false,
        downgradeReason: '有未提交改动',
      },
    );
    // cleanup_failed 是非终态，形态上必须标可重试
    assert.deepEqual(
      classifyEvent(
        evt(3, 'task.worktree.cleanup_failed', {
          payload: { trigger: 'accept', policy: 'remove', error: 'EBUSY' },
        }),
      ),
      { kind: 'worktree', variant: 'cleanup_failed', retryable: true, policy: 'remove' },
    );
    assert.deepEqual(classifyEvent(evt(4, 'task.worktree.handoff_unhealthy')), {
      kind: 'worktree',
      variant: 'handoff_unhealthy',
      retryable: false,
    });
  });

  it('人工介入生效族：排队插话与打断分形态，暂停/改派收口/撤单/急停各有变体', () => {
    assert.deepEqual(
      classifyEvent(
        evt(1, 'task.thread.message', { payload: { kind: 'human', interrupt: false } }),
      ),
      { kind: 'intervention', variant: 'human_message' },
    );
    assert.deepEqual(
      classifyEvent(
        evt(2, 'task.thread.message', { payload: { kind: 'human', interrupt: true } }),
      ),
      { kind: 'intervention', variant: 'human_interrupt' },
    );
    // Agent 间消息不是人工介入——kind 不是 human 就归通用 task 域
    assert.deepEqual(
      classifyEvent(evt(3, 'task.thread.message', { payload: { kind: 'inform' } })),
      { kind: 'generic', domain: 'task' },
    );

    assert.deepEqual(classifyEvent(evt(4, 'task.thread.message_undelivered')), {
      kind: 'intervention',
      variant: 'message_undelivered',
    });
    assert.deepEqual(classifyEvent(evt(5, 'agent.turn.interrupted')), {
      kind: 'intervention',
      variant: 'turn_interrupted',
    });
    assert.deepEqual(classifyEvent(evt(6, 'task.lifecycle.paused')), {
      kind: 'intervention',
      variant: 'paused',
    });
    assert.deepEqual(
      classifyEvent(
        evt(7, 'task.lifecycle.reassigned', { payload: { notificationState: 'pending' } }),
      ),
      { kind: 'intervention', variant: 'reassigned', notificationState: 'pending' },
    );
    assert.deepEqual(
      classifyEvent(evt(8, 'task.lifecycle.reassign_notifications_completed')),
      { kind: 'intervention', variant: 'reassign_completed' },
    );
    // pending + rolled_back 即"改派已撤销"，组件靠这两个变体就能收口，不必等 completed
    assert.deepEqual(classifyEvent(evt(9, 'task.lifecycle.reassign_rolled_back')), {
      kind: 'intervention',
      variant: 'reassign_rolled_back',
    });
    assert.deepEqual(classifyEvent(evt(10, 'task.lifecycle.cancelled')), {
      kind: 'intervention',
      variant: 'cancelled',
    });
    assert.deepEqual(classifyEvent(evt(11, 'emergency.stop.completed')), {
      kind: 'intervention',
      variant: 'emergency_stop',
    });
  });

  it('resume/retry 走 task.status.changed(trigger)：人侧触发器算介入，机器触发器归通用', () => {
    for (const trigger of ['pause_task', 'resume_task', 'retry_task', 'reassign_task', 'cancel_task']) {
      assert.deepEqual(
        classifyEvent(evt(1, 'task.status.changed', { payload: { from: 'paused', to: 'assigned', trigger } })),
        { kind: 'intervention', variant: 'status_changed', trigger },
        `人侧触发器 ${trigger} 应归介入族`,
      );
    }
    for (const trigger of ['ack_task', 'submit_task', 'accept_result', 'redispatch', 'block_task']) {
      assert.deepEqual(
        classifyEvent(evt(2, 'task.status.changed', { payload: { from: 'assigned', to: 'in_progress', trigger } })),
        { kind: 'generic', domain: 'task' },
        `机器触发器 ${trigger} 不该冒充人工介入`,
      );
    }
  });

  it('审批四档 outcome 两两可辨识：timeout 与 kernel_shutdown 都不是放行', () => {
    const shapes = (['approved', 'rejected', 'timeout', 'kernel_shutdown'] as const).map(
      (outcome) =>
        classifyEvent(evt(1, 'approval.request.decided', { payload: { outcome } })),
    );
    assert.deepEqual(shapes, [
      { kind: 'approval', outcome: 'approved', released: true },
      { kind: 'approval', outcome: 'rejected', released: false },
      { kind: 'approval', outcome: 'timeout', released: false },
      { kind: 'approval', outcome: 'kernel_shutdown', released: false },
    ]);

    // 未知 outcome 不许猜——落回通用形态让 GUI 展示原始 payload
    assert.deepEqual(
      classifyEvent(evt(2, 'approval.request.decided', { payload: { outcome: 'wat' } })),
      { kind: 'generic', domain: 'approval' },
    );
  });

  it('家族之外的事件落回 generic，按域分组', () => {
    assert.deepEqual(classifyEvent(evt(1, 'kernel.daemon.started')), {
      kind: 'generic',
      domain: 'kernel',
    });
    assert.deepEqual(classifyEvent(evt(2, 'team.channel.message')), {
      kind: 'generic',
      domain: 'team',
    });
    assert.deepEqual(classifyEvent(evt(3, 'space.member.added')), {
      kind: 'generic',
      domain: 'space',
    });
  });
});
