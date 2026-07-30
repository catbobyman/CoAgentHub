import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_LOOP_GUARD_SETTINGS,
  evaluateLoopGuard,
} from '../../src/kernel/tasks/loop-guard.js';

/**
 * 防循环三段式的纯判断（21 号票）。这里只测判定本身——两个计数值的自增与重置
 * 由 TaskStore 经数据库原子完成，集成测试见 test/integration/task-service.test.ts。
 */

describe('evaluateLoopGuard：TTL 先判、预算后判', () => {
  it('两者都在限内：不触发', () => {
    const verdict = evaluateLoopGuard({ chainDepth: 1, noProgressCount: 1 });
    assert.deepEqual(verdict, { tripped: false });
  });

  it('恰好等于上限时仍不触发（严格大于才算撞线）', () => {
    const verdict = evaluateLoopGuard({
      chainDepth: DEFAULT_LOOP_GUARD_SETTINGS.maxChainDepth,
      noProgressCount: DEFAULT_LOOP_GUARD_SETTINGS.maxNoProgressMessages,
    });
    assert.deepEqual(verdict, { tripped: false });
  });

  it('链深超过上限：报 chain_ttl', () => {
    const counts = { chainDepth: 7, noProgressCount: 7 };
    const verdict = evaluateLoopGuard(counts);
    assert.deepEqual(verdict, { tripped: true, breach: 'chain_ttl', counts });
  });

  it('只有预算超限（链深在限内，说明期间被人发起的消息多次重开新链）：报 no_progress_budget', () => {
    const counts = { chainDepth: 3, noProgressCount: 21 };
    const verdict = evaluateLoopGuard(counts);
    assert.deepEqual(verdict, { tripped: true, breach: 'no_progress_budget', counts });
  });

  it('两者同时撞上：报 chain_ttl，不是 no_progress_budget（TTL 更接近根因）', () => {
    const counts = { chainDepth: 7, noProgressCount: 21 };
    const verdict = evaluateLoopGuard(counts);
    assert.equal(verdict.tripped, true);
    assert.ok(verdict.tripped);
    assert.equal(verdict.breach, 'chain_ttl');
  });

  it('自定义上限：按注入的 settings 判断，不是硬编码默认值', () => {
    const settings = { maxChainDepth: 2, maxNoProgressMessages: 3 };
    assert.deepEqual(evaluateLoopGuard({ chainDepth: 2, noProgressCount: 2 }, settings), {
      tripped: false,
    });
    assert.deepEqual(evaluateLoopGuard({ chainDepth: 3, noProgressCount: 2 }, settings), {
      tripped: true,
      breach: 'chain_ttl',
      counts: { chainDepth: 3, noProgressCount: 2 },
    });
  });

  it('默认值：maxNoProgressMessages 明显大于 maxChainDepth（否则 TTL 永远走不到）', () => {
    assert.ok(
      DEFAULT_LOOP_GUARD_SETTINGS.maxNoProgressMessages > DEFAULT_LOOP_GUARD_SETTINGS.maxChainDepth * 2,
    );
  });
});
