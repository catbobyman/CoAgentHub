import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { renderMessagePacket, type PendingMessage } from '../../src/kernel/prompts/injection.js';

/**
 * 「历史区 + 当前消息」的格式化（SPEC §6 的 AgentTeams 防串台协议）。
 *
 * 这是纯函数，所以用单元测试钉住格式本身；它真的被注入进 CLI 那一段在
 * test/integration/agent-lifecycle.test.ts。
 */

const message = (seq: number, text: string, actor = 'human'): PendingMessage => ({
  seq,
  text,
  actor,
  ts: `2026-07-29T0${seq}:00:00.000Z`,
});

describe('消息包格式化', () => {
  it('只有一条时原样返回，不套壳', () => {
    // 绝大多数投递是这种情形。给每一条派单都套一层"历史区/当前消息"的壳，
    // 等于让每条消息都多花几百 token，还让模型多绕一层。
    assert.equal(renderMessagePacket([], { text: '去把 A 做了' }, 'queued'), '去把 A 做了');
  });

  it('有历史时切成两段，且历史区在前', () => {
    const text = renderMessagePacket(
      [message(1, '先看看 B'), message(2, '顺便改一下 C', 'agent:agt_1')],
      { text: '现在做 D' },
      'queued',
    );

    assert.ok(text.indexOf('## 历史区') < text.indexOf('## 当前消息'), '历史区必须在前');
    assert.match(text, /共 2 条/);
    // 每条都要带来源：三条消息可能分别来自人、派单方、内核，
    // 混在一起模型会开始回答一个"混合出来的问题"
    assert.match(text, /来自 human/);
    assert.match(text, /来自 agent:agt_1/);
    assert.ok(text.indexOf('先看看 B') < text.indexOf('顺便改一下 C'), '历史区按时间先后');
    assert.ok(text.indexOf('顺便改一下 C') < text.indexOf('## 当前消息'));
    assert.match(text, /现在做 D/);
    // 必须明说历史区是上下文，否则模型会把最后一条当成唯一指令，把前面的跳过
    assert.match(text, /上下文/);
    assert.match(text, /以最靠后的为准/);
  });

  it('排队与补投的措辞不同：一个是"你忙着"，一个是"你不在"', () => {
    const queued = renderMessagePacket([message(1, '甲')], { text: '乙' }, 'queued');
    const redelivered = renderMessagePacket([message(1, '甲')], { text: '乙' }, 'redelivered');
    assert.match(queued, /正在跑上一个回合/);
    assert.match(redelivered, /不在线时到达/);
    assert.notEqual(queued, redelivered);
  });

  it('补投没有"当前消息"时明说要接着干，不留一个空段落', () => {
    // 不说清楚的话，模型会读完历史区然后停在那儿等一个永远不来的指令 ——
    // 而平台这边看到的是"唤醒了它，它什么也没做"
    const text = renderMessagePacket(
      [message(1, '甲'), message(2, '乙')],
      null,
      'redelivered',
    );
    assert.match(text, /## 当前消息/);
    assert.match(text, /没有新的指令/);
    assert.match(text, /接着把该做的事做完/);
  });

  it('没有任何消息时返回空串，调用方据此不去注入', () => {
    assert.equal(renderMessagePacket([], null, 'queued'), '');
  });
});
