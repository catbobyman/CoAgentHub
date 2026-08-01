import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createTestDb, type TestDb } from '../helpers/db.js';
import { removeTempDir } from '../helpers/tmpdir.js';
import { EventLog } from '../../src/kernel/events/event-log.js';
import { AgentStore } from '../../src/kernel/agents/store.js';
import { AgentSupervisor } from '../../src/kernel/agents/supervisor.js';
import { createAdapterRegistry } from '../../src/kernel/adapters/registry.js';
import { buildMcpConfig, MCP_SERVER_NAME } from '../../src/kernel/mcp/config.js';
import { TASK_DIR_ENTRIES } from '../../src/kernel/tasks/directory.js';
import { FakeVendorPoolGate } from '../helpers/quota-gate.js';

/**
 * 拉起 Worker 时到底注入了什么（SPEC §9.2 三层裁剪、§10 工具面）。
 *
 * 这条链上最容易出的错是**注入了但没生效**、以及**协议写了但没送到**：两者的症状
 * 都是"Worker 干完活却从不 submit_task"，而且不报任何错。所以这里直接读假 CLI
 * 记下来的调起现场，逐条核对送到它手里的提示词与 MCP 配置。
 */

const ROOT = path.resolve(fileURLToPath(import.meta.url), '../../..');
const FAKE_CLI = path.join(ROOT, 'test', 'helpers', 'fake-claude-cli.mjs');

let testDb: TestDb;
let workDir: string;
let scratchDir: string;
let recordFile: string;
let supervisor: AgentSupervisor;
let agentStore: AgentStore;

interface Invocation {
  argv: string[];
  cwd: string;
  appendSystemPrompt: string | null;
  mcpConfig: string | null;
}

function invocations(): Invocation[] {
  if (!fs.existsSync(recordFile)) return [];
  return fs
    .readFileSync(recordFile, 'utf8')
    .split(/\r?\n/)
    .filter((line) => line.trim() !== '')
    .map((line) => JSON.parse(line) as Invocation)
    // 版本探测不带提示词，会把断言搅浑
    .filter((entry) => !entry.argv.includes('--version'));
}

/**
 * 等假 CLI 把这一次调起记下来。
 *
 * spawn 返回时子进程只是「被创建了」，它写记录文件还要几毫秒——直接读会拿到空文件，
 * 表现为"注入的提示词是空的"，与真实缺陷长得一模一样。
 */
