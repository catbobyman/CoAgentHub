import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createTestDb, type TestDb } from '../helpers/db.js';
import { removeTempDir } from '../helpers/tmpdir.js';
import { EventLog } from '../../src/kernel/events/event-log.js';
import { AgentSupervisor } from '../../src/kernel/agents/supervisor.js';
import { AGENT_EVENT_TYPES } from '../../src/kernel/agents/events.js';
import { createAdapterRegistry } from '../../src/kernel/adapters/registry.js';
import { resolveExecutable } from '../../src/kernel/adapters/spawn.js';
import type { KernelEvent } from '../../src/kernel/events/types.js';
import type { VendorId } from '../../src/kernel/adapters/types.js';
import { FakeVendorPoolGate } from '../helpers/quota-gate.js';

/**
 * 打在**真** CLI 上的生命周期验证（票 010）。
 *
 * ## 为什么只有这两条在这里
 *
 * SPEC §2 约束 2：订阅额度按账号共享、耗尽是一等故障态。每跑一次真的 `claude`
 * / `codex` 都在烧用户的额度，所以生命周期的行为面（三态、排队、看门狗、对账、
 * 补投计数）一律打在假 CLI 上（agent-lifecycle.test.ts）。
 *
 * 留在这里的只有假 CLI **原理上答不了**的两个问题：
 *
 * 1. **休眠之后被消息唤醒，真的 resume 回了原会话、原 cwd 吗？**
 *    这是 SPEC §2 约束 4 的执法点。假 CLI 只能证明我们传了 `--resume <id>`；
 *    "那个 id 在真 CLI 那边真的能续上上下文"只有真 CLI 答得了，而它失败时的症状
 *    极其隐蔽——目录错了 Claude Code 会**当新会话开，不报任何错**。
 * 2. **排队注入的「历史区 + 当前消息」格式，真实模型吃不吃得下？**
 *    假 CLI 只会把字节原样回显，证明不了模型读懂了。这里让模型必须**同时**用到
 *    历史区里的一个数和当前消息里的一个数才能答对——答错就说明这个格式没起作用。
 *
 * ## 成本
 *
 * 每家两个回合（Claude 4 次、Codex 2 次模型调用），且默认不跑：
 * 要显式开 `COAGENTHUB_TEST_REAL_CLAUDE=1` / `COAGENTHUB_TEST_REAL_CODEX=1`。
 */

const REAL_CLAUDE = process.env.COAGENTHUB_TEST_REAL_CLAUDE === '1';
const REAL_CODEX = process.env.COAGENTHUB_TEST_REAL_CODEX === '1';
const CLAUDE_COMMAND = process.env.COAGENTHUB_CLAUDE_COMMAND ?? 'claude';
const CODEX_COMMAND = process.env.COAGENTHUB_CODEX_COMMAND ?? 'codex';

let testDb: TestDb;
let eventLog: EventLog;
let supervisor: AgentSupervisor;
let workDir: string;
let scratchDir: string;

beforeEach(async () => {
  testDb = await createTestDb();
  eventLog = new EventLog(testDb.db);
  workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent-real-life-cwd-'));
  scratchDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent-real-life-scratch-'));
  supervisor = new AgentSupervisor({
    pools: new FakeVendorPoolGate(),
    db: testDb.db,
    eventLog,
    registry: createAdapterRegistry({
      scratchDir,
      claudeCode: { command: CLAUDE_COMMAND },
      // 显式放权：默认档在 Windows 上拒绝创建 Codex Agent（21 号票顺带修·甲），
      // 而这条真实链路要的是"真模型读不读得懂排队合并后的消息包"，不是那道闸门。
      codex: { command: CODEX_COMMAND, windowsSandbox: 'bypass' },
    }),
    // 真 CLI 上不做崩溃重试：一次失败的重试就是一次额外的额度支出
    settings: { maxResumeRetries: 0, resumeBackoffMs: 100 },
  });
});

afterEach(async () => {
  // 精确清理我们自己起的那几个进程；绝不做任何批量杀进程的事
  await supervisor?.stopAll().catch(() => undefined);
  await testDb?.close();
  removeTempDir(workDir);
  removeTempDir(scratchDir);
});

async function waitForTurns(count: number, timeoutMs = 240_000): Promise<KernelEvent[]> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const events = await eventLog.query({ limit: 1000 });
    if (events.filter((e) => e.type === AGENT_EVENT_TYPES.turnEnded).length >= count) return events;
    if (Date.now() > deadline) {
      assert.fail(
        `等待 ${count} 个回合结束超时；事件日志现有：\n` +
          events.map((e) => `${e.type} ${JSON.stringify(e.payload).slice(0, 200)}`).join('\n'),
      );
    }
    await new Promise((r) => setTimeout(r, 500));
  }
}

async function saidTexts(agentId: string): Promise<string[]> {
  const events = await eventLog.query({
    agentId,
    types: [AGENT_EVENT_TYPES.messageText, AGENT_EVENT_TYPES.turnEnded],
    limit: 200,
    order: 'asc',
  });
  return events.map((e) => String(e.payload.text ?? ''));
}

/** 随便一个不可能被模型"猜中"的口令。 */
const passphrase = (): string => `KV-${Math.floor(Math.random() * 900000 + 100000)}`;

