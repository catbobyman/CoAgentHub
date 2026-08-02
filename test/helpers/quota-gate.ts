import { CoagentError } from '../../src/shared/errors.js';
import type { VendorId } from '../../src/kernel/adapters/types.js';
import type { VendorPoolGate } from '../../src/kernel/quota/pool.js';

/**
 * 可编程的厂商池闸门替身（11 号票阶段二测试用）。
 *
 * 任务域只消费 {@link VendorPoolGate.assertDispatchAllowed}，所以替身把
 * "哪家冻了、什么时候解冻"做成两个直接可写的状态，并记录每次判冻调用——
 * "重放命中幂等缓存时**不再**判冻"这条性质只能靠调用次数断言。
 *
 * 不用真 VendorPools 的理由：真件的冻结要靠 eventLog 订阅 agent.quota.limited
 * 事件 + 能力矩阵，那是 quota-freeze.test.ts 已验的上游链路；这里要钉的是
 * 任务域的**消费侧**——闸门一拒，派单路径是不是零物化地停住。
 */
export class FakeVendorPoolGate implements VendorPoolGate {
  private readonly frozen = new Map<VendorId, number | null>();
  /** assertDispatchAllowed 的调用记录（按调用顺序）。 */
  readonly assertCalls: VendorId[] = [];

  freeze(vendor: VendorId, resetAtEpochSec: number | null = null): void {
    this.frozen.set(vendor, resetAtEpochSec);
  }

  unfreeze(vendor: VendorId): void {
    this.frozen.delete(vendor);
  }

  assertDispatchAllowed(vendor: VendorId): void {
    this.assertCalls.push(vendor);
    if (!this.frozen.has(vendor)) return;
    const resetAtEpochSec = this.frozen.get(vendor) ?? null;
    throw new CoagentError(
      'quota_frozen',
      `厂商 ${vendor} 的额度池处于冻结态（rate_limit），派单已暂停。` +
        (resetAtEpochSec !== null
          ? `预计 ${new Date(resetAtEpochSec * 1000).toISOString()} 自动解冻。`
          : '重置时间未知，需人工解冻。'),
      { details: { vendor, reason: 'rate_limit', resetAtEpochSec } },
    );
  }

  tryAcquireTurn(vendor: VendorId): boolean {
    return !this.frozen.has(vendor);
  }

  releaseTurn(_vendor: VendorId): void {
    // 11 号票评审收成 void：等位者台账在 supervisor 一侧，返回值无人消费
  }

  /** 排队计数：替身不维护快照口径，记一笔即可（默认全放行，正常路径不会走到）。 */
  adjustPending(_vendor: VendorId, _delta: number): void {}

  poolSnapshot(): ReadonlyArray<{
    vendor: VendorId;
    maxConcurrent: number;
    inFlight: number;
    pending: number;
    frozen: boolean;
    resetAtEpochSec: number | null;
  }> {
    return [...this.frozen.entries()].map(([vendor, resetAtEpochSec]) => ({
      vendor,
      maxConcurrent: 1,
      inFlight: 0,
      pending: 0,
      frozen: true,
      resetAtEpochSec,
    }));
  }
}
