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
import { createApprovalGate } from '../../src/kernel/approvals/gate.js';
import { approvalToolRef } from '../../src/kernel/adapters/approval.js';
import type { ApprovalPort } from '../../src/kernel/approvals/service.js';
import type { ApprovalPolicy } from '../../src/shared/config.js';
import type { KernelEvent } from '../../src/kernel/events/types.js';
import { FakeVendorPoolGate } from '../helpers/quota-gate.js';

/**
 * 逐操作审批在**拉进程这一侧**的执法（15 号票；SPEC §2 约束 5）。
 *
 * 用假 CLI：这里要验的是"旗标到底有没有传下去"与"不支持的组合会不会被拒"，
 * 反复起进程几十次，真 CLI 既没必要也在烧额度（SPEC §2 约束 2）。
 * 旗标传没传是唯一可离线验证的事实——假 CLI 不会真的回调审批工具。
 */

const ROOT = path.resolve(fileURLToPath(import.meta.url), '../../..');
const FAKE_CLI = path.join(ROOT, 'test', 'helpers', 'fake-claude-cli.mjs');
const TOOL = approvalToolRef('coagenthub');

let testDb: TestDb;
let eventLog: EventLog;
let supervisor: AgentSupervisor;
let workDir: string;
let scratchDir: string;
let recordFile: string;

const fakePort: ApprovalPort = {
  request: async () => ({ outcome: 'approved', note: null, itemId: 'evt_fake' }),
};

function makeSupervisor(options: {
  policy: ApprovalPolicy;
  /** false = 这次不注入内核工具面（审批桥不存在） */
  mcp?: boolean;
  /**
   * 静态审批档位，默认 `default`。
   *
   * **不能省**：`default` 是唯一实测过"每一次授权都走审批桥"的档位，而平台的
   * 出厂默认静态档是 `accept-edits`——实测那一档下审批桥零回调，所以它与开着的
   * 逐操作审批是一份自相矛盾的配置，会被判据当场拒绝。这里显式写死，
   * 是为了让"档位冲突"与"厂商缺口"两条闸门在测试里各自独立可见。
   */
  permissionMode?: 'default' | 'accept-edits' | 'plan' | 'bypass';
}): AgentSupervisor {
  const registry = createAdapterRegistry({
    scratchDir,
    claudeCode: {
      command: process.execPath,
      commandArgs: [FAKE_CLI],
      env: { ...process.env, COAGENT_FAKE_BEHAVIOR: JSON.stringify({ recordFile }) },
    },
    codex: {
      command: process.execPath,
      commandArgs: [FAKE_CLI],
      // 非 Windows 判据，免得 Codex 在本机被 windowsSandboxRefusal 先拦掉——
      // 这个文件验的是审批那道闸门，两道闸门要能各自独立测到
      windowsSandbox: 'bypass',
      env: { ...process.env, COAGENT_FAKE_BEHAVIOR: JSON.stringify({ recordFile }) },
    },
  });
  return new AgentSupervisor({
    pools: new FakeVendorPoolGate(),
    db: testDb.db,
    eventLog,
    registry,
    settings: {
      maxResumeRetries: 0,
      resumeBackoffMs: 10,
      defaultPermission: { mode: options.permissionMode ?? 'default' },
    },
    approvals: createApprovalGate({
      policy: options.policy,
      service: fakePort,
      capabilitiesOf: (vendor) => registry.get(vendor).capabilities,
      permissionMode: options.permissionMode ?? 'default',
      serverName: 'coagenthub',
    }),
    ...(options.mcp === false
      ? {}
      : { mcpConfigFor: async () => ({ mcpServers: { coagenthub: { url: 'http://127.0.0.1:1/mcp/x' } } }) }),
  });
}

beforeEach(async () => {
  testDb = await createTestDb();
  eventLog = new EventLog(testDb.db);
  workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coagenthub-test-appr-cwd-'));
  scratchDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coagenthub-test-appr-scratch-'));
  recordFile = path.join(scratchDir, 'invocations.jsonl');
});

afterEach(async () => {
  await supervisor?.stopAll().catch(() => undefined);
  await testDb?.close();
  removeTempDir(workDir);
  removeTempDir(scratchDir);
});

async function waitForRecords(count: number, timeoutMs = 15_000): Promise<Array<Record<string, any>>> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const records = fs.existsSync(recordFile)
      ? fs
          .readFileSync(recordFile, 'utf8')
          .split('\n')
          .filter((l) => l.trim() !== '')
          .map((l) => JSON.parse(l))
      : [];
    if (records.length >= count) return records;
    if (Date.now() > deadline) assert.fail(`等 CLI 被调起 ${count} 次超时，实得 ${records.length}`);
    await new Promise((r) => setTimeout(r, 30));
  }
}

