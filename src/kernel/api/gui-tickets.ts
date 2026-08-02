import { randomBytes } from 'node:crypto';

/**
 * 一次性 GUI bootstrap ticket（16 号票，裁决见 `.scratch/v1/design/16-gui-credentials.md`）。
 *
 * ## 它解决什么
 *
 * 浏览器取 HTML 发不出 Authorization 头，所以"第一口凭据"只能坐在 URL 里进浏览器。
 * 但 URL 会永久留在浏览器历史库——裸 kernel token 进 URL 等于把令牌抄一份到一个
 * 平台管不到的存储里。ticket 把这条路收窄成：**一次性**（核销即失效，历史里的
 * URL 事后无害）+ **短时效**（没被消费的 ticket 不该一直躺着有效）+ **凭 Bearer
 * 才换得出**（`POST /api/gui/tickets` 走默认鉴权，Agent 的 mcp token 换不出来）。
 *
 * ## 为什么在内存里
 *
 * ticket 的生命周期从 `coagent gui` 敲下到浏览器弹出，量级是秒；守护重启丢掉
 * 未消费的 ticket 是**正确**行为而不是缺陷——重启后旧 URL 本来就不该再能换会话。
 * 落库反而会造出"重启前 mint 的 ticket 重启后还能用"这种没人要的语义。
 */

/** ticket 有效期。覆盖"CLI 打印 URL → 用户手动复制到浏览器"的慢路径，再宽就没意义了。 */
export const GUI_TICKET_TTL_MS = 120_000;

export class GuiTicketStore {
  private readonly tickets = new Map<string, number>();
  private readonly now: () => number;

  constructor(options: { now?: () => number } = {}) {
    this.now = options.now ?? Date.now;
  }

  mint(): { ticket: string; expiresAt: Date } {
    this.sweep();
    const ticket = randomBytes(32).toString('hex');
    const expiresAtMs = this.now() + GUI_TICKET_TTL_MS;
    this.tickets.set(ticket, expiresAtMs);
    return { ticket, expiresAt: new Date(expiresAtMs) };
  }

  /** 核销。成功即删除——同一张 ticket 第二次一定失败。 */
  redeem(ticket: string): boolean {
    this.sweep();
    const expiresAtMs = this.tickets.get(ticket);
    if (expiresAtMs === undefined) return false;
    this.tickets.delete(ticket);
    return this.now() <= expiresAtMs;
  }

  /** 仅供测试断言"不无界增长"。 */
  get size(): number {
    return this.tickets.size;
  }

  private sweep(): void {
    const nowMs = this.now();
    for (const [ticket, expiresAtMs] of this.tickets) {
      if (expiresAtMs < nowMs) this.tickets.delete(ticket);
    }
  }
}
