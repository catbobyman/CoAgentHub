import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createTestDb, type TestDb } from '../helpers/db.js';
import { EventLog } from '../../src/kernel/events/event-log.js';
import type { KernelEvent } from '../../src/kernel/events/types.js';
import { ACTOR_KERNEL } from '../../src/kernel/events/types.js';
import { createApiServer, type ApiServer } from '../../src/kernel/api/server.js';
import { AGENT_EVENT_TYPES, NOTIFICATION_EVENT_TYPES } from '../../src/kernel/agents/events.js';
import { VendorPools } from '../../src/kernel/quota/pool.js';
import type { AdapterCapabilities } from '../../src/kernel/adapters/types.js';
import { TEST_AUTH, authFetch } from '../helpers/api-auth.js';

/**
 * 厂商额度池的 REST 面（11 号票阶段二）：
 *
 *   GET  /api/quota/pools                   快照（人看池状态）
 *   POST /api/quota/pools/:vendor/unfreeze  人工解冻；未冻结报错；未知厂商报错
 *
 * 池用真 VendorPools（冻结经事件消费者真走一遍），HTTP 层是真的 listen——
 * "入口挂了没挂、鉴权管不管用"只有真打一遍才算数。
 */

const CAPS: AdapterCapabilities = {
  processModel: 'resident',
  resume: 'session-id',
  sessionScopedToCwd: true,
  perOperationApproval: false,
  interrupt: true,
  sandbox: 'os-level',
  rateLimitSignal: 'events',
  mcpInjection: 'config-flag',
  subagentAttribution: false,
  additionalDirectories: 'flag',
};

let testDb: TestDb;
let eventLog: EventLog;
let pools: VendorPools;
let detach: (() => void) | null = null;
let server: ApiServer;
let base: string;
let clock: number;

beforeEach(async () => {
  testDb = await createTestDb();
  eventLog = new EventLog(testDb.db);
  clock = Date.now();
  pools = new VendorPools({
    eventLog,
    maxConcurrent: { 'claude-code': 3, codex: 2, kimi: 2 },
    capabilitiesOf: () => CAPS,
    now: () => clock,
  });
  detach = pools.attach();
  server = createApiServer({
    eventLog,
    version: '0.1.0-test',
    auth: TEST_AUTH,
    quotaPools: pools,
  });
  const { port } = await server.listen({ host: '127.0.0.1', port: 0 });
  base = `http://127.0.0.1:${port}`;
});

afterEach(async () => {
  detach?.();
  detach = null;
  await server?.close();
  await testDb?.close();
});

async function waitForEvents(
  predicate: (events: KernelEvent[]) => boolean,
  label: string,
  timeoutMs = 5000,
): Promise<KernelEvent[]> {
  const deadline = Date.now() + timeoutMs;
  let events: KernelEvent[] = [];
  for (;;) {
    events = await eventLog.query({ limit: 1000 });
    if (predicate(events)) return events;
    if (Date.now() > deadline) assert.fail(`等待「${label}」超时`);
    await new Promise((r) => setTimeout(r, 30));
  }
}

async function freezeClaude(resetAtEpochSec: number | null): Promise<void> {
  await eventLog.append({
    type: AGENT_EVENT_TYPES.quotaLimited,
    actor: ACTOR_KERNEL,
    payload: { vendor: 'claude-code', exhausted: true, resetAtEpochSec, reason: 'five_hour' },
  });
  await waitForEvents(
    (list) => list.some((e) => e.type === NOTIFICATION_EVENT_TYPES.quotaFrozen),
    'notification.quota.frozen',
  );
}

describe('GET /api/quota/pools', () => {
  it('返回三家池的当下快照', async () => {
    const res = await authFetch(`${base}/api/quota/pools`);
    assert.equal(res.status, 200);
    const body = (await res.json()) as { pools: Array<Record<string, unknown>> };
    assert.equal(body.pools.length, 3, '三家池一家都不能少');
    const claude = body.pools.find((p) => p.vendor === 'claude-code')!;
    assert.deepEqual(claude, {
      vendor: 'claude-code',
      maxConcurrent: 3,
      inFlight: 0,
      pending: 0,
      frozen: false,
      resetAtEpochSec: null,
    });
  });

  it('不带凭据 → 401（解冻与池状态都不对 Agent 敞开）', async () => {
    const res = await fetch(`${base}/api/quota/pools`);
    assert.equal(res.status, 401);
  });
});

describe('POST /api/quota/pools/:vendor/unfreeze', () => {
  it('冻结的池人工解冻成功，返回解冻后的快照', async () => {
    await freezeClaude(null);
    const res = await authFetch(`${base}/api/quota/pools/claude-code/unfreeze`, {
      method: 'POST',
    });
    assert.equal(res.status, 200);
    const body = (await res.json()) as {
      vendor: string;
      unfrozen: boolean;
      pools: Array<Record<string, unknown>>;
    };
    assert.equal(body.vendor, 'claude-code');
    assert.equal(body.unfrozen, true);
    const claude = body.pools.find((p) => p.vendor === 'claude-code')!;
    assert.equal(claude.frozen, false);
    // 解冻通知是真件发出来的——收件箱里该有一条 quota.unfrozen
    await waitForEvents(
      (list) => list.some((e) => e.type === NOTIFICATION_EVENT_TYPES.quotaUnfrozen),
      'notification.quota.unfrozen',
    );
  });

  it('未冻结的池报 conflict，而不是装作解了', async () => {
    const res = await authFetch(`${base}/api/quota/pools/codex/unfreeze`, { method: 'POST' });
    assert.equal(res.status, 409);
    const body = (await res.json()) as { error: { code: string } };
    assert.equal(body.error.code, 'conflict');
  });

  it('未知厂商报 invalid_request', async () => {
    const res = await authFetch(`${base}/api/quota/pools/not-a-vendor/unfreeze`, {
      method: 'POST',
    });
    assert.equal(res.status, 400);
    const body = (await res.json()) as { error: { code: string } };
    assert.equal(body.error.code, 'invalid_request');
  });

  it('不带凭据 → 401', async () => {
    const res = await fetch(`${base}/api/quota/pools/claude-code/unfreeze`, { method: 'POST' });
    assert.equal(res.status, 401);
  });
});
