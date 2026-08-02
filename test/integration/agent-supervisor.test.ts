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
import { TEAM_EVENT_TYPES } from '../../src/kernel/teams/events.js';
import { createAdapterRegistry } from '../../src/kernel/adapters/registry.js';
import type { KernelEvent } from '../../src/kernel/events/types.js';
import { FakeVendorPoolGate } from '../helpers/quota-gate.js';

/**
 * Agent 监督者：进程生命周期、事件落库、崩溃后有限次 resume（SPEC §6）。
 *
 * 用假 CLI（见 test/helpers/fake-claude-cli.mjs 顶部关于订阅额度的说明）——
 * 这里要反复制造崩溃并数重试次数，真 CLI 既做不到按需崩溃，也不该为此烧额度。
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

interface Behavior {
  crashOnStart?: boolean;
  crashOnStartAfterMs?: number;
  crashOnTurn?: number;
  alwaysCrash?: boolean;
  emitToolUse?: boolean;
  emitRateLimit?: 'retry' | 'exhausted';
  ignoreStdinEnd?: boolean;
  turnDelayMs?: number;
  turnDelayMsByTurn?: Record<string, number>;
}

async function makeSupervisor(behavior: Behavior = {}, overrides: Record<string, unknown> = {}) {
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
  workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent-sup-cwd-'));
  scratchDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent-sup-scratch-'));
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

function readRecords(): Array<Record<string, any>> {
  if (!fs.existsSync(recordFile)) return [];
  return fs
    .readFileSync(recordFile, 'utf8')
    .split('\n')
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line));
}

/**
 * 等 CLI 被调起满 n 次。
 *
 * 不能只等事件日志：`process.resumed` 事件是我们在 spawn 之后立刻写的，
 * 而调起记录由子进程自己写，天然滞后。按事件断言记录条数会偶发失败。
 */
async function waitForRecords(count: number, timeoutMs = 15_000): Promise<Array<Record<string, any>>> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const records = readRecords();
    if (records.length >= count) return records;
    if (Date.now() > deadline) {
      assert.fail(`等待 CLI 被调起 ${count} 次超时，实得 ${records.length} 次`);
    }
    await new Promise((r) => setTimeout(r, 30));
  }
}

/** 轮询事件日志直到条件满足；比固定 sleep 稳，且失败时能说清看到了什么。 */
async function waitForEvents(
  predicate: (events: KernelEvent[]) => boolean,
  label: string,
  timeoutMs = 15_000,
): Promise<KernelEvent[]> {
  const deadline = Date.now() + timeoutMs;
  let events: KernelEvent[] = [];
  for (;;) {
    events = await eventLog.query({ limit: 1000 });
    if (predicate(events)) return events;
    if (Date.now() > deadline) {
      assert.fail(`等待「${label}」超时；事件日志现有：\n${events.map((e) => e.type).join('\n')}`);
    }
    await new Promise((r) => setTimeout(r, 50));
  }
}

const typesOf = (events: KernelEvent[]): string[] => events.map((e) => e.type);

async function createAgent(name = 'worker-1') {
  return supervisor.create({ name, vendor: 'claude-code', cwd: workDir });
}