describe(
  '真 Claude Code：休眠 → 消息唤醒 → resume 回原会话原 cwd（SPEC §2 约束 4）',
  { skip: !(REAL_CLAUDE && resolveExecutable(CLAUDE_COMMAND) !== null) && '需 COAGENTHUB_TEST_REAL_CLAUDE=1 且已安装 claude' },
  () => {
    it('唤醒之后它还记得休眠之前说过的口令（真实模型 2 次调用）', async () => {
      const code = passphrase();
      const agent = await supervisor.create({
        name: 'real-w1',
        vendor: 'claude-code' as VendorId,
        cwd: workDir,
      });

      await supervisor.send(agent.id, {
        text: `请记住这个口令：${code}。不要做任何别的事，只回复"好"。`,
      });
      await waitForTurns(1);

      const slept = await supervisor.sleep(agent.id);
      assert.equal(slept.state, 'sleeping');
      assert.equal(supervisor.processIdOf(agent.id), null, '休眠必须真的没有进程');
      const sessionBefore = slept.sessionId;

      // 唤醒靠的就是一条普通的定向消息（SPEC §7）
      await supervisor.send(agent.id, {
        text: '刚才我让你记的口令是什么？只输出那个口令本身，不要别的字。',
      });
      await waitForTurns(2);

      const texts = (await saidTexts(agent.id)).join('\n');
      assert.match(
        texts,
        new RegExp(code),
        '唤醒后它必须还记得口令 —— 记不得就说明 resume 实际开了一个新会话（Claude Code 目录不符时会静默这么做）',
      );

      const after = await supervisor.get(agent.id);
      assert.equal(after.sessionId, sessionBefore, '会话 id 不该在唤醒时被换掉');

      // SPEC §2 约束 4 的另一半：CLI 自报的 cwd 必须与我们记下的一致。
      // 不一致时监督者会产出 cwd_mismatch 错误事件（见 supervisor 的运行时执法点）。
      const sessions = await eventLog.query({
        agentId: agent.id,
        types: [AGENT_EVENT_TYPES.sessionStarted],
        limit: 10,
        order: 'asc',
      });
      assert.ok(sessions.length >= 2, '休眠前后各该有一条会话就绪事件');
      for (const session of sessions) {
        assert.equal(
          fs.realpathSync(String(session.payload.cwd)),
          fs.realpathSync(workDir),
          'resume 必须回原 cwd',
        );
      }
      const mismatches = (
        await eventLog.query({ agentId: agent.id, types: [AGENT_EVENT_TYPES.error], limit: 20 })
      ).filter((e) => e.payload.detail === 'cwd_mismatch');
      assert.deepEqual(mismatches, [], '不该有任何 cwd 不符告警');
    });
  },
);

describe(
  '真 Claude Code：排队注入的「历史区 + 当前消息」，模型真的读得懂',
  { skip: !(REAL_CLAUDE && resolveExecutable(CLAUDE_COMMAND) !== null) && '需 COAGENTHUB_TEST_REAL_CLAUDE=1 且已安装 claude' },
  () => {
    it('必须同时用到历史区里的数与当前消息里的数才答得对（真实模型 2 次调用）', async () => {
      const a = 137;
      const b = 226;
      const agent = await supervisor.create({
        name: 'real-w2',
        vendor: 'claude-code' as VendorId,
        cwd: workDir,
      });

      // 第一条当场投；后两条落在回合中，按 SPEC §6 排队，回合结束合成一个包
      await supervisor.send(agent.id, { text: '请只回复"开始"两个字，不要做别的事。' });
      await supervisor.send(agent.id, { text: `请记下 A = ${a}。只回复"收到"。` });
      await supervisor.send(agent.id, {
        text: `B = ${b}。现在请把 A 与 B 相加，**只输出那个和**，不要写算式也不要解释。`,
      });

      await waitForTurns(2);

      const delivered = await eventLog.query({
        agentId: agent.id,
        types: [AGENT_EVENT_TYPES.messageDelivered],
        limit: 10,
        order: 'asc',
      });
      assert.equal(delivered.length, 2, '三条消息应合成两次注入');
      assert.equal(delivered[1]!.payload.historyCount, 1, '第二次注入必须带一条历史');

      const texts = (await saidTexts(agent.id)).join('\n');
      assert.match(
        texts,
        new RegExp(String(a + b)),
        `模型必须同时读到历史区里的 A=${a} 与当前消息里的 B=${b}；` +
          '答不对就说明这个格式在真实模型上没起作用（历史区被当成已处理的上文跳过了）',
      );
    });
  },
);

describe(
  '真 Codex：一次性形态下同一个消息包格式照样成立',
  { skip: !(REAL_CODEX && resolveExecutable(CODEX_COMMAND) !== null) && '需 COAGENTHUB_TEST_REAL_CODEX=1 且已安装 codex' },
  () => {
    it('排队合并后的包，一次性形态的模型也读得懂（真实模型 2 次调用）', async () => {
      // 一次性形态的排队路径与常驻形态完全不同（进程在回合间隙根本不存在），
      // 但注入的字节是同一个内核函数产出的 —— 这条用例验的正是"同一份字节，
      // 两种形态、两个厂商都吃得下"。
      const a = 341;
      const b = 158;
      const agent = await supervisor.create({
        name: 'real-cx1',
        vendor: 'codex' as VendorId,
        cwd: workDir,
      });

      await supervisor.send(agent.id, { text: '请只回复"开始"两个字，不要做别的事。' });
      await supervisor.send(agent.id, { text: `请记下 A = ${a}。只回复"收到"。` });
      await supervisor.send(agent.id, {
        text: `B = ${b}。现在请把 A 与 B 相加，**只输出那个和**，不要写算式也不要解释。`,
      });

      await waitForTurns(2);

      const texts = (await saidTexts(agent.id)).join('\n');
      assert.match(texts, new RegExp(String(a + b)));
    });
  },
);
