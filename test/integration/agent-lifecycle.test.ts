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
import { AGENT_EVENT_TYPES } from '../../src/kernel/agents/events.js';
import { createAdapterRegistry } from '../../src/kernel/adapters/registry.js';
import { actorForAgent } from '../../src/kernel/events/types.js';
import type { KernelEvent } from '../../src/kernel/events/types.js';
import { FakeVendorPoolGate } from '../helpers/quota-gate.js';

/**
 * Agent 生命周期完整版（票 010，SPEC §6 / §7）。
 *
 * 用假 CLI —— 这里要反复制造崩溃、卡住的回合、以及"回合中到达的消息"，
 * 真 CLI 既造不出这些窗口，也不该为此烧订阅额度（SPEC §2 约束 2）。
 * 真实端到端的那一条（休眠→消息唤醒→resume 回原会话原 cwd）另有门控用例。
 */

const ROOT = path.resolve(fileURLToPath(import.meta.url), '../../..');
const FAKE_CLI = path.join(ROOT, 'test', 'helpers', 'fake-claude-cli.mjs');

let testDb: TestDb;
let eventLog: EventLog;
let supervisor: AgentSupervisor;
let workDir: string;
let scratchDir: string;
let recordFile: string;
let stateFile: string;

function makeSupervisor(
  behavior: Record<string, unknown> = {},
  overrides: Record<string, unknown> = {},
): AgentSupervisor {
  const registry = createAdapterRegistry({
    scratchDir,
    claudeCode: {
      command: process.execPath,
      commandArgs: [FAKE_CLI],
      env: {
        ...process.env,
        COAGENT_FAKE_BEHAVIOR: JSON.stringify({ recordFile, stateFile, ...behavior }),
      },
    },
  });
  return new AgentSupervisor({
    pools: new FakeVendorPoolGate(),
    db: testDb.db,
    eventLog,
    registry,
    settings: { maxResumeRetries: 2, resumeBackoffMs: 20, ...overrides },
  });
}

beforeEach(async () => {
  testDb = await createTestDb();
  eventLog = new EventLog(testDb.db);
  workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent-life-cwd-'));
  scratchDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent-life-scratch-'));
  recordFile = path.join(scratchDir, 'invocations.jsonl');
  stateFile = path.join(scratchDir, 'state.json');
});

afterEach(async () => {
  // 精确清理：只停这个监督者自己起的进程，绝不做任何批量杀进程的事
  await supervisor?.stopAll().catch(() => undefined);
  await testDb?.close();
  removeTempDir(workDir);
  removeTempDir(scratchDir);
});

async function waitForEvents(
  predicate: (events: KernelEvent[]) => boolean,
  label: string,
  timeoutMs = 20_000,
): Promise<KernelEvent[]> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const events = await eventLog.query({ limit: 1000 });
    if (predicate(events)) return events;
    if (Date.now() > deadline) {
      assert.fail(`等待「${label}」超时；事件日志现有：\n${events.map((e) => e.type).join('\n')}`);
    }
    await new Promise((r) => setTimeout(r, 50));
  }
}

const typesOf = (events: KernelEvent[]): string[] => events.map((e) => e.type);

/** Agent 说出来的话（假 CLI 会把收到的正文原样回显）。 */
async function spokenTexts(agentId: string): Promise<string[]> {
  const events = await eventLog.query({
    agentId,
    types: [AGENT_EVENT_TYPES.messageText],
    limit: 100,
    order: 'asc',
  });
  return events.map((e) => String(e.payload.text ?? ''));
}

