import type { Express, Request, Response } from 'express';
import { CoagentError } from '../../shared/errors.js';
import { VENDOR_IDS, type VendorId } from '../adapters/types.js';

/**
 * 厂商额度池的 REST 面（11 号票阶段二；SPEC §2 约束 2、§6）。
 *
 * 两个端点：
 *   - `GET  /api/quota/pools`                    全部厂商池的当下快照（人看池状态）
 *   - `POST /api/quota/pools/:vendor/unfreeze`   人工解冻（forceUnfreeze）
 *
 * 人工解冻为什么必须有这个入口：池域的 `forceUnfreeze` 处理"resetAt 未知的冻结"
 * 这类只能人来捞的局面——不挂入口就是"设了没生效"：池冻着、通知里写着"需要人工
 * 解冻"，而人没有任何一个动作能做这件事。
 *
 * 与其他端点一样默认要内核凭据（api/auth.ts），Agent 拿不到——解冻是人对
 * 调度纪律的覆盖，不该是 Agent 自助服务。
 */

/** 路由需要的窄接口：VendorPools 天然满足，测试可以只造这两个方法。 */
export interface QuotaPoolsPort {
  poolSnapshot(): ReadonlyArray<{
    vendor: VendorId;
    maxConcurrent: number;
    inFlight: number;
    pending: number;
    frozen: boolean;
    resetAtEpochSec: number | null;
  }>;
  /** 返回 false = 该池本来就没冻着（路由据此报 conflict，而不是装作解了）。 */
  forceUnfreeze(vendor: VendorId): Promise<boolean>;
}

export interface QuotaRoutesOptions {
  quotaPools: QuotaPoolsPort;
  wrap: (handler: (req: Request, res: Response) => Promise<void> | void) => any;
}

function parseVendor(raw: string): VendorId {
  if (!(VENDOR_IDS as readonly string[]).includes(raw)) {
    throw new CoagentError(
      'invalid_request',
      `未知厂商 "${raw}"。厂商池按 ${VENDOR_IDS.join(' / ')} 分池，别的名字没有池。`,
      { details: { vendor: raw, known: [...VENDOR_IDS] } },
    );
  }
  return raw as VendorId;
}

export function registerQuotaRoutes(app: Express, options: QuotaRoutesOptions): void {
  app.get(
    '/api/quota/pools',
    options.wrap((_req: Request, res: Response) => {
      res.json({ pools: options.quotaPools.poolSnapshot() });
    }),
  );

  app.post(
    '/api/quota/pools/:vendor/unfreeze',
    options.wrap(async (req: Request, res: Response) => {
      const vendor = parseVendor(String(req.params.vendor));
      const unfrozen = await options.quotaPools.forceUnfreeze(vendor);
      if (!unfrozen) {
        // 没冻着却报"已解冻"是撒谎——人据此会以为额度真的出过事
        throw new CoagentError(
          'conflict',
          `厂商 ${vendor} 的池当前不在冻结态，无需人工解冻。` +
            `先用 GET /api/quota/pools 看当下状态；只有 frozen: true 的池这个入口才有意义。`,
          { details: { vendor, frozen: false } },
        );
      }
      // 解冻后的快照一并回给调用方：它多半正想看这家池现在的样子
      res.json({ vendor, unfrozen: true, pools: options.quotaPools.poolSnapshot() });
    }),
  );
}