describe('Agent 监督者：创建与对话', () => {
  it('create 落库并起进程，产出 created / process.started 事件', async () => {
    supervisor = await makeSupervisor();
    const agent = await createAgent();

    assert.match(agent.id, /^agt_/);
    assert.equal(agent.state, 'active');
    assert.equal(agent.cwd, workDir);
    assert.ok(agent.sessionId, '会话 id 应在创建时就定死');

    const events = await waitForEvents(
      (e) => typesOf(e).includes(AGENT_EVENT_TYPES.processStarted),
      'process.started',
    );
    const created = events.find((e) => e.type === AGENT_EVENT_TYPES.created)!;
    assert.equal(created.agentId, agent.id, '事件必须带 agentId 投影维度，否则 watch agent:<id> 看不到');
  });

  it('任务目录被放行给 CLI —— 它不在 Agent 的 cwd 这棵树下', async () => {
    // 真 CLI 实测：不放行的话任务目录的读写会被安全阻断，Worker 读不到 spec.md、
    // 写不出 result.md，只能回一句"我被挡住了"就收工；而平台侧只看得到
    // "任务一直停在 assigned"，根因离症状极远。假 CLI 不带沙箱，测不出那个症状，
    // 所以这里钉的是**参数确实传下去了**这条唯一可离线验证的事实。
    const tasksRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent-sup-tasks-'));
    try {
      supervisor = await makeSupervisor({}, { additionalDirectories: [tasksRoot] });
      await createAgent();
      const record = (await waitForRecords(1))[0]!;
      const argv: string[] = record.argv;
      assert.ok(argv.includes('--add-dir'), `argv 里没有 --add-dir：${argv.join(' ')}`);
      assert.equal(argv[argv.indexOf('--add-dir') + 1], tasksRoot);
    } finally {
      removeTempDir(tasksRoot);
    }
  });

  it('say 注入消息 → 归一化事件带 agentId 落进同一条事件日志', async () => {
    supervisor = await makeSupervisor();
    const agent = await createAgent();
    await supervisor.send(agent.id, { text: '你好' });

    const events = await waitForEvents(
      (e) => typesOf(e).includes(AGENT_EVENT_TYPES.turnEnded),
      'turn.ended',
    );
    const mine = events.filter((e) => e.agentId === agent.id);
    const types = typesOf(mine);
    assert.ok(types.includes(AGENT_EVENT_TYPES.messageUser), '注入的消息本身也要入日志');
    assert.ok(types.includes(AGENT_EVENT_TYPES.sessionStarted));
    assert.ok(types.includes(AGENT_EVENT_TYPES.messageText));
    assert.ok(types.includes(AGENT_EVENT_TYPES.turnEnded));

    const text = mine.find((e) => e.type === AGENT_EVENT_TYPES.messageText)!;
    assert.match(String(text.payload.text), /你好/);
    assert.equal(text.actor, `agent:${agent.id}`, 'Agent 说的话 actor 必须是它自己');
  });

  it('团队频道点名复用既有唤醒链，但不复制第二条人话事件', async () => {
    supervisor = await makeSupervisor({ turnDelayMs: 500 });
    const agent = await supervisor.create({
      name: 'channel-worker',
      vendor: 'claude-code',
      cwd: workDir,
      teamId: 'research',
    });
    await supervisor.send(agent.id, { text: '先处理已有工作' });
    const channelEvent = await eventLog.append({
      type: TEAM_EVENT_TYPES.channelMessage,
      actor: 'human',
      teamId: 'research',
      payload: {
        text: '请复核频道里的引用',
        mention: agent.name,
        recipient: agent.id,
      },
    });

    await supervisor.send(agent.id, {
      text: '请复核频道里的引用',
      actor: 'human',
      sourceEvent: channelEvent,
    });

    const events = await waitForEvents(
      (items) =>
        items.filter((event) => event.type === AGENT_EVENT_TYPES.turnEnded).length >= 2,
      '频道点名回合结束',
    );
    assert.equal(
      events.filter((event) => event.type === TEAM_EVENT_TYPES.channelMessage).length,
      1,
      '频道原事件是这句话的唯一持久副本',
    );
    assert.equal(
      events.filter(
        (event) =>
          event.seq > channelEvent.seq && event.type === AGENT_EVENT_TYPES.messageUser,
      ).length,
      0,
      '复用既有频道事件时不能再落 agent.message.user',
    );
    assert.equal(
      events.filter(
        (event) =>
          event.seq > channelEvent.seq && event.type === AGENT_EVENT_TYPES.messageQueued,
      ).length,
      0,
      '频道点名不能给 team 投影再添一条 queued 噪声事件',
    );
    const reply = events.find(
      (event) =>
        event.type === AGENT_EVENT_TYPES.messageText &&
        String(event.payload.text).includes('请复核频道里的引用'),
    )!;
    assert.match(String(reply.payload.text), /团队频道 @你/);
    assert.match(String(reply.payload.text), /不是任务指派/);
  });

  it('默认频道发布不独自唤醒 Agent，并在下一条真实指令到来时作为上下文注入', async () => {
    supervisor = await makeSupervisor();
    const agent = await supervisor.create({
      name: 'context-worker',
      vendor: 'claude-code',
      cwd: workDir,
      teamId: 'research',
    });
    await eventLog.append({
      type: TEAM_EVENT_TYPES.channelMessage,
      actor: 'human',
      teamId: 'research',
      payload: { text: '周知：今晚冻结发布', mention: null },
    });

    assert.equal(await supervisor.hasPendingMessages(agent.id), false, '纯发布不是待执行指令');
    await supervisor.send(agent.id, { text: '现在请处理明确任务' });

    const events = await waitForEvents(
      (items) => items.some((event) => event.type === AGENT_EVENT_TYPES.turnEnded),
      '带频道上下文的下一回合结束',
    );
    const reply = events.find((event) => event.type === AGENT_EVENT_TYPES.messageText)!;
    assert.match(String(reply.payload.text), /周知：今晚冻结发布/);
    assert.match(String(reply.payload.text), /现在请处理明确任务/);
    assert.match(String(reply.payload.text), /历史区/);
  });

  it('回合关联固定在真正执行的消息上，排队消息不能提前覆盖', async () => {
    supervisor = await makeSupervisor({ turnDelayMs: 700 });
    const agent = await createAgent();

    await supervisor.send(agent.id, {
      text: '处理 A',
      taskId: 'tsk_a',
      conversationId: 'cnv_a',
    });
    const correlationA = supervisor.currentTurnCorrelation(agent.id);
    assert.ok(correlationA !== null && correlationA.messageSeq > 0);
    assert.equal(correlationA.taskId, 'tsk_a');
    assert.equal(correlationA.conversationId, 'cnv_a');

    await supervisor.send(agent.id, {
      text: '处理 B',
      taskId: 'tsk_b',
      conversationId: 'cnv_b',
    });
    assert.equal(
      supervisor.currentTurnCorrelation(agent.id)?.conversationId,
      'cnv_a',
      'B 仍在队列里时，审批必须继续归到正在执行的 A 回合',
    );

    const deadline = Date.now() + 5_000;
    while (
      supervisor.currentTurnCorrelation(agent.id)?.conversationId !== 'cnv_b' &&
      Date.now() < deadline
    ) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    const correlationB = supervisor.currentTurnCorrelation(agent.id);
    assert.ok(correlationB !== null && correlationB.messageSeq > correlationA.messageSeq);
    assert.equal(correlationB.taskId, 'tsk_b');
    assert.equal(correlationB.conversationId, 'cnv_b');

    await waitForEvents(
      (events) =>
        events.filter((event) => event.type === AGENT_EVENT_TYPES.turnEnded).length >= 2,
      '两个回合都结束',
    );
    assert.equal(supervisor.currentTurnCorrelation(agent.id), null);
  });

  it('--interrupt 在旧回合结束前仍关联旧消息，旧 turn_end 再把关联原子交给新回合', async () => {
    supervisor = await makeSupervisor({
      turnDelayMsByTurn: { '1': 150, '2': 900 },
    });
    const agent = await createAgent();

    await supervisor.send(agent.id, {
      text: '处理 A',
      taskId: 'tsk_interrupt_a',
      conversationId: 'cnv_interrupt_a',
    });
    await supervisor.send(agent.id, {
      text: '立即改做 B',
      taskId: 'tsk_interrupt_b',
      conversationId: 'cnv_interrupt_b',
      interrupt: true,
    });

    assert.equal(
      supervisor.currentTurnCorrelation(agent.id)?.conversationId,
      'cnv_interrupt_a',
      'A 尚未发出 turn_end 时，它的迟到审批不能错挂到 B',
    );

    await waitForEvents(
      (events) => events.filter((event) => event.type === AGENT_EVENT_TYPES.turnEnded).length >= 1,
      '被打断的 A 回合结束',
    );
    assert.equal(
      supervisor.currentTurnCorrelation(agent.id)?.conversationId,
      'cnv_interrupt_b',
      'A 的 turn_end 应把关联交给 B，而不是把 B 清成 null',
    );

    await waitForEvents(
      (events) => events.filter((event) => event.type === AGENT_EVENT_TYPES.turnEnded).length >= 2,
      'B 回合结束',
    );
    assert.equal(supervisor.currentTurnCorrelation(agent.id), null);
  });

  it('额度事件落库为可辨识的类型（11 号票据此冻结厂商池）', async () => {
    supervisor = await makeSupervisor({ emitRateLimit: 'exhausted' });
    const agent = await createAgent();
    await supervisor.send(agent.id, { text: '干活' });

    const events = await waitForEvents(
      (e) => typesOf(e).includes(AGENT_EVENT_TYPES.quotaLimited),
      'quota.limited',
    );
    const quota = events.find((e) => e.type === AGENT_EVENT_TYPES.quotaLimited)!;
    assert.equal(quota.payload.exhausted, true);
    assert.equal(quota.payload.vendor, 'claude-code', '冻结是按厂商分池的，事件必须带厂商');
  });

  it('事件落库顺序严格等于 CLI 的输出顺序', async () => {
    // 归一化事件的后处理是异步的（要读写 agents 表），若不串行化，
    // 处理得慢的那条就会后落库——GUI 时间流上会看到"会话就绪"排在
    // Agent 的回复之后这种前后颠倒。seq 是 GUI 与断线补收的排序依据，必须可信。
    supervisor = await makeSupervisor({ emitToolUse: true });
    const agent = await createAgent();
    await supervisor.send(agent.id, { text: '干活' });
    await waitForEvents((e) => typesOf(e).includes(AGENT_EVENT_TYPES.turnEnded), 'turn.ended');

    const mine = (await eventLog.query({ agentId: agent.id, limit: 100 })).map((e) => e.type);
    const fromStream = mine.filter((type) =>
      [
        AGENT_EVENT_TYPES.sessionStarted,
        AGENT_EVENT_TYPES.messageText,
        AGENT_EVENT_TYPES.toolInvoked,
        AGENT_EVENT_TYPES.toolResult,
        AGENT_EVENT_TYPES.turnEnded,
      ].includes(type as never),
    );
    assert.deepEqual(
      fromStream,
      [
        AGENT_EVENT_TYPES.sessionStarted,
        AGENT_EVENT_TYPES.messageText,
        AGENT_EVENT_TYPES.toolInvoked,
        AGENT_EVENT_TYPES.toolResult,
        AGENT_EVENT_TYPES.turnEnded,
      ],
      'seq 顺序必须与 CLI 吐出的顺序一致',
    );
  });

  it('未知 Agent 报 agent_not_found（SPEC §10 点名的错误码）', async () => {
    supervisor = await makeSupervisor();
    await assert.rejects(
      () => supervisor.send('agt_nope', { text: 'hi' }),
      (error: any) => error.code === 'agent_not_found',
    );
  });

  it('可用名称当别名找到 Agent（SPEC §13：名称仅作便利别名）', async () => {
    supervisor = await makeSupervisor();
    const agent = await createAgent('前端小工');
    const found = await supervisor.get('前端小工');
    assert.equal(found.id, agent.id);
  });

  it('CLI 没装时 create 当场报前置依赖错误，且不留下建了一半的 Agent', async () => {
    // 先建记录再拉进程的话，拉不起来就会剩一条"看着是休眠、其实永远起不来"的记录，
    // 之后每条消息都会去唤醒它、失败、重试，把噪声一直放大。
    const registry = createAdapterRegistry({
      scratchDir,
      claudeCode: { command: 'definitely-not-installed-cli-xyz' },
    });
    supervisor = new AgentSupervisor({
    pools: new FakeVendorPoolGate(),
      db: testDb.db,
      eventLog,
      registry,
      settings: { maxResumeRetries: 2, resumeBackoffMs: 20 },
    });

    await assert.rejects(
      () => supervisor.create({ name: 'ghost', vendor: 'claude-code', cwd: workDir }),
      (error: any) => error.code === 'precondition_failed' && /未安装|找不到/.test(error.message),
    );
    assert.deepEqual(await supervisor.list(), [], '失败的创建不该留下 Agent 记录');
  });

  it('重名创建报 conflict 而不是悄悄建出第二个', async () => {
    supervisor = await makeSupervisor();
    await createAgent('dup');
    await assert.rejects(
      () => supervisor.create({ name: 'dup', vendor: 'claude-code', cwd: workDir }),
      (error: any) => error.code === 'conflict',
    );
  });
});

