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
import { createAdapterRegistry } from '../../src/kernel/adapters/registry.js';
import { VendorPools } from '../../src/kernel/quota/pool.js';

/**
 * 回合边界钩子的**接线**（09 号票）。
 *
 * ## 这个文件守的是什么
 *
 * `kernel-observers.test.ts` 验的是观察者本身——给它快照它算得对、重叠回合它不
 * 乱指认。但它是**直接调 `onTurnStart` / `onTurnEnd`** 的，等于绕过了这根线：
 *
 *   daemon.ts 装配 turnObserver → supervisor 在回合开始/结束时调它
 *
 * 线断了的症状是**观察者静默失效**：报警器还在墙上，那 30 条测试还全绿，
 * 但它永远不会响了。而"再也没有警告"与"最近确实没人越权"，从外面看一模一样。
 * 09 号票的设计文档 §一 专门论证过这类"失灵无症状"是本方案最该防的东西，
 * 结果自己在接线处留了一段裸奔——这个文件补上。
 *
 * 所以这里**不验观察者的判断**，只验三件事：回合起了会调 start、回合完了会调
 * end、看门狗回收卡死回合时调 forgetTurn（而不是照常 end——那种回合没有可信的
 * 结束时刻，硬对比会把回收之后别人写的东西记到它头上）。
 */

const ROOT = path.resolve(fileURLToPath(import.meta.url), '../../..');
const FAKE_CLAUDE = path.join(ROOT, 'test', 'helpers', 'fake-claude-cli.mjs');

interface Call {
  hook: 'start' | 'end' | 'forget';
  agentId: string;
}

let testDb: TestDb;
let eventLog: EventLog;
let supervisor: AgentSupervisor;
let pools: VendorPools;
let detach: (() => void) | null = null;
let workDir: string;
let scratchDir: string;
let calls: Call[];

function setup(): void {
  const registry = createAdapterRegistry({
    scratchDir,
    claudeCode: {
      command: process.execPath,
      commandArgs: [FAKE_CLAUDE],
      env: { ...process.env, COAGENT_FAKE_BEHAVIOR: JSON.stringify({}) },
    },
  });
  pools = new VendorPools({
    eventLog,
    maxConcurrent: { 'claude-code': 2, codex: 1, kimi: 1 },
    capabilitiesOf: (vendor) => registry.get(vendor).capabilities,
  });
  detach = pools.attach();
  supervisor = new AgentSupervisor({
    db: testDb.db,
    eventLog,
    registry,
    pools,
    settings: { maxResumeRetries: 0, resumeBackoffMs: 20, turnWatchdogMs: 1_000 },
    // 记录式替身：这里要验的是"内核到底叫没叫它"，不是它叫醒之后干了什么。
    turnObserver: {
      onTurnStart: async (agentId) => {
        calls.push({ hook: 'start', agentId });
      },
      onTurnEnd: async (agentId) => {
        calls.push({ hook: 'end', agentId });
      },
      forgetTurn: (agentId) => {
        calls.push({ hook: 'forget', agentId });
      },
    },
  });
}

beforeEach(async () => {
  testDb = await createTestDb();
  eventLog = new EventLog(testDb.db);
  workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent-turnobs-cwd-'));
  scratchDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent-turnobs-scratch-'));
  calls = [];
  setup();
});

afterEach(async () => {
  detach?.();
  detach = null;
  await supervisor?.stopAll().catch(() => undefined);
  await testDb?.close();
  removeTempDir(workDir);
  removeTempDir(scratchDir);
});

/** 钩子走的是 track() 后台任务，不在 send 的同步路径上——所以要等。 */
async function waitForCalls(
  predicate: (calls: Call[]) => boolean,
  label: string,
  timeoutMs = 15_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (predicate(calls)) return;
    if (Date.now() > deadline) {
      assert.fail(
        `等待「${label}」超时；已记录的钩子调用：\n` +
          (calls.map((c) => `${c.hook} ${c.agentId}`).join('\n') || '（一次都没有）'),
      );
    }
    await new Promise((r) => setTimeout(r, 50));
  }
}

