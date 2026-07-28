import { describe, it, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createTestDb, type TestDb } from '../helpers/db.js';
import { EventLog } from '../../src/kernel/events/event-log.js';

let harness: TestDb;
let log: EventLog;

before(async () => {
  harness = await createTestDb();
});
after(async () => {
  await harness?.close();
});
beforeEach(async () => {
  await harness.db.query('TRUNCATE events RESTART IDENTITY');
  log = new EventLog(harness.db);
});

describe('事件日志：追加与读取', () => {
  it('追加事件返回完整记录，seq 单调递增，id 带 evt_ 前缀', async () => {
    const a = await log.append({ type: 'kernel.daemon.started', teamId: 'tem_1' });
    const b = await log.append({ type: 'kernel.daemon.ready', teamId: 'tem_1' });

    assert.match(a.id, /^evt_/);
    assert.equal(typeof a.seq, 'number');
    assert.ok(b.seq > a.seq, 'seq 必须单调递增，WS 补收游标依赖它');
    assert.equal(a.type, 'kernel.daemon.started');
    assert.ok(!Number.isNaN(Date.parse(a.ts)), 'ts 应是可解析的 ISO 时间');
  });

  it('actor 默认为 kernel，payload 默认为空对象', async () => {
    const e = await log.append({ type: 'kernel.test' });
    assert.equal(e.actor, 'kernel');
    assert.deepEqual(e.payload, {});
  });

  it('payload 原样往返，含嵌套结构与中文', async () => {
    const payload = { text: '任务已派发', nested: { list: [1, 2, 3], ok: true }, nil: null };
    const written = await log.append({ type: 'task.delegated', payload });
    const [read] = await log.query({ types: ['task.delegated'] });
    assert.deepEqual(written.payload, payload);
    assert.deepEqual(read!.payload, payload);
  });
});

describe('事件关联字段与视图投影 (SPEC §7)', () => {
  it('五个关联字段都能写入并读回，未提供的为 null', async () => {
    const e = await log.append({
      type: 'agent.message',
      teamId: 'tem_core',
      projectId: 'prj_007',
      taskId: 'tsk_042',
      conversationId: 'cnv_001',
      agentId: 'agt_009',
    });
    assert.equal(e.teamId, 'tem_core');
    assert.equal(e.projectId, 'prj_007');
    assert.equal(e.taskId, 'tsk_042');
    assert.equal(e.conversationId, 'cnv_001');
    assert.equal(e.agentId, 'agt_009');

    const bare = await log.append({ type: 'kernel.tick' });
    assert.equal(bare.teamId, null);
    assert.equal(bare.projectId, null);
    assert.equal(bare.taskId, null);
    assert.equal(bare.conversationId, null);
    assert.equal(bare.agentId, null);
  });

  it('消息只存一份，各视图按字段过滤投影出各自的流', async () => {
    // 一条团队频道消息，同时属于某项目某任务 —— 只写一次
    await log.append({
      type: 'agent.message',
      teamId: 'tem_core',
      projectId: 'prj_007',
      taskId: 'tsk_042',
      payload: { text: '限流中间件已就位' },
    });
    // 同团队另一条，不属于该项目
    await log.append({ type: 'agent.message', teamId: 'tem_core', payload: { text: '闲聊' } });
    // 别的团队
    await log.append({ type: 'agent.message', teamId: 'tem_other', projectId: 'prj_007' });

    const total = await log.query({});
    assert.equal(total.length, 3, '底层只有三条记录，没有为投影复制消息');

    // 团队页 = 完整频道
    assert.equal((await log.query({ teamId: 'tem_core' })).length, 2);
    // 项目活动页 = 按 project_id 投影（跨团队）
    assert.equal((await log.query({ projectId: 'prj_007' })).length, 2);
    // 任务线程
    assert.equal((await log.query({ taskId: 'tsk_042' })).length, 1);
    // 交集过滤
    assert.equal((await log.query({ teamId: 'tem_core', projectId: 'prj_007' })).length, 1);
  });

  it('按 agent_id 投影（coagent watch agent:<id> 依赖）', async () => {
    await log.append({ type: 'agent.output', agentId: 'agt_1' });
    await log.append({ type: 'agent.output', agentId: 'agt_2' });
    const rows = await log.query({ agentId: 'agt_1' });
    assert.equal(rows.length, 1);
    assert.equal(rows[0]!.agentId, 'agt_1');
  });
});

