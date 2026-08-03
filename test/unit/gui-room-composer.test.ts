import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { RoomTarget } from '../../gui/src/api/contract.js';
import {
  CHANNEL_MODES,
  composerRequest,
  composerSpec,
  roomFilter,
  roomOpenInput,
  roomSubscriptionId,
  mentionOptionsOf,
  type ComposerSend,
  type ComposerSpec,
  type ApiRequestPlan,
} from '../../gui/src/room/room-logic.js';

/**
 * composer 档位规则与请求体映射（16 号票交付物 7 的判决表）。
 *
 * 守的是哪条路：
 * - task 有 interrupt、conversation 刻意没有、team 三档互斥且无 interrupt——
 *   这是 15/26 号票的裁决，形态错了就是"被否的路线复活"；
 * - 后端全 strictObject：多一个字段就是 400，所以请求体用 deepEqual 锁**全形**，
 *   多带 mention/coordinator/interrupt 键会被这里当场抓住。
 */
describe('GUI 房间 composer（target × 档位判决表）', () => {
  it('判决表：三种目标的 composer 形态', () => {
    const CASES: Array<{ target: RoomTarget; expected: ComposerSpec }> = [
      {
        target: { kind: 'task', id: 'tsk_1' },
        expected: { form: 'task', hasInterrupt: true, channelModes: null },
      },
      {
        target: { kind: 'conversation', id: 'conv_1' },
        expected: { form: 'conversation', hasInterrupt: false, channelModes: null },
      },
      {
        target: { kind: 'team', name: 'core' },
        expected: {
          form: 'team',
          hasInterrupt: false,
          channelModes: ['publish', 'mention', 'coordinator'],
        },
      },
    ];
    for (const { target, expected } of CASES) {
      assert.deepEqual(composerSpec(target), expected, `target=${JSON.stringify(target)}`);
    }
  });

  it('三档顺序即 UI 展示顺序，默认档必须是 publish（26 号票：默认不唤醒任何人）', () => {
    assert.deepEqual([...CHANNEL_MODES], ['publish', 'mention', 'coordinator']);
    assert.equal(CHANNEL_MODES[0], 'publish');
  });

  it('判决表：发送意图 → 请求计划（路径 + 请求体全形 deepEqual）', () => {
    const CASES: Array<{ send: ComposerSend; expected: ApiRequestPlan }> = [
      {
        send: { kind: 'task', taskId: 'tsk_1', text: '排队一句', interrupt: false },
        expected: { path: '/api/tasks/tsk_1/messages', body: { text: '排队一句', interrupt: false } },
      },
      {
        send: { kind: 'task', taskId: 'tsk_1', text: '停一下', interrupt: true },
        expected: { path: '/api/tasks/tsk_1/messages', body: { text: '停一下', interrupt: true } },
      },
      {
        // conversation 刻意没有 interrupt：请求体里连键都不许出现
        send: { kind: 'conversation', conversationId: 'conv_9', text: '会话发言' },
        expected: { path: '/api/conversations/conv_9/messages', body: { text: '会话发言' } },
      },
      {
        // publish 档：不带 mention / coordinator 键（strictObject 下多给就 400）
        send: { kind: 'team', team: 'core', text: '公告一条', mode: 'publish' },
        expected: { path: '/api/teams/core/messages', body: { text: '公告一条' } },
      },
      {
        send: { kind: 'team', team: 'core', text: '点名', mode: 'mention', mention: 'worker-a' },
        expected: { path: '/api/teams/core/messages', body: { text: '点名', mention: 'worker-a' } },
      },
      {
        send: { kind: 'team', team: 'core', text: '请协调', mode: 'coordinator' },
        expected: { path: '/api/teams/core/messages', body: { text: '请协调', coordinator: true } },
      },
    ];
    for (const { send, expected } of CASES) {
      assert.deepEqual(composerRequest(send), expected, `send=${JSON.stringify(send)}`);
    }
  });

  it('路径参数走 encodeURIComponent（id 里出现分隔符不许拼进路由段）', () => {
    const plan = composerRequest({ kind: 'task', taskId: 'a/b:c', text: 'x', interrupt: false });
    assert.equal(plan.path, '/api/tasks/a%2Fb%3Ac/messages');
    const teamPlan = composerRequest({ kind: 'team', team: '核心组', text: 'x', mode: 'publish' });
    assert.equal(teamPlan.path, `/api/teams/${encodeURIComponent('核心组')}/messages`);
  });

  it('空文本与 mention 档缺成员：报错而不是发出去（设了没生效是红线，静默吞更是）', () => {
    assert.throws(() => composerRequest({ kind: 'task', taskId: 't', text: '   ', interrupt: false }));
    assert.throws(() =>
      composerRequest({ kind: 'team', team: 'core', text: 'hi', mode: 'mention', mention: '  ' }),
    );
  });

  it('订阅装配：id 按目标唯一，filter 与 EventLog.query 同义，since=0 从头补收', () => {
    const task: RoomTarget = { kind: 'task', id: 'tsk_1' };
    const conversation: RoomTarget = { kind: 'conversation', id: 'conv_1' };
    const team: RoomTarget = { kind: 'team', name: 'core' };

    assert.equal(roomSubscriptionId(task), 'room:task:tsk_1');
    assert.equal(roomSubscriptionId(conversation), 'room:conversation:conv_1');
    assert.equal(roomSubscriptionId(team), 'room:team:core');

    assert.deepEqual(roomFilter(task), { taskId: 'tsk_1' });
    assert.deepEqual(roomFilter(conversation), { conversationId: 'conv_1' });
    assert.deepEqual(roomFilter(team), { teamId: 'core' });

    assert.deepEqual(roomOpenInput(task), {
      id: 'room:task:tsk_1',
      filter: { taskId: 'tsk_1' },
      since: 0,
    });
  });

  it('@ 候选来自**活实例**而不是成员位——内核只按 agent.id/name 找人', () => {
    // GET /api/teams/:name 的真实形状：members[].name 是团队资产里的成员位，
    // 实例化出来的 Agent 另有 id 与名字（约定是 <团队>-<成员位>）。
    const options = mentionOptionsOf({
      members: [
        { name: 'lead', instances: [] },
        { name: 'dev', instances: [{ id: 'agt_1', name: 'frontend-dev' }] },
      ],
      unmatchedInstances: [{ id: 'agt_9', name: '临时工' }],
    });

    // 成员位 dev 本身绝不能出现在 value 里：拿它去 @，内核一个人也找不到，
    // 消息只落库不唤醒（teams/service.ts 按 agent.id === mention || agent.name === mention 找）。
    assert.deepEqual(
      options.map((option) => option.value),
      ['agt_1', 'agt_9'],
    );
    assert.deepEqual(options[0], { value: 'agt_1', agent: 'frontend-dev', slot: 'dev' });
    // 没起实例的成员位不进候选：给一个点了必然未投递的选项，比不给更糟
    assert.equal(
      options.some((option) => option.slot === 'lead'),
      false,
    );
  });
});