describe('Agent 三态：Disabled 是显式停用，消息不唤醒（SPEC §6）', () => {
  it('disable → 消息与 wake 都被拒；enable 回到休眠，来消息才唤醒', async () => {
    supervisor = makeSupervisor();
    const agent = await supervisor.create({ name: 'w1', vendor: 'claude-code', cwd: workDir });

    const disabled = await supervisor.disable(agent.id, '在改它的工作目录');
    assert.equal(disabled.state, 'disabled');
    assert.equal(supervisor.processIdOf(agent.id), null, '停用必须真的把进程停掉');

    // 码是 conflict 而不是 precondition_failed（22 号票）：前置依赖那一档指的是
    // "环境里缺东西"（Docker 没起、CLI 没装），要人去环境里动手；而"这个 Agent
    // 你自己停用了"是对象状态与操作冲突，脚本必须能把两者分开。
    await assert.rejects(
      () => supervisor.send(agent.id, { text: '在吗' }),
      (error: any) => error.code === 'conflict' && /停用/.test(error.message),
      'disabled 与 sleeping 的唯一区别就是这一条：消息不唤醒它',
    );
    await assert.rejects(
      () => supervisor.wake(agent.id),
      (error: any) => error.code === 'conflict',
      '停用的要人显式启用，wake 不该绕过这道闸门',
    );

    const enabled = await supervisor.enable(agent.id);
    assert.equal(enabled.state, 'sleeping', '启用默认不拉进程 —— 启用与开始烧额度是两件事');
    assert.equal(supervisor.processIdOf(agent.id), null);

    await supervisor.send(agent.id, { text: '现在呢' });
    await waitForEvents(
      (e) => typesOf(e).includes(AGENT_EVENT_TYPES.turnEnded),
      '启用后消息唤醒它',
    );
    assert.equal((await supervisor.get(agent.id)).state, 'active');
  });

  it('enable --start 立刻拉起进程', async () => {
    supervisor = makeSupervisor();
    const agent = await supervisor.create({ name: 'w1', vendor: 'claude-code', cwd: workDir });
    await supervisor.disable(agent.id);
    const enabled = await supervisor.enable(agent.id, { start: true });
    assert.equal(enabled.state, 'active');
    assert.ok(supervisor.processIdOf(agent.id));
  });

  it('非停用态调 enable 报状态冲突，而不是悄悄成功', async () => {
    supervisor = makeSupervisor();
    const agent = await supervisor.create({ name: 'w1', vendor: 'claude-code', cwd: workDir });
    await assert.rejects(
      () => supervisor.enable(agent.id),
      (error: any) => error.code === 'conflict',
    );
  });
});