async function waitForInvocations(count: number, timeoutMs = 15_000): Promise<Invocation[]> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const entries = invocations();
    if (entries.length >= count) return entries;
    if (Date.now() >= deadline) {
      throw new Error(`等待 ${count} 次调起记录超时，实得 ${entries.length} 条`);
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

beforeEach(async () => {
  testDb = await createTestDb();
  workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent-proto-cwd-'));
  scratchDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent-proto-scratch-'));
  recordFile = path.join(scratchDir, 'invocations.jsonl');

  const eventLog = new EventLog(testDb.db);
  agentStore = new AgentStore(testDb.db);
  const registry = createAdapterRegistry({
    scratchDir,
    claudeCode: {
      command: process.execPath,
      commandArgs: [FAKE_CLI],
      env: { ...process.env, COAGENT_FAKE_BEHAVIOR: JSON.stringify({ recordFile }) },
    },
  });

  supervisor = new AgentSupervisor({
    pools: new FakeVendorPoolGate(),
    db: testDb.db,
    eventLog,
    registry,
    settings: { maxResumeRetries: 0, resumeBackoffMs: 1 },
    mcpConfigFor: async (agent) =>
      buildMcpConfig('http://127.0.0.1:7317', await agentStore.mcpTokenOf(agent.id)),
  });
});

afterEach(async () => {
  await supervisor?.stopAll();
  await testDb?.close();
  removeTempDir(workDir);
  removeTempDir(scratchDir);
});

describe('Worker 的三层提示词注入 (SPEC §9.2)', () => {
  it('平台协议层由内核无条件注入，含任务纪律、result.md 状态、工具边界', async () => {
    await supervisor.create({ name: 'w1', vendor: 'claude-code', cwd: workDir, role: 'worker' });
    const prompt = (await waitForInvocations(1))[0]!.appendSystemPrompt ?? '';

    assert.match(prompt, /CoAgenthub 平台协议（Worker）/);
    // 任务纪律：ack → plan → 干 → result.md → submit
    for (const keyword of [
      'ack_task',
      'get_task',
      'list_tasks',
      'read_thread',
      'send_message',
      'submit_task',
    ]) {
      assert.match(prompt, new RegExp(keyword), `协议层缺少工具 ${keyword} 的说明`);
    }
    // result.md 结构化状态全集
    for (const status of ['SUCCESS', 'SUCCESS_WITH_NOTES', 'REVISION_NEEDED', 'BLOCKED', 'INTERRUPTED']) {
      assert.match(prompt, new RegExp(status), `协议层缺少结果状态 ${status}`);
    }
    assert.match(prompt, /仅.*SUCCESS_WITH_NOTES.*算成功|只有前两个算成功/);
    // 工具边界：状态改不动
    assert.match(prompt, /只能经内核 MCP 工具迁移/);
    // 派单方职权不该出现在 Worker 的协议层里
    assert.ok(!/delegate_task/.test(prompt), 'Worker 的协议层不该教它派单');
  });

  it('任务目录所有权约定完整写进协议层（SPEC §8.2，观察者执法留给 09 号票）', async () => {
    await supervisor.create({ name: 'w1', vendor: 'claude-code', cwd: workDir, role: 'worker' });
    const prompt = (await waitForInvocations(1))[0]!.appendSystemPrompt ?? '';

    for (const entry of TASK_DIR_ENTRIES) {
      assert.match(prompt, new RegExp(entry.replace('.', '\\.')), `协议层没提到 ${entry}`);
    }
    assert.match(prompt, /spec\.md 与 input\/ 不要改/);
    assert.match(prompt, /plan\.md 与 progress\/ 是协议义务/);
    assert.match(prompt, /警告事件/, '要告诉 Worker 越权写会被观察到');
  });

  it('身份层追加在协议层之后，两层都在，谁也没被谁吃掉', async () => {
    await supervisor.create({
      name: 'w1',
      vendor: 'claude-code',
      cwd: workDir,
      role: 'worker',
      systemPrompt: '你是一名严谨的行业研究员，偏好一手资料。',
    });
    const prompt = (await waitForInvocations(1))[0]!.appendSystemPrompt ?? '';
    assert.match(prompt, /CoAgenthub 平台协议/);
    assert.match(prompt, /严谨的行业研究员/);
    assert.ok(
      prompt.indexOf('CoAgenthub 平台协议') < prompt.indexOf('严谨的行业研究员'),
      '协议层必须在前，身份层在后',
    );
  });
});

describe('Manager 的平台协议层 (SPEC §5、§9.2)', () => {
  it('按角色注入 Manager 那一份：人机频道纪律、派单、验收、不越级', async () => {
    await supervisor.create({ name: 'manager', vendor: 'claude-code', cwd: workDir, role: 'manager' });
    const prompt = (await waitForInvocations(1))[0]!.appendSystemPrompt ?? '';

    assert.match(prompt, /CoAgenthub 平台协议（Manager）/);
    // 本票最核心的行为约定必须写进提示词，否则模型不会知道
    assert.match(prompt, /聊天不自动生成任务|随便聊两句不等于要开工/);
    for (const keyword of ['delegate_task', 'accept_result', 'request_revision', 'send_message']) {
      assert.match(prompt, new RegExp(keyword), `Manager 协议层缺少工具 ${keyword} 的说明`);
    }
    // 不越级（SPEC §5）：本票还没有 Leader，但规矩现在就得写进去，06 号票才有得依
    assert.match(prompt, /不越级/);
    assert.match(prompt, /不要绕过 Leader 直接指挥团队内的 Worker/);
    assert.match(prompt, /团队没有可用 Leader[\s\S]*先[\s\S]*(?:恢复|实例化|创建|指定)[\s\S]*Leader/);
    assert.match(prompt, /只有[\s\S]*没有团队归属[\s\S]*独立 Worker[\s\S]*直接派/);
    assert.doesNotMatch(prompt, /没有 Leader 的团队[\s\S]*由你直接派/);
    // 新建团队/模板要先问人（SPEC §5）
    assert.match(prompt, /新建团队、新建模板必须先问人/);
    // 验收纪律：非成功结果不能放行
    assert.match(prompt, /REVISION_NEEDED/);
    assert.match(prompt, /内核不允许你 accept/);
    // Worker 的执行纪律不该出现在 Manager 这一份里
    assert.ok(!/调 `?ack_task`? 认领/.test(prompt), 'Manager 的协议层不该教它接单');
  });

  it('Worker 与 Manager 拿到的是两份不同的协议层，没有串味', async () => {
    await supervisor.create({ name: 'w1', vendor: 'claude-code', cwd: workDir, role: 'worker' });
    await supervisor.create({ name: 'manager', vendor: 'claude-code', cwd: workDir, role: 'manager' });
    const prompts = (await waitForInvocations(2)).map((i) => i.appendSystemPrompt ?? '');

    const worker = prompts.find((p) => /协议（Worker）/.test(p));
    const manager = prompts.find((p) => /协议（Manager）/.test(p));
    assert.ok(worker && manager, `两份协议层都该被注入，实得 ${prompts.length} 份`);
    assert.ok(!/delegate_task/.test(worker!), 'Worker 的协议层不该教它派单');
    assert.ok(/delegate_task/.test(manager!));
  });
});

describe('Leader 的平台协议层 (SPEC §5、§8.5、§9.2；06 号票)', () => {
  it('按角色注入 Leader 那一份：双重身份、plan.md 所有权、不越级、交付回上一层', async () => {
    await supervisor.create({ name: 'lead', vendor: 'claude-code', cwd: workDir, role: 'leader' });
    const prompt = (await waitForInvocations(1))[0]!.appendSystemPrompt ?? '';

    assert.match(prompt, /CoAgenthub 平台协议（Team Leader）/);

    // 1. 双重身份：对上承接方、对下派单方。这是 Leader 与另外两个角色的根本差别，
    //    没说透的话最可能的形态是"团队干完了却不知道还要交上去"。
    assert.match(prompt, /承接方/);
    assert.match(prompt, /派单方/);
    for (const tool of [
      'ack_task',
      'submit_task',
      'delegate_task',
      'accept_result',
      'request_revision',
    ]) {
      assert.match(prompt, new RegExp(tool), `Leader 协议层缺少工具 ${tool} 的说明`);
    }

    // 2. plan.md 所有权（SPEC §8.5）：归 Leader、可整体重写、派单工具不查它
    assert.match(prompt, /plan\.md 归你全权所有/);
    assert.match(prompt, /整体重写/);
    assert.match(prompt, /派单工具不查/);
    // 最小可解析语法要教，否则 09 号票的观察者一个节点都解析不出来
    assert.match(prompt, /depends_on/);
    assert.match(prompt, /assigned_to/);
    assert.match(prompt, /\[~\]/);

    // 3. 不越级（SPEC §5）：往上经 Manager，且 escalate 要发在正确的线程上
    assert.match(prompt, /不越级/);
    assert.match(prompt, /request_human/);
    assert.match(prompt, /发在你派出去的子任务上没有用/);

    // 4. 验收纪律与 Manager 那份同源：非成功结果不许放行
    assert.match(prompt, /REVISION_NEEDED/);
    assert.match(prompt, /内核不允许你 accept/);

    // 5. 刻意没有的能力必须被明说成"没有"，否则模型会去模拟它
    assert.match(prompt, /spawn_worker/);
  });

  it('三份协议层互不串味：Leader 不谈人机频道，Manager 不谈接单', async () => {
    await supervisor.create({ name: 'w1', vendor: 'claude-code', cwd: workDir, role: 'worker' });
    await supervisor.create({ name: 'lead', vendor: 'claude-code', cwd: workDir, role: 'leader' });
    await supervisor.create({
      name: 'manager',
      vendor: 'claude-code',
      cwd: workDir,
      role: 'manager',
    });
    const prompts = (await waitForInvocations(3)).map((i) => i.appendSystemPrompt ?? '');

    const worker = prompts.find((p) => /协议（Worker）/.test(p));
    const leader = prompts.find((p) => /协议（Team Leader）/.test(p));
    const manager = prompts.find((p) => /协议（Manager）/.test(p));
    assert.ok(worker && leader && manager, `三份协议层都该被注入，实得 ${prompts.length} 份`);

    // Worker 那份不该长出派单能力
    assert.ok(!/delegate_task/.test(worker!), 'Worker 的协议层不该教它派单');
    // Manager 那份不该教它接单：它头顶只有人，人机频道走的是会话不是任务
    assert.ok(!/ack_task/.test(manager!), 'Manager 的协议层不该教它接单');
    // Leader 那份不该教它怎么跟人聊天——人机频道那一整节是 Manager 专有的。
    // Leader 提到 conversationId 只有一处，而且是"不要传下去"，不是"回话用它"。
    assert.ok(
      !/随便聊两句不等于要开工/.test(leader!),
      'Leader 不该拿到 Manager 的人机频道纪律',
    );
    assert.match(leader!, /人机频道是 Manager 与人的/);
    assert.ok(
      !/回话就用 `?send_message`? 并带上这个 conversationId/.test(leader!),
      'Leader 没有人机频道那条会话，不该被教怎么往里回话',
    );
    // 但 Leader 那份必须同时有两侧的动作
    assert.ok(/ack_task/.test(leader!) && /delegate_task/.test(leader!));
  });

  it('Manager 那份写清了"团队有 Leader 时派 Leader、验团队总产出"', async () => {
    await supervisor.create({
      name: 'manager',
      vendor: 'claude-code',
      cwd: workDir,
      role: 'manager',
    });
    const prompt = (await waitForInvocations(1))[0]!.appendSystemPrompt ?? '';
    assert.match(prompt, /人 → Manager → Team Leader → Worker/);
    assert.match(prompt, /不要替它拆子任务/);
    assert.match(prompt, /验团队总产出/);
  });
});

describe('内核工具面的注入 (SPEC §10)', () => {
  it('每个 Agent 拿到指向自己那条 URL 的 MCP 配置，并附 --strict-mcp-config', async () => {
    const agent = await supervisor.create({
      name: 'w1',
      vendor: 'claude-code',
      cwd: workDir,
      role: 'worker',
    });
    const invocation = (await waitForInvocations(1))[0]!;

    assert.ok(invocation.argv.includes('--mcp-config'), '没给 CLI 传 --mcp-config');
    // 只用我们注入的这一份：用户机器上的 .mcp.json 不该悄悄进 Worker 的工具面
    assert.ok(invocation.argv.includes('--strict-mcp-config'));

    const config = JSON.parse(invocation.mcpConfig ?? '{}');
    const server = config.mcpServers?.[MCP_SERVER_NAME];
    assert.ok(server, `MCP 配置里没有 ${MCP_SERVER_NAME}：${invocation.mcpConfig}`);
    assert.equal(server.type, 'http');

    const token = await agentStore.mcpTokenOf(agent.id);
    assert.ok(String(server.url).endsWith(`/mcp/${token}`), `实得 ${server.url}`);
  });

  it('两个 Agent 拿到的凭据不同——工具面靠它区分调用方', async () => {
    const a = await supervisor.create({ name: 'w1', vendor: 'claude-code', cwd: workDir });
    const b = await supervisor.create({ name: 'w2', vendor: 'claude-code', cwd: workDir });
    const [tokenA, tokenB] = await Promise.all([
      agentStore.mcpTokenOf(a.id),
      agentStore.mcpTokenOf(b.id),
    ]);
    assert.notEqual(tokenA, tokenB);
    assert.ok(tokenA.length >= 24, '凭据长度不该短到可枚举');
  });

  it('凭据不出现在 Agent 的 REST 表示里——它不该跟着 `agent list --json` 到处跑', async () => {
    const agent = await supervisor.create({ name: 'w1', vendor: 'claude-code', cwd: workDir });
    const token = await agentStore.mcpTokenOf(agent.id);
    assert.ok(!JSON.stringify(agent).includes(token));
    assert.ok(!JSON.stringify(await supervisor.list()).includes(token));
  });
});
