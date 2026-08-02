import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createTestDb, type TestDb } from '../helpers/db.js';
import { removeTempDir } from '../helpers/tmpdir.js';
import { EventLog } from '../../src/kernel/events/event-log.js';
import { AgentSupervisor } from '../../src/kernel/agents/supervisor.js';
import { AGENT_EVENT_TYPES, NOTIFICATION_EVENT_TYPES } from '../../src/kernel/agents/events.js';
import { createAdapterRegistry } from '../../src/kernel/adapters/registry.js';
import { FakeVendorPoolGate } from '../helpers/quota-gate.js';
import { CoagentError } from '../../src/shared/errors.js';

/**
 * Agent 生命周期调用的客户端幂等（11 号票票面第 5 条的一部分；SPEC §10 全员幂等）。
 *
 * Manager 工具面 spawn_worker / sleep_agent / wake_agent / request_human 的服务落点
 * 都在监督者这里；幂等键的语义照 tasks/service.ts 的先例（IdempotencyGuard）：
 * 同键重放返回首次结果，副作用一次都不重做。
 */

const ROOT = path.resolve(fileURLToPath(import.meta.url), '../../..');
const FAKE_CLI = path.join(ROOT, 'test', 'helpers', 'fake-claude-cli.mjs');

let testDb: TestDb;
let eventLog: EventLog;
let supervisor: AgentSupervisor;
let workDir: string;
let scratchDir: string;

beforeEach(async () => {
  testDb = await createTestDb();
  eventLog = new EventLog(testDb.db);
  workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent-idem-cwd-'));
  scratchDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent-idem-scratch-'));
  supervisor = new AgentSupervisor({
    db: testDb.db,
    eventLog,
    registry: createAdapterRegistry({
      scratchDir,
      claudeCode: {
        command: process.execPath,
        commandArgs: [FAKE_CLI],
        env: { ...process.env, COAGENT_FAKE_BEHAVIOR: '{}' },
      },
    }),
    pools: new FakeVendorPoolGate(),
    settings: { maxResumeRetries: 0, resumeBackoffMs: 20 },
  });
});

afterEach(async () => {
  await supervisor?.stopAll().catch(() => undefined);
  await testDb?.close();
  removeTempDir(workDir);
  removeTempDir(scratchDir);
});

const eventsOfType = async (type: string, agentId?: string) =>
  (await eventLog.query({ limit: 1000 })).filter(
    (e) => e.type === type && (agentId === undefined || e.agentId === agentId),
  );

describe('agent_create（spawn_worker 的服务落点）', () => {
  it('同键重放返回同一个 Agent，不重建', async () => {
    const input = { name: 'w1', vendor: 'claude-code' as const, cwd: workDir, autoStart: false };
    const first = await supervisor.create(input, {
      actor: 'agent:agt_mgr',
      idempotencyKey: 'spawn-1',
    });
    const replay = await supervisor.create(input, {
      actor: 'agent:agt_mgr',
      idempotencyKey: 'spawn-1',
    });
    assert.equal(replay.id, first.id, '重放要拿回第一次建出来的那条记录');
    assert.equal(
      (await eventsOfType(AGENT_EVENT_TYPES.created, first.id)).length,
      1,
      '副作用一次都不重做：agent.created 只落一条',
    );
  });

  it('不同键同名 → 名称冲突照常报错（幂等不是去重开关）', async () => {
    const input = { name: 'w1', vendor: 'claude-code' as const, cwd: workDir, autoStart: false };
    await supervisor.create(input, { actor: 'agent:agt_mgr', idempotencyKey: 'spawn-2' });
    await assert.rejects(
      () => supervisor.create(input, { actor: 'agent:agt_mgr', idempotencyKey: 'spawn-3' }),
      (error: unknown) => error instanceof CoagentError && error.code === 'conflict',
      '换了键就是一次新调用，撞名称唯一约束该照常报错',
    );
  });

  it('并发同键 create：两边拿到同一个 Agent，只建一次（11 号票评审：幂等判定在串行链内）', async () => {
    // 曾经的兜底是名称唯一约束：两个并发调用双双查不到幂等记录、各跑一遍
    // doCreate，第二个撞 conflict 而不是回放第一个的结果——与 sleep/wake 的
    // 锁内 guard 不一致。现在按名字串行化，重放走正常命中路径。
    const input = { name: 'w1', vendor: 'claude-code' as const, cwd: workDir, autoStart: false };
    const [first, second] = await Promise.all([
      supervisor.create(input, { actor: 'agent:agt_mgr', idempotencyKey: 'spawn-cc' }),
      supervisor.create(input, { actor: 'agent:agt_mgr', idempotencyKey: 'spawn-cc' }),
    ]);
    assert.equal(second.id, first.id, '并发重放的两边都要拿到同一个 Agent');
    assert.equal((await supervisor.list()).length, 1, '只建得出一个');
    assert.equal((await eventsOfType(AGENT_EVENT_TYPES.created, first.id)).length, 1);
  });

  it('并发同名不同键：一个建成，另一个撞 conflict（串行链不做去重，只保序）', async () => {
    const input = { name: 'w1', vendor: 'claude-code' as const, cwd: workDir, autoStart: false };
    const results = await Promise.allSettled([
      supervisor.create(input, { actor: 'agent:agt_mgr', idempotencyKey: 'spawn-d1' }),
      supervisor.create(input, { actor: 'agent:agt_mgr', idempotencyKey: 'spawn-d2' }),
    ]);
    const fulfilled = results.filter((r) => r.status === 'fulfilled');
    const rejected = results.filter((r) => r.status === 'rejected');
    assert.equal(fulfilled.length, 1, '同名只建得出一个');
    assert.equal(rejected.length, 1);
    assert.ok(
      rejected[0]!.reason instanceof CoagentError && rejected[0]!.reason.code === 'conflict',
      '换了键的那次该撞名称唯一约束，而不是静默建出第二个',
    );
    assert.equal((await supervisor.list()).length, 1);
  });
});