describe('事件日志：游标与分页', () => {
  it('since 是排他游标，只返回其后的事件', async () => {
    const a = await log.append({ type: 'e.1' });
    const b = await log.append({ type: 'e.2' });
    const c = await log.append({ type: 'e.3' });

    const after = await log.query({ since: a.seq });
    assert.deepEqual(after.map((e) => e.seq), [b.seq, c.seq]);
    assert.deepEqual((await log.query({ since: c.seq })), []);
  });

  it('默认按 seq 升序；desc 取最近 N 条', async () => {
    for (let i = 0; i < 5; i++) await log.append({ type: `e.${i}` });
    const asc = await log.query({});
    assert.deepEqual(asc.map((e) => e.type), ['e.0', 'e.1', 'e.2', 'e.3', 'e.4']);
    const desc = await log.query({ order: 'desc', limit: 2 });
    assert.deepEqual(desc.map((e) => e.type), ['e.4', 'e.3']);
  });

  it('limit 有上限，防止一次拖垮全库', async () => {
    for (let i = 0; i < 5; i++) await log.append({ type: 'e' });
    assert.equal((await log.query({ limit: 2 })).length, 2);
    assert.equal((await log.query({ limit: 999999 })).length, 5);
  });

  it('latestSeq 空库返回 0，用作订阅起点', async () => {
    assert.equal(await log.latestSeq(), 0);
    const e = await log.append({ type: 'e' });
    assert.equal(await log.latestSeq(), e.seq);
  });
});

describe('事件日志：幂等 (SPEC §10 客户端幂等键)', () => {
  it('同一 idempotencyKey 重复追加只落一条，返回同一事件', async () => {
    const first = await log.append({ type: 'task.delegated', idempotencyKey: 'k-1' });
    const second = await log.append({ type: 'task.delegated', idempotencyKey: 'k-1' });

    assert.equal(second.id, first.id);
    assert.equal(second.seq, first.seq);
    assert.equal((await log.query({})).length, 1);
  });

  it('幂等命中不重复广播，订阅者只收到一次', async () => {
    const seen: string[] = [];
    log.subscribe((e) => seen.push(e.id));
    await log.append({ type: 'x', idempotencyKey: 'k-2' });
    await log.append({ type: 'x', idempotencyKey: 'k-2' });
    assert.equal(seen.length, 1);
  });

  it('无幂等键的事件互不冲突', async () => {
    await log.append({ type: 'x' });
    await log.append({ type: 'x' });
    assert.equal((await log.query({})).length, 2);
  });
});

describe('事件日志：进程内订阅（WS 实时推送的底座）', () => {
  it('append 后同步通知订阅者，内容与落库记录一致', async () => {
    const seen: any[] = [];
    log.subscribe((e) => seen.push(e));
    const written = await log.append({ type: 'agent.message', taskId: 'tsk_1', payload: { t: 1 } });

    assert.equal(seen.length, 1);
    assert.deepEqual(seen[0], written);
  });

  it('退订后不再收到事件', async () => {
    const seen: any[] = [];
    const off = log.subscribe((e) => seen.push(e));
    await log.append({ type: 'a' });
    off();
    await log.append({ type: 'b' });
    assert.equal(seen.length, 1);
  });

  it('单个订阅者抛错不影响其他订阅者与写入', async () => {
    const seen: string[] = [];
    log.subscribe(() => {
      throw new Error('订阅者炸了');
    });
    log.subscribe((e) => seen.push(e.type));
    await assert.doesNotReject(log.append({ type: 'a' }));
    assert.deepEqual(seen, ['a']);
  });
});

describe('事件日志：持久性（守护进程重启后事件不丢）', () => {
  it('丢弃 EventLog 实例重建后仍读得到全部历史（真相在 PG）', async () => {
    await log.append({ type: 'before.restart', taskId: 'tsk_1', payload: { n: 1 } });
    await log.append({ type: 'before.restart', taskId: 'tsk_1', payload: { n: 2 } });

    // 模拟内核重启：进程内状态（订阅者、缓存）全丢，只剩数据库
    const revived = new EventLog(harness.db);
    const rows = await revived.query({ taskId: 'tsk_1' });
    assert.equal(rows.length, 2);
    assert.deepEqual(rows.map((r) => r.payload), [{ n: 1 }, { n: 2 }]);
  });
});
