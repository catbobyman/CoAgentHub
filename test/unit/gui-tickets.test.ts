import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { GuiTicketStore, GUI_TICKET_TTL_MS } from '../../src/kernel/api/gui-tickets.js';

/**
 * 一次性 GUI bootstrap ticket（16 号票，裁决见 .scratch/v1/design/16-gui-credentials.md）。
 *
 * ticket 是"第一口凭据"的运输形态：`coagent gui` 持 Bearer 换它，浏览器拿它换
 * httpOnly cookie。它必须**一次性**（浏览器历史里的 URL 事后无害）且**短时效**
 * （没被消费的 ticket 不该永久有效）。时钟可注入——过期语义要能确定性地测，
 * 不许 sleep。
 */

describe('GuiTicketStore', () => {
  it('mint 出的 ticket 能且只能核销一次（浏览器历史里的 URL 事后无害）', () => {
    const store = new GuiTicketStore();
    const { ticket } = store.mint();
    assert.equal(store.redeem(ticket), true);
    assert.equal(store.redeem(ticket), false, '第二次核销必须失败');
  });

  it('没 mint 过的值核销失败（不存在"猜中即通过"）', () => {
    const store = new GuiTicketStore();
    store.mint();
    assert.equal(store.redeem('made-up-ticket-value'), false);
    assert.equal(store.redeem(''), false);
  });

  it('每次 mint 的值都不同，且足够长（不可猜）', () => {
    const store = new GuiTicketStore();
    const a = store.mint().ticket;
    const b = store.mint().ticket;
    assert.notEqual(a, b);
    assert.ok(a.length >= 32, `ticket 太短：${a.length}`);
  });

  it('过期的 ticket 核销失败（注入时钟，确定性验证）', () => {
    let nowMs = 1_000_000;
    const store = new GuiTicketStore({ now: () => nowMs });
    const { ticket, expiresAt } = store.mint();
    assert.equal(expiresAt.getTime(), nowMs + GUI_TICKET_TTL_MS);

    nowMs += GUI_TICKET_TTL_MS + 1;
    assert.equal(store.redeem(ticket), false, '过了 TTL 必须失效');
  });

  it('临期的 ticket 还能用（边界取"未超过"而不是"严格小于一半"之类的私货）', () => {
    let nowMs = 1_000_000;
    const store = new GuiTicketStore({ now: () => nowMs });
    const { ticket } = store.mint();
    nowMs += GUI_TICKET_TTL_MS;
    assert.equal(store.redeem(ticket), true);
  });

  it('过期条目会被顺手清掉，不随 mint 次数无界增长', () => {
    let nowMs = 1_000_000;
    const store = new GuiTicketStore({ now: () => nowMs });
    for (let i = 0; i < 50; i += 1) store.mint();
    nowMs += GUI_TICKET_TTL_MS + 1;
    store.mint(); // 触发一次清扫
    assert.ok(store.size <= 1, `过期条目该被清掉，实存 ${store.size}`);
  });
});