describe('sleep_agent / wake_agent', () => {
  it('sleep 同键重放不再停第二次、不再落第二条状态事件', async () => {
    const agent = await supervisor.create({ name: 'w1', vendor: 'claude-code', cwd: workDir });
    const first = await supervisor.sleep(agent.id, '歇会', {
      actor: 'agent:agt_mgr',
      idempotencyKey: 'sleep-1',
    });
    assert.equal(first.state, 'sleeping');
    const replay = await supervisor.sleep(agent.id, '歇会', {
      actor: 'agent:agt_mgr',
      idempotencyKey: 'sleep-1',
    });
    assert.equal(replay.id, agent.id);
    const sleeps = (await eventsOfType(AGENT_EVENT_TYPES.stateChanged, agent.id)).filter(
      (e) => e.payload.state === 'sleeping',
    );
    assert.equal(sleeps.length, 1, '重放不该再落一条休眠状态事件');
  });

  it('wake 同键重放不再拉第二个进程', async () => {
    const agent = await supervisor.create({
      name: 'w1',
      vendor: 'claude-code',
      cwd: workDir,
      autoStart: false,
    });
    await supervisor.wake(agent.id, { actor: 'agent:agt_mgr', idempotencyKey: 'wake-1' });
    await supervisor.wake(agent.id, { actor: 'agent:agt_mgr', idempotencyKey: 'wake-1' });
    assert.equal(
      (await eventsOfType(AGENT_EVENT_TYPES.processStarted, agent.id)).length,
      1,
      '重放不该再拉一次进程',
    );
  });
});

describe('request_human', () => {
  it('同键重放不再往人的收件箱里塞第二条待办', async () => {
    const agent = await supervisor.create({
      name: 'w1',
      vendor: 'claude-code',
      cwd: workDir,
      autoStart: false,
    });
    const input = {
      agentId: agent.id,
      question: '要建新团队吗？',
      idempotencyKey: 'ask-1',
    };
    await supervisor.requestHuman(input);
    await supervisor.requestHuman(input);
    assert.equal(
      (await eventsOfType(NOTIFICATION_EVENT_TYPES.humanRequested)).length,
      1,
      '重放不该再塞一条一模一样的待办',
    );
  });

  it('换一个主体（任务）复用同键不会被静默吞掉', async () => {
    const agent = await supervisor.create({
      name: 'w1',
      vendor: 'claude-code',
      cwd: workDir,
      autoStart: false,
    });
    await supervisor.requestHuman({ agentId: agent.id, question: '问题一', idempotencyKey: 'ask-2' });
    await supervisor.requestHuman({
      agentId: agent.id,
      question: '问题二（挂在另一个任务上）',
      taskId: 'tsk_other',
      idempotencyKey: 'ask-2',
    });
    assert.equal(
      (await eventsOfType(NOTIFICATION_EVENT_TYPES.humanRequested)).length,
      2,
      '主体不同 = 两次不同的请求，都该进收件箱',
    );
  });

  it('同键同主体但换了个问题 → 不吞（11 号票评审：内容指纹纳入幂等作用域）', async () => {
    // 曾经的 subjectId 只有 taskId ?? conversationId：同键同任务换个问题会被
    // 静默回放吞掉——那是一条人永远看不到的请求。照 tasks delegate 先例把
    // 内容指纹纳入作用域后，"换了内容的复用键"是一次新调用。
    const agent = await supervisor.create({
      name: 'w1',
      vendor: 'claude-code',
      cwd: workDir,
      autoStart: false,
    });
    await supervisor.requestHuman({
      agentId: agent.id,
      question: '要建新团队吗？',
      taskId: 'tsk_same',
      idempotencyKey: 'ask-3',
    });
    await supervisor.requestHuman({
      agentId: agent.id,
      question: '同一个任务上的另一个问题：预算上限定多少？',
      taskId: 'tsk_same',
      idempotencyKey: 'ask-3',
    });
    assert.equal(
      (await eventsOfType(NOTIFICATION_EVENT_TYPES.humanRequested)).length,
      2,
      '同键同主体但问题不同 = 两次不同的请求，都该进收件箱',
    );
    // 而"同一个问题的同键重试"仍然精确命中：再来一次不算第三条
    await supervisor.requestHuman({
      agentId: agent.id,
      question: '要建新团队吗？',
      taskId: 'tsk_same',
      idempotencyKey: 'ask-3',
    });
    assert.equal(
      (await eventsOfType(NOTIFICATION_EVENT_TYPES.humanRequested)).length,
      2,
      '顺序重放同一个问题必须精确命中，不多塞',
    );
  });

  it('并发同键同问题 → 串行链收掉双查，收件箱只有一条（11 号票评审）', async () => {
    // IdempotencyGuard 是"先查再做再记"：没有串行链时，两个并发的同键调用
    // 双双查不到记录，各往收件箱塞一条——双待办。
    const agent = await supervisor.create({
      name: 'w1',
      vendor: 'claude-code',
      cwd: workDir,
      autoStart: false,
    });
    const input = {
      agentId: agent.id,
      question: '要建新团队吗？',
      idempotencyKey: 'ask-4',
    };
    await Promise.all([supervisor.requestHuman(input), supervisor.requestHuman(input)]);
    assert.equal(
      (await eventsOfType(NOTIFICATION_EVENT_TYPES.humanRequested)).length,
      1,
      '并发同键同问题只许塞一条待办',
    );
  });
});