describe('排队注入：历史区 + 当前消息（SPEC §6 防串台协议）', () => {
  it('回合中到达的多条消息合成一个包，在回合结束后一次注入', async () => {
    supervisor = makeSupervisor({ turnDelayMs: 1200 });
    const agent = await supervisor.create({ name: 'w1', vendor: 'claude-code', cwd: workDir });

    await supervisor.send(agent.id, { text: '第一件事' });
    // 这两条落在回合中：不打断，排队
    await supervisor.send(agent.id, { text: '补充一句' });
    await supervisor.send(agent.id, { text: '还有一件事' });

    const queued = await eventLog.query({
      agentId: agent.id,
      types: [AGENT_EVENT_TYPES.messageQueued],
      limit: 10,
    });
    assert.equal(queued.length, 2, '回合中到达的两条都该排队，而不是打断或立刻注入');

    await waitForEvents(
      (e) => e.filter((x) => x.type === AGENT_EVENT_TYPES.turnEnded).length === 2,
      '第二个回合结束（带着排队的两条）',
    );

    const spoken = await spokenTexts(agent.id);
    assert.equal(spoken.length, 2, '三条消息只该产生两个回合：一条立即投、两条合并');
    const packet = spoken[1]!;
    assert.match(packet, /历史区/, '必须是「历史区 + 当前消息」格式，不是把几条拼成一坨');
    assert.match(packet, /## 当前消息/);
    assert.match(packet, /补充一句/, '排队的第一条进历史区');
    assert.match(packet, /还有一件事/, '最后一条是当前消息');
    assert.ok(
      packet.indexOf('补充一句') < packet.indexOf('## 当前消息'),
      '历史区必须排在当前消息之前，否则模型分不清哪句是要做的事',
    );

    const delivered = await eventLog.query({
      agentId: agent.id,
      types: [AGENT_EVENT_TYPES.messageDelivered],
      limit: 10,
      order: 'asc',
    });
    assert.equal(delivered.length, 2);
    assert.equal(delivered[1]!.payload.historyCount, 1);
    assert.equal(delivered[1]!.payload.count, 2);
  });

  it('Agent 间永不互相打断：另一个 Agent 发的 interrupt 被拒（SPEC §6）', async () => {
    supervisor = makeSupervisor();
    const worker = await supervisor.create({ name: 'w1', vendor: 'claude-code', cwd: workDir });
    const other = await supervisor.create({ name: 'w2', vendor: 'claude-code', cwd: workDir });

    await assert.rejects(
      () =>
        supervisor.send(worker.id, {
          text: '停下',
          interrupt: true,
          actor: actorForAgent(other.id),
        }),
      (error: any) => error.code === 'invalid_request' && /永不互相打断/.test(error.message),
      '不能静默降级成排队 —— 调用方会以为自己打断了',
    );

    // 人可以打断（Claude Code 声明了 interrupt 能力）
    await supervisor.send(worker.id, { text: '人来打断', interrupt: true, actor: 'human' });
    await waitForEvents((e) => typesOf(e).includes(AGENT_EVENT_TYPES.turnEnded), '人打断后的回合');
  });

  it('人的插话在回合中同样默认排队（不给 --interrupt 就不打断）', async () => {
    supervisor = makeSupervisor({ turnDelayMs: 800 });
    const agent = await supervisor.create({ name: 'w1', vendor: 'claude-code', cwd: workDir });
    await supervisor.send(agent.id, { text: '干活' });
    await supervisor.send(agent.id, { text: '顺便说一句', actor: 'human' });

    const queued = await eventLog.query({
      agentId: agent.id,
      types: [AGENT_EVENT_TYPES.messageQueued],
      limit: 10,
    });
    assert.equal(queued.length, 1);
  });
});

describe('per-Agent 消费游标：掉线补收（SPEC §7）', () => {
  it('回合中途崩溃时排队的消息不丢，重试起来之后补投', async () => {
    // 这正是 12 号票在一次性形态上提出的"回合中途崩溃 = 消息丢失"。
    // 修的方式与形态无关：事件先落库、送达才推游标，没推过游标的一律补投。
    supervisor = makeSupervisor({ turnDelayMs: 3000 });
    const agent = await supervisor.create({ name: 'w1', vendor: 'claude-code', cwd: workDir });

    await supervisor.send(agent.id, { text: '第一件事' });
    await supervisor.send(agent.id, { text: '排队的甲' });
    await supervisor.send(agent.id, { text: '排队的乙' });

    const before = await supervisor.get(agent.id);
    assert.ok(before.deliveredSeq > 0, '已投递的那条要推过游标');

    const pid = supervisor.processIdOf(agent.id);
    assert.ok(pid);
    process.kill(pid!); // 只杀我们自己起的这一个 pid

    const events = await waitForEvents(
      (e) =>
        e.some(
          (x) => x.type === AGENT_EVENT_TYPES.messageText && /排队的乙/.test(String(x.payload.text)),
        ),
      '补投的消息包被 CLI 收到',
    );
    const redelivered = events.find((e) => e.type === AGENT_EVENT_TYPES.messageRedelivered)!;
    assert.ok(redelivered, '补投必须留下事件，否则"重启丢了多少活"看不出来');
    assert.equal(redelivered.payload.count, 2, '两条没送到的都要补投');

    const spoken = await spokenTexts(agent.id);
    const packet = spoken[spoken.length - 1]!;
    assert.match(packet, /排队的甲/);
    assert.match(packet, /排队的乙/);
    assert.match(packet, /补投/, '补投的包要说清楚这些是留着的旧消息，不然模型会当成新指令');

    const after = await supervisor.get(agent.id);
    assert.ok(after.deliveredSeq > before.deliveredSeq, '补投成功后游标要往前走');
  });

  it('没有欠着的消息时，wake 不会凭空注入一个空包（不烧额度）', async () => {
    supervisor = makeSupervisor();
    const agent = await supervisor.create({ name: 'w1', vendor: 'claude-code', cwd: workDir });
    await supervisor.send(agent.id, { text: 'hi' });
    await waitForEvents((e) => typesOf(e).includes(AGENT_EVENT_TYPES.turnEnded), '第一个回合');
    await supervisor.sleep(agent.id);

    await supervisor.wake(agent.id);
    await new Promise((r) => setTimeout(r, 400));
    const redelivered = await eventLog.query({
      agentId: agent.id,
      types: [AGENT_EVENT_TYPES.messageRedelivered],
      limit: 10,
    });
    assert.equal(redelivered.length, 0, '没有欠着的消息就不该有任何注入');
    assert.equal((await spokenTexts(agent.id)).length, 1);
  });
});

describe('idleTimeout 自动休眠与对账（SPEC §6）', () => {
  it('空闲超时的 Agent 被优雅休眠，会话保留、来消息还能唤醒', async () => {
    supervisor = makeSupervisor({}, { idleTimeoutMs: 1 });
    const agent = await supervisor.create({ name: 'w1', vendor: 'claude-code', cwd: workDir });
    await supervisor.send(agent.id, { text: 'hi' });
    await waitForEvents((e) => typesOf(e).includes(AGENT_EVENT_TYPES.turnEnded), '第一个回合');
    await new Promise((r) => setTimeout(r, 60));

    const result = await supervisor.sleepIdleAgents();
    assert.deepEqual(result.slept, [agent.id]);
    assert.equal((await supervisor.get(agent.id)).state, 'sleeping');
    assert.equal(supervisor.processIdOf(agent.id), null);

    const slept = await eventLog.query({ types: [AGENT_EVENT_TYPES.idleSlept], limit: 10 });
    assert.equal(slept.length, 1, '自动休眠必须留下事件，否则人会以为 Agent 无故消失了');

    // 会话没丢：唤醒走 --resume 且回原 cwd
    await supervisor.send(agent.id, { text: '醒醒' });
    await waitForEvents(
      (e) => e.filter((x) => x.type === AGENT_EVENT_TYPES.turnEnded).length === 2,
      '唤醒后的回合',
    );
    const records = fs
      .readFileSync(recordFile, 'utf8')
      .split('\n')
      .filter((line) => line.trim().length > 0)
      .map((line) => JSON.parse(line));
    assert.equal(records.length, 2);
    assert.equal(records[1]!.resumed, true, 'SPEC §2 约束 4：唤醒必须 resume 原会话');
    assert.equal(fs.realpathSync(records[1]!.cwd), fs.realpathSync(workDir), '且回原 cwd');
  });

  it('正在跑回合的 Agent 不会被空闲休眠掉', async () => {
    supervisor = makeSupervisor({ turnDelayMs: 1500 }, { idleTimeoutMs: 1 });
    const agent = await supervisor.create({ name: 'w1', vendor: 'claude-code', cwd: workDir });
    await supervisor.send(agent.id, { text: '长活' });

    const result = await supervisor.sleepIdleAgents(Date.now() + 3_600_000);
    assert.deepEqual(result.slept, [], '睡掉一个正在干活的 Agent，看起来会像它自己不干了');
    assert.equal((await supervisor.get(agent.id)).state, 'active');
  });

  it('还欠着消息没投的 Agent 不会被空闲休眠掉', async () => {
    supervisor = makeSupervisor({ turnDelayMs: 600 }, { idleTimeoutMs: 1 });
    const agent = await supervisor.create({ name: 'w1', vendor: 'claude-code', cwd: workDir });
    await supervisor.send(agent.id, { text: '第一件' });
    await supervisor.send(agent.id, { text: '排着的' });
    await waitForEvents((e) => typesOf(e).includes(AGENT_EVENT_TYPES.turnEnded), '第一个回合');

    // 回合刚结束、冲队列还没跑完的窗口里也不能睡：那条排队的消息会被永远拖住
    const result = await supervisor.sleepIdleAgents(Date.now() + 3_600_000);
    assert.deepEqual(result.slept, []);
  });

  it('启动对账：库里写着 active 但没有进程 → 降级为休眠并留下事件', async () => {
    // 建模"内核被强杀"：先用一个监督者建起来，再换一个新监督者（等于新进程）
    supervisor = makeSupervisor();
    const agent = await supervisor.create({ name: 'w1', vendor: 'claude-code', cwd: workDir });
    assert.equal(agent.state, 'active');
    // 不走 stopAll（那是干净停机，会自己落成 sleeping），直接精确杀掉这一个 pid
    const pid = supervisor.processIdOf(agent.id);
    const previous = supervisor;
    supervisor = makeSupervisor();
    process.kill(pid!);

    const result = await supervisor.reconcile('startup');
    assert.deepEqual(result.repaired, [agent.id]);
    assert.equal((await supervisor.get(agent.id)).state, 'sleeping');

    const reconciled = await eventLog.query({ types: [AGENT_EVENT_TYPES.reconciled], limit: 10 });
    assert.equal(reconciled.length, 1, '对账必须留痕：静默修复会同时藏起"上次没干净停"这条信息');
    assert.equal(reconciled[0]!.payload.trigger, 'startup');
    assert.equal(reconciled[0]!.payload.reason, 'no_process');

    // 对账之后消息仍然能唤醒它（"运行中任务不悬死"靠的就是这条）
    await supervisor.send(agent.id, { text: '你还在吗' });
    await waitForEvents(
      (e) => e.some((x) => x.type === AGENT_EVENT_TYPES.messageText && /你还在吗/.test(String(x.payload.text))),
      '对账后仍可唤醒',
    );
    await previous.stopAll().catch(() => undefined);
  });

  it('干净停机把 active 落成 sleeping，不给下次启动留假警报', async () => {
    supervisor = makeSupervisor();
    const agent = await supervisor.create({ name: 'w1', vendor: 'claude-code', cwd: workDir });
    await supervisor.stopAll();
    assert.equal((await supervisor.get(agent.id)).state, 'sleeping');

    const next = makeSupervisor();
    const result = await next.reconcile('startup');
    assert.deepEqual(result.repaired, [], '干净停机之后不该有任何需要对账的东西');
  });

  it('回合看门狗：CLI 不发终结事件时也不会把 Agent 永久卡住', async () => {
    // 建模"某家 CLI 的终结行没被认出来"：回合停在那儿不结束。
    // 没有看门狗的话，后来的每一条消息都排在这个永不结束的回合后面。
    supervisor = makeSupervisor({ turnDelayMs: 60_000 }, { turnWatchdogMs: 1 });
    const agent = await supervisor.create({ name: 'w1', vendor: 'claude-code', cwd: workDir });
    await supervisor.send(agent.id, { text: '会卡住的一条' });
    await supervisor.send(agent.id, { text: '排在后面的一条' });

    const released = await supervisor.releaseStuckTurns(Date.now() + 60_000);
    assert.deepEqual(released.released, [agent.id]);

    await waitForEvents(
      (e) => e.filter((x) => x.type === AGENT_EVENT_TYPES.messageDelivered).length === 2,
      '看门狗放行后排队的消息被投出去',
    );
    const errors = await eventLog.query({ types: [AGENT_EVENT_TYPES.error], limit: 10 });
    assert.ok(
      errors.some((e) => e.payload.detail === 'turn_watchdog_released'),
      '看门狗介入必须可见 —— 它同时是"这一家的终结事件没被认出来"的预警',
    );
  });
});