describe('Agent 监督者：崩溃后有限次 resume（SPEC §6）', () => {
  it('进程被杀 → 内核检测退出 → resume 续原会话且回原 cwd', async () => {
    supervisor = await makeSupervisor();
    const agent = await createAgent();
    await supervisor.send(agent.id, { text: '第一条' });
    await waitForEvents((e) => typesOf(e).includes(AGENT_EVENT_TYPES.turnEnded), '首个回合结束');

    // 外部把 CLI 进程杀掉（只杀这一个 pid，精确到我们自己起的那个进程）
    const pid = supervisor.processIdOf(agent.id);
    assert.ok(pid, '应能拿到被监督进程的 pid');
    process.kill(pid!);

    await waitForEvents(
      (e) => typesOf(e).includes(AGENT_EVENT_TYPES.processResumed),
      'process.resumed',
    );

    const records = await waitForRecords(2);
    assert.equal(records.length, 2, 'CLI 应被重新调起一次');
    const resumed = records[1]!;
    assert.equal(resumed.resumed, true, '重启必须走 --resume 续原会话，而不是开新会话');
    const resumeEvent = (await eventLog.query({ types: [AGENT_EVENT_TYPES.processResumed] }))[0]!;
    assert.equal(resumeEvent.payload.resumedSession, true, '事件要如实记录会话是否真的续上了');
    assert.equal(resumeEvent.payload.cwd, workDir, '事件要记下实际使用的 cwd，便于事后审计');
    assert.equal(resumed.sessionId, agent.sessionId, '续的必须是同一个会话');
    assert.equal(
      fs.realpathSync(resumed.cwd),
      fs.realpathSync(workDir),
      'SPEC §2 约束 4：resume 必须回原 cwd',
    );

    // 续接之后还能继续对话
    await supervisor.send(agent.id, { text: '第二条' });
    await waitForEvents(
      (e) =>
        e.some(
          (event) =>
            event.type === AGENT_EVENT_TYPES.messageText && String(event.payload.text).includes('第二条'),
        ),
      '续接后的回复',
    );

    const after = await supervisor.get(agent.id);
    assert.equal(after.state, 'active', '成功续接后应回到 active');
  });

  it('重试耗尽 → Agent 标异常 + 产生通知事件', async () => {
    // 用"每次起来就崩"建模：这正是重试上限要防的场景（配置错、CLI 没登录），
    // 而且不必先发消息——发消息会与崩溃赛跑，让用例本身变得不确定。
    supervisor = await makeSupervisor({ crashOnStart: true });
    const agent = await createAgent();

    const events = await waitForEvents(
      (e) => typesOf(e).includes(NOTIFICATION_EVENT_TYPES.agentFailed),
      'notification.agent.failed',
    );

    const record = await supervisor.get(agent.id);
    assert.equal(record.state, 'error', '重试耗尽后 Agent 必须标成异常态');

    const resumed = events.filter((e) => e.type === AGENT_EVENT_TYPES.processResumed);
    assert.equal(resumed.length, 2, 'maxResumeRetries=2 就该正好重试两次，不多不少');

    const failed = events.find((e) => e.type === AGENT_EVENT_TYPES.processFailed)!;
    assert.equal(failed.agentId, agent.id);

    const notification = events.find((e) => e.type === NOTIFICATION_EVENT_TYPES.agentFailed)!;
    assert.equal(notification.payload.needsHuman, true, '通知事件要能被 Inbox 投影认出来');
    assert.match(String(notification.payload.message), /重试|resume/);
  });

  it('异常态的 Agent 不再自动重启，须显式 wake', async () => {
    supervisor = await makeSupervisor({ crashOnStart: true });
    const agent = await createAgent();
    await waitForEvents(
      (e) => typesOf(e).includes(NOTIFICATION_EVENT_TYPES.agentFailed),
      'notification.agent.failed',
    );

    const countAfterFailure = readRecords().length;
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(readRecords().length, countAfterFailure, '标异常之后不该还在后台反复重启');

    await assert.rejects(
      () => supervisor.send(agent.id, { text: '再试' }),
      // conflict 而不是 precondition_failed（22 号票）：异常态是对象自己的状态，
      // 不是环境缺了什么；脚本得能把"等 Docker 起来再试"和"这个 Agent 起不来"分开。
      (error: any) => error.code === 'conflict' && /异常态/.test(error.message),
      '异常态下发消息应报清晰的状态冲突错误',
    );
  });

  it('主动休眠不触发 resume 重试（正常退出与崩溃必须可区分）', async () => {
    supervisor = await makeSupervisor();
    const agent = await createAgent();
    await supervisor.send(agent.id, { text: 'hi' });
    await waitForEvents((e) => typesOf(e).includes(AGENT_EVENT_TYPES.turnEnded), 'turn.ended');

    const slept = await supervisor.sleep(agent.id);
    assert.equal(slept.state, 'sleeping');
    assert.equal(supervisor.processIdOf(agent.id), null);

    await new Promise((r) => setTimeout(r, 300));
    const events = await eventLog.query({ limit: 1000 });
    assert.ok(
      !typesOf(events).includes(AGENT_EVENT_TYPES.processResumed),
      '主动休眠不该被当成崩溃去重试',
    );
    assert.equal(readRecords().length, 1);
  });

  it('休眠后发消息自动唤醒并 resume 原会话（回原 cwd）', async () => {
    supervisor = await makeSupervisor();
    const agent = await createAgent();
    await supervisor.send(agent.id, { text: 'hi' });
    await waitForEvents((e) => typesOf(e).includes(AGENT_EVENT_TYPES.turnEnded), 'turn.ended');
    await supervisor.sleep(agent.id);

    await supervisor.send(agent.id, { text: '醒醒' });
    await waitForEvents(
      (e) =>
        e.some(
          (event) =>
            event.type === AGENT_EVENT_TYPES.messageText && String(event.payload.text).includes('醒醒'),
        ),
      '唤醒后的回复',
    );

    const records = await waitForRecords(2);
    assert.equal(records.length, 2);
    assert.equal(records[1]!.resumed, true);
    assert.equal(fs.realpathSync(records[1]!.cwd), fs.realpathSync(workDir));
  });
});

describe('Agent 监督者：内核停机', () => {
  it('stopAll 停掉全部子进程，不留孤儿', async () => {
    supervisor = await makeSupervisor();
    const a = await createAgent('a');
    const b = await createAgent('b');
    const pids = [supervisor.processIdOf(a.id), supervisor.processIdOf(b.id)];
    assert.ok(pids.every((pid) => pid !== null));

    await supervisor.stopAll();

    for (const pid of pids) {
      assert.throws(() => process.kill(pid!, 0), `子进程 ${pid} 应已退出，不能留孤儿烧用户额度`);
    }
  });
});