async function waitForEvents(
  predicate: (events: KernelEvent[]) => boolean,
  label: string,
  timeoutMs = 15_000,
): Promise<KernelEvent[]> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const events = await eventLog.query({ limit: 500 });
    if (predicate(events)) return events;
    if (Date.now() > deadline) {
      assert.fail(`等待「${label}」超时；现有事件：\n${events.map((e) => e.type).join('\n')}`);
    }
    await new Promise((r) => setTimeout(r, 40));
  }
}

describe('拉进程时的逐操作审批执法（15 号票）', () => {
  it('required + Claude Code → --permission-prompt-tool 真的进了 argv', async () => {
    supervisor = makeSupervisor({ policy: 'required' });
    await supervisor.create({ name: 'coagenthub-test-a1', vendor: 'claude-code', cwd: workDir });

    const argv: string[] = (await waitForRecords(1))[0]!.argv;
    const index = argv.indexOf('--permission-prompt-tool');
    assert.ok(index >= 0, `argv 里没有 --permission-prompt-tool：${argv.join(' ')}`);
    assert.equal(argv[index + 1], TOOL, '工具名必须带完整 mcp__<server>__ 前缀，CLI 只认这个形态');
  });

  /**
   * 出厂零配置那一格：`approvalMode: off` + `permissionMode: accept-edits`。
   * 它必须一个字都不传审批相关的旗标，而静态策略照常生效——审批默认关着，
   * 是因为审批会阻塞 Agent 的一步操作直到人回应，而 v1 里 Agent 大量时间无人值守。
   */
  it('off + accept-edits（出厂默认组合）→ 不传审批旗标，静态策略照旧', async () => {
    supervisor = makeSupervisor({ policy: 'off', permissionMode: 'accept-edits' });
    await supervisor.create({ name: 'coagenthub-test-a2', vendor: 'claude-code', cwd: workDir });

    const argv: string[] = (await waitForRecords(1))[0]!.argv;
    assert.ok(!argv.includes('--permission-prompt-tool'));
    const index = argv.indexOf('--permission-mode');
    assert.ok(index >= 0, `静态策略仍然生效，argv：${argv.join(' ')}`);
    assert.equal(argv[index + 1], 'acceptEdits');
  });

  /**
   * 本票最要紧的一条：`required` 档下不支持的厂商**拒绝创建**，
   * 而且拒绝发生在建记录之前——先建后失败会留下一条永远起不来的 Agent。
   */
  it('required + Codex → 拒绝创建，且不留下一条起不来的 Agent 记录', async () => {
    supervisor = makeSupervisor({ policy: 'required' });
    await assert.rejects(
      supervisor.create({ name: 'coagenthub-test-a3', vendor: 'codex', cwd: workDir }),
      (error: any) => {
        assert.equal(error.code, 'precondition_failed');
        assert.match(String(error.message), /perOperationApproval = false/);
        assert.match(String(error.message), /claude-code/);
        return true;
      },
    );
  });

  /**
   * 静态档位那道闸门在拉进程这一侧同样执法（15 号票收尾补）。
   *
   * 配置层（loadConfig）已经把这条矛盾挡在守护进程启动之前，但那不够：
   * 直接构造监督者的调用方（别的票、将来的 GUI 后端、测试）绕过了配置层。
   * 判据是同一个函数，所以这里拿到的是同一段话。
   */
  it('required + accept-edits（出厂默认静态档）→ 拒绝拉起，说明要两项一起改', async () => {
    supervisor = makeSupervisor({ policy: 'required', permissionMode: 'accept-edits' });
    await assert.rejects(
      supervisor.create({ name: 'coagenthub-test-a7', vendor: 'claude-code', cwd: workDir }),
      (error: any) => {
        assert.equal(error.code, 'precondition_failed');
        assert.match(String(error.message), /自相矛盾/);
        assert.match(String(error.message), /两项一起改/);
        return true;
      },
    );
  });

  it('required + bypass → 拒绝拉起（实测那一档审批桥零回调，操作照常执行）', async () => {
    supervisor = makeSupervisor({ policy: 'required', permissionMode: 'bypass' });
    await assert.rejects(
      supervisor.create({ name: 'coagenthub-test-a8', vendor: 'claude-code', cwd: workDir }),
      (error: any) => {
        assert.match(String(error.message), /跳过全部权限询问/);
        return true;
      },
    );
  });

  it('where-supported + Codex → 起得来，但留一条说清"这台没人把关"的事件', async () => {
    supervisor = makeSupervisor({ policy: 'where-supported' });
    const agent = await supervisor.create({
      name: 'coagenthub-test-a4',
      vendor: 'codex',
      cwd: workDir,
    });

    const events = await waitForEvents(
      (e) =>
        e.some(
          (x) =>
            x.agentId === agent.id &&
            x.type === AGENT_EVENT_TYPES.error &&
            x.payload.detail === 'per_operation_approval_degraded',
        ),
      '降级事件',
    );
    const degraded = events.find(
      (e) => e.payload.detail === 'per_operation_approval_degraded',
    )!;
    // 降级可以发生（用户在这一档里主动选的），但绝不能安静地发生
    assert.match(String(degraded.payload.message), /不会/);
    assert.match(String(degraded.payload.message), /required/, '要告诉他怎么改成"没有例外"');
  });

  it('本次有没有审批写进 process.started —— 事后审计只能靠它', async () => {
    supervisor = makeSupervisor({ policy: 'required' });
    const agent = await supervisor.create({
      name: 'coagenthub-test-a5',
      vendor: 'claude-code',
      cwd: workDir,
    });
    const events = await waitForEvents(
      (e) => e.some((x) => x.type === AGENT_EVENT_TYPES.processStarted && x.agentId === agent.id),
      'process.started',
    );
    const started = events.find((e) => e.type === AGENT_EVENT_TYPES.processStarted)!;
    assert.equal(started.payload.approvalTool, TOOL);
  });

  /**
   * 工具面没注入成功时不许传旗标。
   *
   * 传了的话，CLI 会在第一次要审批时找不到那个 MCP 工具——实测形态是那一步操作
   * 直接失败，而原因看起来与审批毫无关系。与 additionalDirectories 同构的坑，
   * 本项目已经栽过一次。
   */
  it('没注入 MCP 工具面 → 不传旗标并留一条降级说明（审批桥根本不存在）', async () => {
    supervisor = makeSupervisor({ policy: 'required', mcp: false });
    const agent = await supervisor.create({
      name: 'coagenthub-test-a6',
      vendor: 'claude-code',
      cwd: workDir,
    });

    const argv: string[] = (await waitForRecords(1))[0]!.argv;
    assert.ok(!argv.includes('--permission-prompt-tool'), '传了旗标而工具不存在 = 第一步就凭空失败');
    const events = await waitForEvents(
      (e) =>
        e.some(
          (x) =>
            x.agentId === agent.id && x.payload.detail === 'per_operation_approval_degraded',
        ),
      '降级事件',
    );
    assert.match(
      String(events.find((e) => e.payload.detail === 'per_operation_approval_degraded')!.payload.message),
      /审批桥/,
    );
  });
});