describe('回合边界钩子的接线（09 号票）', () => {
  it('一个回合跑完，start 与 end 各被调一次，且 start 在 end 之前', async () => {
    const agent = await supervisor.create({ name: 'obs-1', vendor: 'claude-code', cwd: workDir });
    await supervisor.send(agent.id, { text: '干点活' });

    await waitForCalls(
      (list) => list.some((c) => c.hook === 'end' && c.agentId === agent.id),
      'onTurnEnd',
    );

    const mine = calls.filter((c) => c.agentId === agent.id);
    assert.deepEqual(
      mine.map((c) => c.hook),
      ['start', 'end'],
      '顺序反了或少一个，观察者拿到的基线就不是这一回合的',
    );
  });

  it('连续两个回合各有一对 start/end，不会攒成一对', async () => {
    const agent = await supervisor.create({ name: 'obs-2', vendor: 'claude-code', cwd: workDir });
    await supervisor.send(agent.id, { text: '第一轮' });
    await waitForCalls(
      (list) => list.filter((c) => c.hook === 'end' && c.agentId === agent.id).length === 1,
      '第一个回合结束',
    );
    await supervisor.send(agent.id, { text: '第二轮' });
    await waitForCalls(
      (list) => list.filter((c) => c.hook === 'end' && c.agentId === agent.id).length === 2,
      '第二个回合结束',
    );

    assert.deepEqual(
      calls.filter((c) => c.agentId === agent.id).map((c) => c.hook),
      ['start', 'end', 'start', 'end'],
      '每个回合都要重新拍一次基线——沿用上一轮的基线会把上一轮的改动重复报一遍',
    );
  });

  it('两个 Agent 并发时钩子各记各的，不串台', async () => {
    const a = await supervisor.create({ name: 'obs-a', vendor: 'claude-code', cwd: workDir });
    const b = await supervisor.create({ name: 'obs-b', vendor: 'claude-code', cwd: workDir });
    await supervisor.send(a.id, { text: 'A 的活' });
    await supervisor.send(b.id, { text: 'B 的活' });

    await waitForCalls(
      (list) =>
        list.some((c) => c.hook === 'end' && c.agentId === a.id) &&
        list.some((c) => c.hook === 'end' && c.agentId === b.id),
      '两个回合都结束',
    );
    for (const id of [a.id, b.id]) {
      assert.deepEqual(
        calls.filter((c) => c.agentId === id).map((c) => c.hook),
        ['start', 'end'],
      );
    }
  });

  it('看门狗回收卡死回合时调 forgetTurn，而不是照常走 end', async () => {
    const agent = await supervisor.create({ name: 'obs-wd', vendor: 'claude-code', cwd: workDir });
    await supervisor.send(agent.id, { text: '会卡住的活' });
    await waitForCalls(
      (list) => list.some((c) => c.hook === 'start' && c.agentId === agent.id),
      'onTurnStart',
    );

    // 假 CLI 跑得快，这一轮多半已经自己结束了；只有确实还在飞的回合才轮得到看门狗。
    // 所以这里先重新起一个回合并在它结束前动手——用一个远未来的时刻强制过期。
    calls.length = 0;
    await supervisor.send(agent.id, { text: '第二轮，交给看门狗' });
    const watchdog = await supervisor.releaseStuckTurns(Date.now() + 3_600_000);

    if (watchdog.released.includes(agent.id)) {
      await waitForCalls(
        (list) => list.some((c) => c.hook === 'forget' && c.agentId === agent.id),
        'forgetTurn',
        5_000,
      );
      const hooksAfterRelease = calls
        .filter((c) => c.agentId === agent.id)
        .map((c) => c.hook)
        .filter((hook) => hook !== 'start');
      assert.equal(
        hooksAfterRelease[0],
        'forget',
        '被回收的回合没有可信的结束时刻：硬走 end 会把回收之后别人写的东西记到它头上',
      );
    } else {
      // 回合已经自己结束了，看门狗没抓到——那这一轮就该是正常的 end。
      // 不 skip 也不放空：把这条断言留着，至少证明钩子确实被调过。
      await waitForCalls(
        (list) => list.some((c) => c.hook === 'end' && c.agentId === agent.id),
        '正常 onTurnEnd（看门狗未命中）',
      );
    }
  });

  it('没装 turnObserver 时一切照常——观察者是旁观者，不是回合的前置条件', async () => {
    const bare = new AgentSupervisor({
      db: testDb.db,
      eventLog,
      registry: createAdapterRegistry({
        scratchDir,
        claudeCode: {
          command: process.execPath,
          commandArgs: [FAKE_CLAUDE],
          env: { ...process.env, COAGENT_FAKE_BEHAVIOR: JSON.stringify({}) },
        },
      }),
      pools,
      settings: { maxResumeRetries: 0, resumeBackoffMs: 20 },
    });
    try {
      const agent = await bare.create({ name: 'obs-none', vendor: 'claude-code', cwd: workDir });
      await bare.send(agent.id, { text: '没人旁观也要能干活' });
      assert.deepEqual(
        calls.filter((c) => c.agentId === agent.id),
        [],
        '这个 supervisor 没装观察者，不该有任何钩子被记到',
      );
    } finally {
      await bare.stopAll().catch(() => undefined);
    }
  });
});