/**
 * 打断产生独立事件（15 号票第 3 条：介入动作全程可见，GUI 靠这些事件渲染）。
 *
 * 单独一条事件而不是只靠 messageDelivered 里的一个布尔字段：GUI 的 A 型时间流
 * 要在"人打断了它"这一刻画一条线，而按 payload 里的布尔值过滤事件等于要求
 * 每个消费者都知道那条事件的 payload 形状——把一件独立的事藏在别人的字段里，
 * 最后一定有视图漏掉它。
 */
describe('人打断一个回合会产生独立事件（15 号票）', () => {
  it('interrupt 走完 → agent.turn.interrupted，payload 说清是谁打断的', async () => {
    supervisor = makeSupervisor({ policy: 'off' });
    const agent = await supervisor.create({
      name: 'coagenthub-test-int',
      vendor: 'claude-code',
      cwd: workDir,
    });
    await supervisor.send(agent.id, { text: '停，你在改错的文件', interrupt: true });

    const events = await waitForEvents(
      (e) => e.some((x) => x.type === AGENT_EVENT_TYPES.turnInterrupted),
      'turn.interrupted',
    );
    const interrupted = events.find((e) => e.type === AGENT_EVENT_TYPES.turnInterrupted)!;
    assert.equal(interrupted.agentId, agent.id);
    assert.equal(interrupted.payload.by, 'human');
    assert.equal(interrupted.payload.vendor, 'claude-code');
  });

  it('不打断的普通消息**不**产生这条事件——两者在时间流上必须能分辨', async () => {
    supervisor = makeSupervisor({ policy: 'off' });
    const agent = await supervisor.create({
      name: 'coagenthub-test-noint',
      vendor: 'claude-code',
      cwd: workDir,
    });
    await supervisor.send(agent.id, { text: '继续' });

    await waitForEvents(
      (e) => e.some((x) => x.type === AGENT_EVENT_TYPES.messageDelivered && x.agentId === agent.id),
      'message.delivered',
    );
    const events = await eventLog.query({ limit: 500 });
    assert.ok(!events.some((e) => e.type === AGENT_EVENT_TYPES.turnInterrupted));
  });

  it('Agent 想打断另一个 Agent 仍然被拒（mayInterrupt 是唯一执法点，本票没有绕过它）', async () => {
    supervisor = makeSupervisor({ policy: 'off' });
    const agent = await supervisor.create({
      name: 'coagenthub-test-peer',
      vendor: 'claude-code',
      cwd: workDir,
    });
    await assert.rejects(
      supervisor.send(agent.id, { text: '停下', interrupt: true, actor: 'agent:agt_other' }),
      (error: any) => {
        assert.equal(error.code, 'invalid_request');
        assert.match(String(error.message), /Agent 间永不互相打断/);
        return true;
      },
    );
  });
});
