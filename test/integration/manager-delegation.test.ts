import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { createTaskTestEnv, type TaskTestEnv } from '../helpers/task-env.js';
import { createApiServer, type ApiServer } from '../../src/kernel/api/server.js';
import { taskDirLayout } from '../../src/kernel/tasks/directory.js';
import {
  ASSIGNEE_MCP_TOOLS,
  DELEGATOR_MCP_TOOLS,
  LEADER_MCP_TOOLS,
  MANAGER_ROLE_TOOLS,
  SPACE_MCP_TOOLS,
  WORKER_MCP_TOOLS,
  toolsForRole,
  MANAGER_MCP_TOOLS,
} from '../../src/kernel/mcp/tools.js';
import {
  CONVERSATION_EVENT_TYPES,
  NOTIFICATION_TASK_EVENT_TYPES,
  TASK_EVENT_TYPES,
} from '../../src/kernel/tasks/events.js';
import type { TaskRecord } from '../../src/kernel/tasks/types.js';
import { TEST_AUTH, authFetch } from '../helpers/api-auth.js';
import { CoagentError } from '../../src/shared/errors.js';

/**
 * 派单方工具面与验收链（SPEC §5、§10）。
 *
 * 与 03 号票的 mcp-tools.test.ts 同款做法：用**官方 MCP 客户端**打真的 HTTP 端点，
 * 真 DB、真文件、真状态机。被替换的只有"把消息投给 Agent"那一步（假投递），
 * 好断言"验收请求到底投出去没有"。
 *
 * **这里没有真实模型**：本机 claude 未登录，Manager 的语义判断（需求清不清楚、
 * 产出达不达标）无法验证。被验证的是平台侧：工具面分权、领域服务复用、
 * 状态机执法、验收链的投递与两段式关单。
 */

let env: TaskTestEnv;
let api: ApiServer;
let baseUrl: string;
let manager: { id: string; name: string; token: string };
let worker: { id: string; name: string; token: string };
let clients: Client[] = [];
const turnCorrelations = new Map<
  string,
  { messageSeq: number; taskId: string | null; conversationId: string | null }
>();

beforeEach(async () => {
  turnCorrelations.clear();
  env = await createTaskTestEnv();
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
    turnCorrelationFor: (agentId) => turnCorrelations.get(agentId) ?? null,
  });
  const address = await api.listen({ host: '127.0.0.1', port: 0 });
  baseUrl = `http://127.0.0.1:${address.port}`;
  manager = await env.createAgent({ name: 'manager', role: 'manager' });
  worker = await env.createAgent({ name: 'w1', role: 'worker' });
});

afterEach(async () => {
  for (const client of clients) await client.close().catch(() => undefined);
  clients = [];
  await api?.close();
  await env?.close();
});

async function connect(token: string): Promise<Client> {
  const client = new Client({ name: 'test-client', version: '0.0.0' });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp/${token}`)));
  clients.push(client);
  return client;
}

function textOf(result: unknown): string {
  const blocks = ((result as { content?: unknown }).content ?? []) as Array<{
    type: string;
    text?: string;
  }>;
  return blocks
    .filter((b) => b.type === 'text')
    .map((b) => b.text ?? '')
    .join('\n');
}

/** Manager 派一个单，返回它建出来的任务。 */
async function delegateViaTool(
  client: Client,
  overrides: Record<string, unknown> = {},
): Promise<TaskRecord> {
  const result = await client.callTool({
    name: 'delegate_task',
    arguments: {
      title: '写一份 X 调研报告',
      spec: '调研 X，给出 3 条结论。验收标准：结论满 3 条。',
      assignee: 'w1',
      ...overrides,
    },
  });
  assert.equal(result.isError, undefined, textOf(result));
  const taskId = /(tsk_[A-Za-z0-9]+)/.exec(textOf(result))?.[1];
  assert.ok(taskId, `派单结果里没有任务 id：${textOf(result)}`);
  return env.taskService.get(taskId);
}

/** Worker 走完一轮：ack → 写 result.md → submit。 */
async function workerCompletes(task: TaskRecord, status = 'SUCCESS'): Promise<void> {
  await env.taskService.ack({
    taskId: task.id,
    agentId: worker.id,
    actor: `agent:${worker.id}`,
  });
  fs.writeFileSync(
    taskDirLayout(task.dir).result,
    `状态：${status}\n\n## 摘要\n\n三条结论已写进 deliverables/report.md。\n`,
    'utf8',
  );
  await env.taskService.submit({
    taskId: task.id,
    agentId: worker.id,
    actor: `agent:${worker.id}`,
  });
}

describe('MCP 工具面的三层分权 (SPEC §10)', () => {
  it('Manager 看到的是派单方那一组 + Manager 专属组，Worker 的执行工具一个都没有', async () => {
    const client = await connect(manager.token);
    const { tools } = await client.listTools();
    const names = tools.map((t) => t.name).sort();
    // 10 号票起 Manager 在派单方之上多一层专属组（§10 的表就是这么分的）
    // 24 号票起派单方那一层还叠了协作空间的编排组（Agent 的编排入口）
    assert.deepEqual(
      names,
      [...DELEGATOR_MCP_TOOLS, ...SPACE_MCP_TOOLS, ...MANAGER_MCP_TOOLS].sort() as string[],
    );

    // **Manager** 不执行任务：给了 ack/submit 就等于允许它自己接自己派的单。
    // 注意这条只对 Manager 成立，对 Leader 不成立——Leader 对上是承接方
    // （Manager 派给它的那个任务要由它交上去），见下面的三层判决表。
    for (const forbidden of ASSIGNEE_MCP_TOOLS) {
      assert.ok(!names.includes(forbidden), `Manager 不该看到 ${forbidden}`);
    }
    // 规格点名的派单方工具一个都不能少
    for (const required of ['delegate_task', 'accept_result', 'request_revision', 'cancel_task', 'list_tasks', 'read_thread']) {
      assert.ok(names.includes(required), `派单方工具面缺 ${required}`);
    }
  });

  it('delegate_task 的公开说明与三层派单判据一致', async () => {
    const client = await connect(manager.token);
    const delegate = (await client.listTools()).tools.find((tool) => tool.name === 'delegate_task');
    assert.ok(delegate, '工具面应公开 delegate_task');

    assert.match(delegate.description ?? '', /Manager.*Team Leader/);
    assert.match(delegate.description ?? '', /Leader.*本团队 Worker/);

    const properties = (delegate.inputSchema as {
      properties?: Record<string, { description?: string }>;
    }).properties;
    assert.match(properties?.assignee?.description ?? '', /Manager.*Team Leader.*独立 Worker/);
    assert.match(properties?.assignee?.description ?? '', /Leader.*本团队 Worker/);
    assert.match(properties?.note?.description ?? '', /执行者/);
    assert.match(
      properties?.teamId?.description ?? '',
      /Conversation.*团队约束.*执行者自己的团队/,
    );
  });

  it('Worker 那一侧不受影响：仍然只有执行工具，没有任何派单方工具', async () => {
    const client = await connect(worker.token);
    const names = (await client.listTools()).tools.map((t) => t.name).sort();
    assert.deepEqual(names, [...WORKER_MCP_TOOLS].sort() as string[]);
    for (const forbidden of DELEGATOR_MCP_TOOLS.filter(
      (t) => !(WORKER_MCP_TOOLS as readonly string[]).includes(t),
    )) {
      assert.ok(!names.includes(forbidden), `Worker 不该看到 ${forbidden}`);
    }
  });

  it('角色 → 工具集是一张明表；认不出的角色按最小权限当 Worker', () => {
    assert.deepEqual(toolsForRole('manager'), MANAGER_ROLE_TOOLS);
    assert.deepEqual(toolsForRole('leader'), LEADER_MCP_TOOLS);
    assert.deepEqual(toolsForRole('worker'), WORKER_MCP_TOOLS);
    assert.deepEqual(toolsForRole('未来某个新角色'), WORKER_MCP_TOOLS);
  });

  /**
   * 三层**全量判决表**（06 号票）：每个角色 × 全部工具的笛卡尔积逐格断言，
   * 不抽查。锁的是不变量而不是样本——今后任何票给任一层加工具时，
   * 渗透到别层会在这里当场红，而不是等运行时发现 Worker 多了个 delegate_task。
   *
   * 三层是**三种形状，不是一条包含链**：Manager ⊅ Leader（Leader 有 ack/submit），
   * Leader ⊅ Worker（Worker 有 get_task / send_message 的 Worker 版）。
   */
  it('三层判决表：每个角色 × 每个工具逐格断言（不是抽查）', () => {
    const expected: Record<string, readonly string[]> = {
      manager: MANAGER_ROLE_TOOLS,
      leader: LEADER_MCP_TOOLS,
      worker: WORKER_MCP_TOOLS,
      // 未知角色落最小权限那一档，与 worker 同表
      未来某个新角色: WORKER_MCP_TOOLS,
    };
    const universe = [
      ...new Set([
        ...DELEGATOR_MCP_TOOLS,
        ...SPACE_MCP_TOOLS,
        ...MANAGER_MCP_TOOLS,
        ...ASSIGNEE_MCP_TOOLS,
        ...WORKER_MCP_TOOLS,
      ]),
    ].sort();

    // 全集本身要有意义：少于这个规模说明某一组被整个漏掉了
    assert.ok(universe.length >= 18, `工具全集只有 ${universe.length} 个，像是漏了一整组`);

    for (const [role, allowed] of Object.entries(expected)) {
      const granted = new Set(toolsForRole(role));
      // 声明的清单里不许有重复项（拼装顺序出错时最容易冒出来的形态）
      assert.equal(granted.size, toolsForRole(role).length, `${role} 的工具清单里有重复项`);
      for (const tool of universe) {
        assert.equal(
          granted.has(tool),
          allowed.includes(tool),
          `判决表不符：角色 ${role} ${allowed.includes(tool) ? '应当' : '不应当'}拥有 ${tool}`,
        );
      }
    }

    // 三种形状的关键差异各钉一格，读者不必自己比对三张表
    assert.ok(!toolsForRole('manager').includes('ack_task'), 'Manager 不接单');
    assert.ok(toolsForRole('leader').includes('ack_task'), 'Leader 对上是承接方，要接单');
    assert.ok(toolsForRole('leader').includes('submit_task'), 'Leader 要把团队总产出交上去');
    assert.ok(!toolsForRole('leader').includes('spawn_worker'), 'Leader 不能自己起进程');
    assert.ok(!toolsForRole('worker').includes('delegate_task'), 'Worker 不派单');
    assert.ok(!toolsForRole('worker').includes('create_space'), 'Worker 不编排空间');
  });

  it('声明的清单与真的注册上去的工具，三层逐层对得上', async () => {
    // 清单与注册分叉的症状只在运行时出现（"列表里说有、实际没注册"），
    // 所以这一条必须打真的 MCP 端点问它 listTools，而不是再读一遍常量。
    const leader = await env.createAgent({ name: 'lead-1', role: 'leader' });
    const cases: Array<[string, string]> = [
      [manager.token, 'manager'],
      [leader.token, 'leader'],
      [worker.token, 'worker'],
    ];
    for (const [token, role] of cases) {
      const live = (await (await connect(token)).listTools()).tools.map((t) => t.name).sort();
      assert.deepEqual(live, [...toolsForRole(role)].sort(), `${role} 的注册与清单对不上`);
    }
  });

  it('Manager 专属组只给 Manager，Leader 一个都看不到（SPEC §10 的表）', async () => {
    // 能起进程 = 能花钱（SPEC §2 约束 2：额度按账号共享）。让每个 Leader 都能
    // spawn_worker 的话，"当前有几个进程在烧额度"就不再有单一负责人。
    const leader = await env.createAgent({ name: 'lead-1', role: 'leader' });
    const leaderTools = (await (await connect(leader.token)).listTools()).tools.map((t) => t.name);
    for (const exclusive of MANAGER_MCP_TOOLS) {
      assert.ok(!leaderTools.includes(exclusive), `Leader 不该看到 Manager 专属工具 ${exclusive}`);
    }
    const managerTools = (await (await connect(manager.token)).listTools()).tools.map((t) => t.name);
    for (const exclusive of MANAGER_MCP_TOOLS) {
      assert.ok(managerTools.includes(exclusive), `Manager 工具面缺 ${exclusive}`);
    }
  });
});

describe('delegate_task：复用 03 的原子化领域服务 (SPEC §10)', () => {
  it('repos 条目带未知键（把 base 写成 branch）→ 参数校验报错，不静默剥离', async () => {
    const client = await connect(manager.token);

    const result = await client.callTool({
      name: 'delegate_task',
      arguments: {
        title: '写错了键名的编码任务',
        spec: 'Manager 想把分支起点写成 branch，但该键不存在。',
        assignee: 'w1',
        repos: [{ name: 'core', branch: 'main' }],
      },
    });

    assert.equal(result.isError, true, textOf(result));
    assert.match(textOf(result), /branch/);
    assert.equal((await env.taskService.list()).length, 0, '参数非法不得物化任务记录');
    assert.deepEqual(fs.readdirSync(env.tasksRoot), [], '参数非法不得留下任务目录');
  });

  it('Manager MCP 省略 teamId 时先继承 Conversation 硬约束，再做层级校验并按该团队物化', async () => {
    env.writeTeam('backend', {
      'team.yaml': ['members:', '  - name: lead', '    role: leader', '    vendor: claude-code'].join('\n'),
      'prompts/lead.md': '# lead\n',
    });
    const leader = await env.agentStore.create({
      name: 'backend-lead',
      vendor: 'claude-code',
      role: 'leader',
      cwd: env.tasksRoot,
      teamId: 'backend',
      sessionId: 'session-backend-lead',
    });
    const started = await env.taskService.startWork({
      request: '整治后端订单服务',
      teamId: 'backend',
    });
    turnCorrelations.set(manager.id, {
      messageSeq: 30,
      taskId: null,
      conversationId: started.conversation.id,
    });
    const client = await connect(manager.token);

    const bypass = await client.callTool({
      name: 'delegate_task',
      arguments: {
        title: '不能绕过团队 Leader',
        spec: '这项工作已被人锁定给 backend 团队。',
        assignee: worker.name,
        conversationId: started.conversation.id,
      },
    });
    assert.equal(bypass.isError, true, textOf(bypass));
    assert.match(textOf(bypass), /conflict/);
    assert.match(textOf(bypass), /backend/);
    assert.equal((await env.taskService.list()).length, 0, '层级冲突不得物化任务记录');
    assert.deepEqual(fs.readdirSync(env.tasksRoot), [], '层级冲突不得留下任务目录');

    const task = await delegateViaTool(client, {
      title: '交给 backend Leader',
      assignee: leader.name,
      conversationId: started.conversation.id,
    });
    assert.equal(task.assigneeAgentId, leader.id);
    assert.equal(task.teamId, 'backend', '最终任务必须继承 Conversation 的团队硬约束');
  });

  it('Manager MCP 不能用显式 teamId 覆盖 Conversation 团队约束，冲突时零物化', async () => {
    for (const team of ['backend', 'frontend']) {
      env.writeTeam(team, {
        'team.yaml': ['members:', '  - name: lead', '    role: leader', '    vendor: claude-code'].join('\n'),
        'prompts/lead.md': '# lead\n',
      });
    }
    const frontendLeader = await env.agentStore.create({
      name: 'frontend-lead',
      vendor: 'claude-code',
      role: 'leader',
      cwd: env.tasksRoot,
      teamId: 'frontend',
      sessionId: 'session-frontend-lead',
    });
    const started = await env.taskService.startWork({
      request: '这件事只能交给 backend',
      teamId: 'backend',
    });
    const client = await connect(manager.token);

    const result = await client.callTool({
      name: 'delegate_task',
      arguments: {
        title: '试图改投 frontend',
        spec: '不得覆盖人已经绑定的团队。',
        assignee: frontendLeader.name,
        conversationId: started.conversation.id,
        teamId: 'frontend',
      },
    });

    assert.equal(result.isError, true, textOf(result));
    assert.match(textOf(result), /conflict/);
    assert.match(textOf(result), /backend/);
    assert.match(textOf(result), /frontend/);
    assert.equal((await env.taskService.list()).length, 0);
    assert.deepEqual(fs.readdirSync(env.tasksRoot), []);
    assert.deepEqual(
      (await env.taskService.listConversationLinks(started.conversation.id)).filter(
        (link) => link.targetType === 'task',
      ),
      [],
    );
    assert.equal(
      (
        await env.eventLog.query({
          conversationId: started.conversation.id,
          types: [CONVERSATION_EVENT_TYPES.taskMaterialized],
        })
      ).length,
      0,
    );
    assert.equal(
      env.delivered.filter((delivery) => delivery.agentId === frontendLeader.id).length,
      0,
    );
  });

  it('Conversation 团队约束优先于覆盖值存在性：任何不同 teamId 都明确报 conflict', async () => {
    env.writeTeam('backend', {
      'team.yaml': ['members:', '  - name: lead', '    role: leader', '    vendor: claude-code'].join('\n'),
      'prompts/lead.md': '# lead\n',
    });
    const started = await env.taskService.startWork({
      request: '这件事只能交给 backend',
      teamId: 'backend',
    });
    const client = await connect(manager.token);

    const result = await client.callTool({
      name: 'delegate_task',
      arguments: {
        title: '试图改成不存在的团队',
        spec: '不同团队值必须明确违反会话约束。',
        assignee: worker.name,
        conversationId: started.conversation.id,
        teamId: 'ghost-team',
      },
    });

    assert.equal(result.isError, true, textOf(result));
    assert.match(textOf(result), /conflict/);
    assert.match(textOf(result), /backend/);
    assert.match(textOf(result), /ghost-team/);
    assert.equal((await env.taskService.list()).length, 0);
    assert.deepEqual(fs.readdirSync(env.tasksRoot), []);
  });

  it('当前受限回合不能用显式无约束 Conversation 换线后直派独立 Worker', async () => {
    env.writeTeam('backend', {
      'team.yaml': ['members:', '  - name: lead', '    role: leader', '    vendor: claude-code'].join('\n'),
      'prompts/lead.md': '# lead\n',
    });
    const constrained = await env.taskService.startWork({
      request: '这件事只能交给 backend',
      teamId: 'backend',
    });
    const unrelated = await env.taskService.createConversation({
      title: '升级前留下的无约束会话',
      createdBy: 'human',
      participants: ['human', `agent:${manager.id}`],
    });
    turnCorrelations.set(manager.id, {
      messageSeq: 31,
      taskId: null,
      conversationId: constrained.conversation.id,
    });
    const client = await connect(manager.token);

    const result = await client.callTool({
      name: 'delegate_task',
      arguments: {
        title: '试图换线直派',
        spec: '显式 conversationId 不得覆盖当前回合的根关联。',
        assignee: worker.name,
        conversationId: unrelated.id,
      },
    });

    assert.equal(result.isError, true, textOf(result));
    assert.match(textOf(result), /conflict/);
    assert.match(textOf(result), new RegExp(constrained.conversation.id));
    assert.match(textOf(result), new RegExp(unrelated.id));
    assert.equal((await env.taskService.list()).length, 0);
    assert.deepEqual(fs.readdirSync(env.tasksRoot), []);
    assert.equal(env.delivered.filter((delivery) => delivery.agentId === worker.id).length, 0);
  });

  it('当前受限回合不能显式切到另一条受限 Conversation 改投别的团队', async () => {
    for (const team of ['backend', 'frontend']) {
      env.writeTeam(team, {
        'team.yaml': ['members:', '  - name: lead', '    role: leader', '    vendor: claude-code'].join('\n'),
        'prompts/lead.md': '# lead\n',
      });
    }
    const frontendLeader = await env.agentStore.create({
      name: 'frontend-lead-for-lineage',
      vendor: 'claude-code',
      role: 'leader',
      cwd: env.tasksRoot,
      teamId: 'frontend',
      sessionId: 'session-frontend-lead-for-lineage',
    });
    const unrelated = await env.taskService.startWork({
      request: '另一条 frontend 工作',
      teamId: 'frontend',
    });
    const constrained = await env.taskService.startWork({
      request: '当前 backend 工作',
      teamId: 'backend',
    });
    turnCorrelations.set(manager.id, {
      messageSeq: 32,
      taskId: null,
      conversationId: constrained.conversation.id,
    });
    const client = await connect(manager.token);

    const result = await client.callTool({
      name: 'delegate_task',
      arguments: {
        title: '试图切去 frontend 会话',
        spec: '当前回合的 backend 根关联不可改写。',
        assignee: frontendLeader.name,
        conversationId: unrelated.conversation.id,
      },
    });

    assert.equal(result.isError, true, textOf(result));
    assert.match(textOf(result), /conflict/);
    assert.match(textOf(result), new RegExp(constrained.conversation.id));
    assert.match(textOf(result), new RegExp(unrelated.conversation.id));
    assert.equal((await env.taskService.list()).length, 0);
    assert.deepEqual(fs.readdirSync(env.tasksRoot), []);
    assert.equal(
      env.delivered.filter((delivery) => delivery.agentId === frontendLeader.id).length,
      0,
    );
  });

  it('旧的无团队约束 Conversation 仍兼容：Manager 可直派独立 Worker', async () => {
    const conversation = await env.taskService.createConversation({
      title: '升级前留下的普通会话',
      createdBy: 'human',
      participants: ['human', `agent:${manager.id}`],
    });
    const client = await connect(manager.token);

    const task = await delegateViaTool(client, {
      title: '旧会话里的独立工作',
      conversationId: conversation.id,
      assignee: worker.name,
    });

    assert.equal(task.assigneeAgentId, worker.id);
    assert.equal(task.teamId, null);
    assert.equal(
      (
        await env.eventLog.query({
          conversationId: conversation.id,
          types: [CONVERSATION_EVENT_TYPES.teamConstrained],
        })
      ).length,
      0,
    );
  });

  it('省略 conversationId 时继承当前回合，Manager→Leader→Worker 全链仍归到根会话', async () => {
    const leader = await env.createAgent({ name: 'lead-1', role: 'leader' });
    const started = await env.taskService.startWork({ request: '完成一项三层任务' });

    turnCorrelations.set(manager.id, {
      messageSeq: 11,
      taskId: null,
      conversationId: started.conversation.id,
    });
    const managerClient = await connect(manager.token);
    const parent = await delegateViaTool(managerClient, {
      title: '父任务',
      assignee: leader.name,
    });

    turnCorrelations.set(leader.id, {
      messageSeq: 22,
      taskId: parent.id,
      conversationId: started.conversation.id,
    });
    const leaderClient = await connect(leader.token);
    const child = await delegateViaTool(leaderClient, {
      title: '子任务',
      assignee: worker.name,
    });

    const linkedTaskIds = (await env.taskService.listConversationLinks(started.conversation.id))
      .filter((link) => link.targetType === 'task')
      .map((link) => link.targetId);
    assert.deepEqual(
      new Set(linkedTaskIds),
      new Set([parent.id, child.id]),
      '每一层派单都必须继承根会话，深层审批才能被根 do --wait 看见',
    );
  });

  it('一次调用同时落地：DB 记录、目录骨架、任务线程、投递给 Worker', async () => {
    const client = await connect(manager.token);
    const task = await delegateViaTool(client);

    assert.equal(task.status, 'assigned');
    assert.equal(task.assigneeAgentId, worker.id);
    assert.equal(task.delegatedBy, `agent:${manager.id}`);

    const layout = taskDirLayout(task.dir);
    assert.ok(fs.existsSync(layout.spec));
    assert.match(fs.readFileSync(layout.spec, 'utf8'), /结论满 3 条/);

    const types = (await env.eventLog.query({ taskId: task.id })).map((e) => e.type);
    assert.ok(types.includes(TASK_EVENT_TYPES.created));
    assert.ok(types.includes(TASK_EVENT_TYPES.delegated));

    assert.equal(env.delivered.length, 1);
    assert.equal(env.delivered[0]!.agentId, worker.id);
    assert.match(env.delivered[0]!.message.text, /【派单】/);
  });

  it('Manager 派的单默认自动验收；显式标了才需人工验收（SPEC §5）', async () => {
    const client = await connect(manager.token);
    const auto = await delegateViaTool(client);
    assert.equal(auto.requiresHumanAcceptance, false, 'Agent 派单默认应是自动验收');

    const manual = await delegateViaTool(client, { requiresHumanAcceptance: true });
    assert.equal(manual.requiresHumanAcceptance, true);
  });

  it('同一个幂等键重复派单只建一个任务（否则 Manager 重试一次就多一份活）', async () => {
    const client = await connect(manager.token);
    const conversation = await env.taskService.createConversation({ title: '聊聊 X' });
    const first = await delegateViaTool(client, {
      conversationId: conversation.id,
      idempotencyKey: 'go',
    });
    const second = await delegateViaTool(client, {
      conversationId: conversation.id,
      idempotencyKey: 'go',
    });
    assert.equal(first.id, second.id);
    assert.equal((await env.taskService.list()).length, 1);
  });

  /**
   * 并发同键必须只落地一次。
   *
   * 刻意打在领域服务上而不是 MCP 客户端上：官方 MCP 客户端在同一条 transport 上
   * 会把请求排队，用它根本制造不出这个竞态——而真正会并发撞进来的是
   * "同一个 Manager 的两条 HTTP 请求"与将来 GUI/CLI 的并发调用。
   */
  it('并发的同键派单也只建一个任务，不会各建一个再回放其中之一', async () => {
    const conversation = await env.taskService.createConversation({ title: '聊聊 X' });
    const input = {
      title: '写一份 X 调研报告',
      spec: '调研 X，给出 3 条结论。',
      assignee: worker.id,
      delegatedBy: `agent:${manager.id}`,
      conversationId: conversation.id,
      idempotencyKey: 'race',
    };
    const [a, b] = await Promise.all([
      env.taskService.delegate(input),
      env.taskService.delegate(input),
    ]);
    assert.equal(a.id, b.id, '两次调用应当拿到同一个任务');

    // 多建出来的那个任务连派单方都不知道它存在，Worker 却已经被通知干活了
    const tasks = await env.taskService.list();
    assert.equal(tasks.length, 1, `并发同键只该有一个任务，实得 ${tasks.length}`);
    assert.equal(env.delivered.length, 1, '派单消息也只该投一次');
    assert.deepEqual(fs.readdirSync(env.tasksRoot), [a.id], '不该留下孤儿任务目录');
  });

  it('换了活却复用同一个键不会被静默回放——那会让第二个 Worker 永远没活干', async () => {
    const client = await connect(manager.token);
    const conversation = await env.taskService.createConversation({ title: '聊聊 X' });
    const first = await delegateViaTool(client, {
      conversationId: conversation.id,
      idempotencyKey: '1',
    });
    const second = await delegateViaTool(client, {
      conversationId: conversation.id,
      idempotencyKey: '1',
      title: '另一件完全不同的活',
      spec: '这件事和上一件毫无关系。',
    });
    assert.notEqual(first.id, second.id);
    assert.equal(second.title, '另一件完全不同的活');
  });

  it('派不出去时什么都不建，并把错误原样回给模型', async () => {
    const client = await connect(manager.token);
    const result = await client.callTool({
      name: 'delegate_task',
      arguments: { title: 't', spec: 's', assignee: '并不存在的人' },
    });
    assert.equal(result.isError, true);
    assert.match(textOf(result), /agent_not_found/);
    assert.equal((await env.taskService.list()).length, 0);
  });
});

describe('验收链：submit → Manager 验收 → completed (SPEC §5、§14)', () => {
  it('Worker 提交后内核主动把验收请求投给派单方，不必它自己轮询', async () => {
    const client = await connect(manager.token);
    const task = await delegateViaTool(client);
    env.delivered.length = 0;

    await workerCompletes(task);

    const toManager = env.delivered.filter((d) => d.agentId === manager.id);
    assert.equal(toManager.length, 1, `验收请求应当投给 Manager，实得 ${JSON.stringify(env.delivered)}`);
    assert.match(toManager[0]!.message.text, /【待你验收】/);
    assert.match(toManager[0]!.message.text, new RegExp(task.id));
    // 任务线程上要留痕：验收卡住时第一个问题就是"请求发出去没有"
    const requested = await env.eventLog.query({
      taskId: task.id,
      types: [TASK_EVENT_TYPES.reviewRequested],
    });
    assert.equal(requested.length, 1);
    assert.equal(requested[0]!.payload.reviewerAgentId, manager.id);
  });

  it('accept_result 关单，且不需要人插手（自动验收的任务）', async () => {
    const client = await connect(manager.token);
    const task = await delegateViaTool(client);
    await workerCompletes(task);

    const result = await client.callTool({
      name: 'accept_result',
      arguments: { taskId: task.id, note: '对照 spec 核对无误' },
    });
    assert.equal(result.isError, undefined, textOf(result));
    assert.equal((await env.taskService.get(task.id)).status, 'completed');
    // 自动验收的任务不该在收件箱里留下待办
    assert.equal((await env.taskService.inboxProjection().list()).length, 0);
  });

  it('标了「需人工验收」时 Manager 通过也不关单，仍要人放行（SPEC §5）', async () => {
    const client = await connect(manager.token);
    const task = await delegateViaTool(client, { requiresHumanAcceptance: true });
    await workerCompletes(task);

    const accepted = await client.callTool({
      name: 'accept_result',
      arguments: { taskId: task.id },
    });
    assert.equal(accepted.isError, undefined, textOf(accepted));
    assert.match(textOf(accepted), /等人在收件箱里放行/);
    assert.equal((await env.taskService.get(task.id)).status, 'submitted', 'Manager 不该能关单');

    // 背书留痕 + 进收件箱
    const endorsed = await env.eventLog.query({
      taskId: task.id,
      types: [TASK_EVENT_TYPES.reviewAccepted],
    });
    assert.equal(endorsed.length, 1);
    assert.equal(endorsed[0]!.payload.closed, false);

    const pending = await env.taskService.inboxProjection().pendingForTask(task.id);
    assert.equal(pending.length, 1);
    assert.match(pending[0]!.title, /待你放行/);

    // 人放行才关单
    const { task: released } = await env.taskService.approveInboxItem({
      itemRef: `task:${task.id}`,
    });
    assert.equal(released.status, 'completed');
    assert.equal((await env.taskService.inboxProjection().pendingForTask(task.id)).length, 0);
  });

  it('Worker 自评不算成功的结果，Manager 无论如何都验收不过（force 只给人）', async () => {
    const client = await connect(manager.token);
    const task = await delegateViaTool(client);
    await workerCompletes(task, 'REVISION_NEEDED');

    const result = await client.callTool({ name: 'accept_result', arguments: { taskId: task.id } });
    assert.equal(result.isError, true);
    assert.match(textOf(result), /不算成功/);
    assert.equal((await env.taskService.get(task.id)).status, 'submitted');

    // 工具面根本没有 force 这个参数——不是"传了被拒"，是"传不了"
    const forced = await client.callTool({
      name: 'accept_result',
      arguments: { taskId: task.id, force: true },
    });
    assert.equal(forced.isError, true);

    // 人仍然可以越权放行（SPEC §5：人是最高协调者）
    const released = await env.taskService.accept({
      taskId: task.id,
      actor: 'human',
      force: true,
    });
    assert.equal(released.status, 'completed');
  });

  it('request_revision 立即回炉：回到待接单并把意见投给原 Worker', async () => {
    const client = await connect(manager.token);
    const task = await delegateViaTool(client);
    await workerCompletes(task);
    env.delivered.length = 0;

    const result = await client.callTool({
      name: 'request_revision',
      arguments: { taskId: task.id, reason: '结论只有两条，缺一条。' },
    });
    assert.equal(result.isError, undefined, textOf(result));

    const updated = await env.taskService.get(task.id);
    assert.equal(updated.status, 'assigned');
    assert.equal(updated.revisionCount, 1);
    const toWorker = env.delivered.filter((d) => d.agentId === worker.id);
    assert.equal(toWorker.length, 1);
    assert.match(toWorker[0]!.message.text, /缺一条/);
  });

  it('验收请求投不出去时进收件箱，而不是让任务安静地停在待验收', async () => {
    const client = await connect(manager.token);
    const task = await delegateViaTool(client);
    env.failNextSendTo = manager.id;

    await workerCompletes(task);

    const pending = await env.taskService.inboxProjection().pendingForTask(task.id);
    assert.equal(pending.length, 1, '验收请求投递失败必须让人知道');
    assert.equal(pending[0]!.type, NOTIFICATION_TASK_EVENT_TYPES.reviewUndeliverable);
    assert.match(pending[0]!.title, /没人在验收/);
  });
});

describe('cancel_task 与 unblock_task', () => {
  it('派单方对象级隔离：另一个 Leader 知道 task id 也不能撤掉别人的任务', async () => {
    const leaderA = await env.createAgent({ name: 'lead-a', role: 'leader' });
    const leaderB = await env.createAgent({ name: 'lead-b', role: 'leader' });
    const owner = await connect(leaderA.token);
    const stranger = await connect(leaderB.token);
    const task = await delegateViaTool(owner, { title: 'A 的任务' });

    const result = await stranger.callTool({
      name: 'cancel_task',
      arguments: { taskId: task.id, reason: 'B 想撤单' },
    });
    assert.equal(result.isError, true);
    assert.match(textOf(result), /派单方不是你|不能撤单/);
    assert.equal((await env.taskService.get(task.id)).status, 'assigned');
  });

  it('撤单：进终态、通知执行者、收件箱条目一并处理掉', async () => {
    const client = await connect(manager.token);
    const task = await delegateViaTool(client);
    env.delivered.length = 0;

    const result = await client.callTool({
      name: 'cancel_task',
      arguments: { taskId: task.id, reason: '需求作废了。' },
    });
    assert.equal(result.isError, undefined, textOf(result));

    const updated = await env.taskService.get(task.id);
    assert.equal(updated.status, 'cancelled');
    assert.equal(env.delivered.length, 1);
    assert.match(env.delivered[0]!.message.text, /【撤单】/);

    const cancelled = await env.eventLog.query({
      taskId: task.id,
      types: [TASK_EVENT_TYPES.cancelled],
    });
    assert.equal(cancelled.length, 1);
    assert.equal(cancelled[0]!.payload.notified, true);

    // 终态：再撤一次是非法迁移
    const again = await client.callTool({
      name: 'cancel_task',
      arguments: { taskId: task.id, reason: '再撤一次' },
    });
    assert.equal(again.isError, true);
    assert.match(textOf(again), /invalid_transition/);
  });

  it('人也能撤单：cancelled 不该是只有 Agent 到得了的状态（SPEC §7 介入原语）', async () => {
    const client = await connect(manager.token);
    const task = await delegateViaTool(client);

    const response = await authFetch(`${baseUrl}/api/tasks/${task.id}/cancel`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ reason: '这活我不要了。' }),
    });
    assert.equal(response.status, 200);
    assert.equal(((await response.json()) as { status: string }).status, 'cancelled');

    // 理由必填：事后只有这句话能解释这活为什么没了
    const noReason = await authFetch(`${baseUrl}/api/tasks/${task.id}/cancel`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    });
    assert.equal(noReason.status, 400);
  });

  it('解除阻塞：SPEC §8.3 画了这条边，工具面补上它，任务回到待接单', async () => {
    const client = await connect(manager.token);
    const task = await delegateViaTool(client);
    await workerCompletes(task, 'BLOCKED');
    assert.equal((await env.taskService.get(task.id)).status, 'blocked');
    env.delivered.length = 0;

    const result = await client.callTool({
      name: 'unblock_task',
      arguments: { taskId: task.id, note: '接口文档已放进 input/，继续。' },
    });
    assert.equal(result.isError, undefined, textOf(result));
    assert.equal((await env.taskService.get(task.id)).status, 'assigned');
    assert.match(env.delivered[0]!.message.text, /解除阻塞/);
  });
});

describe('通用工具：list_tasks / read_thread / send_message', () => {
  it('list_tasks 默认只列自己派的活', async () => {
    const client = await connect(manager.token);
    const mine = await delegateViaTool(client);
    // 人直接派的一个，不该出现在 Manager 的默认列表里
    await env.taskService.delegate({
      title: '人自己派的',
      spec: 's',
      assignee: worker.id,
      delegatedBy: 'human',
    });

    const listed = textOf(await client.callTool({ name: 'list_tasks', arguments: {} }));
    assert.match(listed, new RegExp(mine.id));
    assert.ok(!/人自己派的/.test(listed), `默认范围应只有自己派的：${listed}`);

    const all = textOf(await client.callTool({ name: 'list_tasks', arguments: { scope: 'all' } }));
    assert.match(all, /人自己派的/);
  });

  it('read_thread 能回放任务线程；线程不存在时明确报错而不是回空', async () => {
    const client = await connect(manager.token);
    const task = await delegateViaTool(client);
    await workerCompletes(task);

    const thread = textOf(
      await client.callTool({ name: 'read_thread', arguments: { taskId: task.id } }),
    );
    assert.match(thread, /task\.lifecycle\.created/);
    assert.match(thread, /task\.result\.submitted/);

    const missing = await client.callTool({
      name: 'read_thread',
      arguments: { taskId: 'tsk_不存在' },
    });
    assert.equal(missing.isError, true);
    assert.match(textOf(missing), /task_not_found/);
  });

  it('send_message 带 conversationId 就进人机频道，带 taskId 就进任务线程', async () => {
    const client = await connect(manager.token);
    const conversation = await env.taskService.createConversation({
      title: '人机频道',
      participants: ['human', `agent:${manager.id}`],
    });

    await client.callTool({
      name: 'send_message',
      arguments: { conversationId: conversation.id, text: '这份报告给谁看？' },
    });
    const channel = await env.eventLog.query({
      conversationId: conversation.id,
      types: [CONVERSATION_EVENT_TYPES.message],
    });
    assert.equal(channel.length, 1);
    assert.equal(channel[0]!.actor, `agent:${manager.id}`);
    // Manager 说给人听的话不该被投回给 Manager 自己
    assert.equal(env.delivered.filter((d) => d.agentId === manager.id).length, 0);

    const task = await delegateViaTool(client, { conversationId: conversation.id });
    await client.callTool({
      name: 'send_message',
      arguments: { taskId: task.id, text: '优先做前两条。' },
    });
    const thread = await env.eventLog.query({
      taskId: task.id,
      types: [TASK_EVENT_TYPES.message],
    });
    assert.equal(thread.length, 1);
    assert.equal(thread[0]!.payload.text, '优先做前两条。');
  });

  /**
   * 21 号票：kind 只在 taskId 一路生效；conversationId 一路的投递规则是既有的
   * `deliver ?? !isAgentSpeaking`，与 kind 无关——给了 kind 等参数必须报错，
   * 不能静默忽略（本项目红线）。
   */
  it('kind 在 taskId 一路生效；conversationId 一路给了 kind 会被拒绝而不是静默忽略', async () => {
    const client = await connect(manager.token);
    const task = await delegateViaTool(client);
    // delegate_task 本身已经投过一次派单消息，下面要断言的是"这次 request
    // 又多投了一次"，所以先记下此刻的投递数，用变化量而不是绝对数判断。
    const deliveredBefore = env.delivered.filter((d) => d.agentId === worker.id).length;
    const result = await client.callTool({
      name: 'send_message',
      arguments: {
        taskId: task.id,
        text: '这个决定需要你拍板：要不要提前发布？',
        kind: 'request',
        to: worker.name,
        requestType: 'approval',
      },
    });
    assert.equal(result.isError, undefined, textOf(result));
    assert.equal(
      env.delivered.filter((d) => d.agentId === worker.id).length,
      deliveredBefore + 1,
      'Manager 的 request 应当真的多投递一次给 Worker',
    );

    const conversation = await env.taskService.createConversation({
      title: '人机频道',
      participants: ['human', `agent:${manager.id}`],
    });
    const rejected = await client.callTool({
      name: 'send_message',
      arguments: { conversationId: conversation.id, text: 'x', kind: 'inform' },
    });
    assert.equal(rejected.isError, true);
    assert.match(textOf(rejected), /invalid_request/);
  });
});

describe('人机频道与"聊两句不生成任务" (SPEC §4)', () => {
  it('有 Manager 时 startWork 只建会话、不物化任务，并把诉求投给 Manager', async () => {
    const started = await env.taskService.startWork({ request: '给订单服务加限流' });

    assert.equal(started.task, null, '澄清阶段不该有任务');
    assert.equal(started.routing.mode, 'manager');
    assert.equal(started.routing.agentId, manager.id);
    assert.equal((await env.taskService.list()).length, 0, '库里也不该有任务');

    // 人机频道是一等 Conversation：参与者入库（SPEC §4）
    const conversation = await env.taskService.getConversation(started.conversation.id);
    assert.deepEqual(conversation.participants, ['human', `agent:${manager.id}`]);
    // Agent 的会话存档 id 也记下来了，将来 resume 才回得去
    assert.equal(conversation.agentSessionIds[manager.id], 'session-manager');

    const toManager = env.delivered.filter((d) => d.agentId === manager.id);
    assert.equal(toManager.length, 1);
    assert.match(toManager[0]!.message.text, /【人机频道】/);
    assert.match(toManager[0]!.message.text, new RegExp(started.conversation.id));
    assert.match(toManager[0]!.message.text, /给订单服务加限流/);
    // 可派的人要一并告诉它，否则它得再花一轮去问
    assert.match(toManager[0]!.message.text, /w1/);
  });

  it('人在人机频道里回话会被投给 Manager——否则澄清一轮就断了', async () => {
    const started = await env.taskService.startWork({ request: '给订单服务加限流' });
    env.delivered.length = 0;

    const posted = await env.taskService.postConversationMessage({
      conversationId: started.conversation.id,
      text: '用令牌桶，先做单机版。',
    });
    assert.deepEqual(posted.deliveredTo, [manager.id]);
    assert.match(env.delivered[0]!.message.text, /令牌桶/);
  });

  it('人指定的验收方式会作为硬要求带给 Manager，而不是被静默丢掉', async () => {
    const started = await env.taskService.startWork({
      request: '给订单服务加限流',
      requiresHumanAcceptance: true,
    });
    const toManager = env.delivered.find((d) => d.agentId === manager.id);
    assert.ok(toManager, '澄清消息应当投给 Manager');
    assert.match(toManager!.message.text, /需人工验收/);
    assert.match(toManager!.message.text, /requiresHumanAcceptance: true/);
    assert.equal(started.task, null);
  });

  /**
   * `--team` 的语义从 05 号票起变了。
   *
   * 此前它在 manager 模式下**直接报错**，让人加 `--direct` 绕过 Manager——理由是
   * delegate_task 没有 teamId 参数，收下它就是"接受了但没生效"。05 号票把整条链
   * 补齐了（团队成了文件资产、delegate_task 有了 teamId），所以现在它真的生效：
   * 人指定的团队当场校验，再作为硬要求带给 Manager。
   *
   * 不变的是那条纪律本身：**写错了要吵闹地失败，且失败得早**。
   */
  it('manager 模式下的 --team：团队不存在就当场炸，连会话都不留下（SPEC §13）', async () => {
    await assert.rejects(
      env.taskService.startWork({ request: '给订单服务加限流', teamId: 'nosuchteam' }),
      (error: unknown) => {
        const err = error as { code?: string; message?: string };
        assert.equal(err.code, 'not_found');
        assert.match(String(err.message), /找不到团队/);
        return true;
      },
    );
    // 失败得早：连会话都不该留下
    assert.equal((await env.taskService.listConversations()).length, 0);
  });

  it('团队存在时 --team 生效：当作硬要求带给 Manager，并告诉它可以按模板起人', async () => {
    env.writeTeam('coding', {
      'team.yaml': ['members:', '  - name: dev', '    role: worker', '    vendor: claude-code'].join('\n'),
      'prompts/dev.md': '# dev\n',
    });

    const started = await env.taskService.startWork({ request: '给订单服务加限流', teamId: 'coding' });
    assert.equal(started.task, null, '交给 Manager 澄清时不该立刻物化任务');

    const toManager = env.delivered.find((d) => d.agentId === manager.id);
    assert.ok(toManager !== undefined, 'Manager 没收到澄清消息');
    // 人的指定必须原样带到派单那一刻，否则 --team 又变成"接受了没生效"
    assert.match(toManager.message.text, /coding/);
    assert.match(toManager.message.text, /teamId/);
    // 队里没人手时该怎么办也要说清楚——这正是本票给 Manager 的新能力
    assert.match(toManager.message.text, /spawn_worker/);
  });

  it('manager 模式把生效团队作为结构化、可审计的 Conversation 硬约束持久化', async () => {
    env.writeTeam('coding', {
      'team.yaml': ['members:', '  - name: dev', '    role: worker', '    vendor: claude-code'].join('\n'),
      'prompts/dev.md': '# dev\n',
    });

    const started = await env.taskService.startWork({
      request: '给订单服务加限流',
      teamId: 'coding',
    });

    const constraints = await env.eventLog.query({
      conversationId: started.conversation.id,
      types: [CONVERSATION_EVENT_TYPES.teamConstrained],
    });
    assert.equal(constraints.length, 1);
    assert.equal(constraints[0]!.teamId, 'coding');
    assert.deepEqual(constraints[0]!.payload, {
      teamId: 'coding',
      source: 'explicit',
    });
  });

  it('团队约束事件写入失败时回收 Conversation 与空间，且不投递 Manager', async () => {
    env.writeTeam('coding', {
      'team.yaml': ['members:', '  - name: dev', '    role: worker', '    vendor: claude-code'].join('\n'),
      'prompts/dev.md': '# dev\n',
    });
    const injected = new Error('注入：团队约束审计写入失败');
    const originalAppend = env.eventLog.append.bind(env.eventLog);
    env.eventLog.append = async (input) => {
      if (input.type === CONVERSATION_EVENT_TYPES.teamConstrained) throw injected;
      return originalAppend(input);
    };

    try {
      await assert.rejects(
        env.taskService.startWork({ request: '给订单服务加限流', teamId: 'coding' }),
        (error: unknown) => error === injected,
      );
    } finally {
      env.eventLog.append = originalAppend;
    }

    assert.deepEqual(await env.taskService.listConversations(), []);
    // 空集断言红线：不用 list API 断 []（查不出非空时它也在"说谎"），
    // 直接对表做 SQL 聚合 count（对齐 do-direct-atomicity 的范式）。
    const remainingSpaces = await env.testDb.db.query<{ n: number }>(
      `select count(*)::int as n from collaboration_spaces where kind = 'conversation'`,
    );
    assert.equal(Number(remainingSpaces.rows[0]!.n), 0, '回收后不应残留任何 Conversation 空间');
    assert.deepEqual(env.delivered, []);
  });

  it('团队约束写入与两项回收都失败时逐项尝试，并结构化报告全部残留原因', async () => {
    env.writeTeam('coding', {
      'team.yaml': ['members:', '  - name: dev', '    role: worker', '    vendor: claude-code'].join('\n'),
      'prompts/dev.md': '# dev\n',
    });
    const primary = new Error('注入：团队约束审计失败');
    const spaceCleanup = new Error('注入：Conversation 空间回收失败');
    const conversationCleanup = new Error('注入：Conversation 记录回收失败');
    const originalAppend = env.eventLog.append.bind(env.eventLog);
    const originalSpaceCleanup =
      env.spaceService.hardDeleteSpaceForSubjectRollback.bind(env.spaceService);
    const originalQuery = env.testDb.db.query.bind(env.testDb.db);
    let conversationCleanupAttempted = false;
    env.eventLog.append = async (input) => {
      if (input.type === CONVERSATION_EVENT_TYPES.teamConstrained) throw primary;
      return originalAppend(input);
    };
    env.spaceService.hardDeleteSpaceForSubjectRollback = async () => {
      throw spaceCleanup;
    };
    env.testDb.db.query = (async <R>(sql: string, params?: readonly unknown[]) => {
      if (/DELETE FROM conversations WHERE id/.test(sql)) {
        conversationCleanupAttempted = true;
        throw conversationCleanup;
      }
      return originalQuery<R>(sql, params);
    }) as typeof env.testDb.db.query;

    try {
      await assert.rejects(
        env.taskService.startWork({ request: '给订单服务加限流', teamId: 'coding' }),
        (error: unknown) => {
          assert.ok(error instanceof CoagentError);
          assert.equal(error.code, 'internal');
          assert.match(error.message, /团队约束审计失败/);
          assert.match(error.message, /Conversation 空间回收失败/);
          assert.match(error.message, /Conversation 记录回收失败/);
          assert.equal(error.details?.primaryError, primary.message);
          assert.deepEqual(error.details?.cleanupErrors, [
            spaceCleanup.message,
            conversationCleanup.message,
          ]);
          assert.deepEqual(error.details?.retainedState, {
            conversation: 'present',
            space: 'present',
          });
          assert.equal(error.details?.rolledBack, false);
          return true;
        },
      );
    } finally {
      env.eventLog.append = originalAppend;
      env.spaceService.hardDeleteSpaceForSubjectRollback = originalSpaceCleanup;
      env.testDb.db.query = originalQuery;
    }

    assert.equal(conversationCleanupAttempted, true, '空间回收失败后仍必须继续尝试回收会话');
    assert.equal((await env.taskService.listConversations()).length, 1);
    assert.equal((await env.spaceService.list({ kind: 'conversation', limit: 20 })).length, 1);
    assert.deepEqual(env.delivered, []);
  });

  it('仅空间回收失败时继续删除 Conversation，并报告实际单边残留', async () => {
    env.writeTeam('coding', {
      'team.yaml': ['members:', '  - name: dev', '    role: worker', '    vendor: claude-code'].join('\n'),
      'prompts/dev.md': '# dev\n',
    });
    const primary = new Error('注入：团队约束审计失败');
    const cleanup = new Error('注入：仅 Conversation 空间回收失败');
    const originalAppend = env.eventLog.append.bind(env.eventLog);
    const originalSpaceCleanup =
      env.spaceService.hardDeleteSpaceForSubjectRollback.bind(env.spaceService);
    env.eventLog.append = async (input) => {
      if (input.type === CONVERSATION_EVENT_TYPES.teamConstrained) throw primary;
      return originalAppend(input);
    };
    env.spaceService.hardDeleteSpaceForSubjectRollback = async () => {
      throw cleanup;
    };

    try {
      await assert.rejects(
        env.taskService.startWork({ request: '给订单服务加限流', teamId: 'coding' }),
        (error: unknown) => {
          assert.ok(error instanceof CoagentError);
          assert.equal(error.code, 'internal');
          assert.deepEqual(error.details?.cleanupErrors, [cleanup.message]);
          assert.deepEqual(error.details?.retainedState, {
            conversation: 'absent',
            space: 'present',
          });
          return true;
        },
      );
    } finally {
      env.eventLog.append = originalAppend;
      env.spaceService.hardDeleteSpaceForSubjectRollback = originalSpaceCleanup;
    }

    assert.deepEqual(await env.taskService.listConversations(), []);
    assert.equal((await env.spaceService.list({ kind: 'conversation', limit: 20 })).length, 1);
    assert.deepEqual(env.delivered, []);
  });

  it('仅 Conversation 回收失败时保留空间删除结果，并报告实际单边残留', async () => {
    env.writeTeam('coding', {
      'team.yaml': ['members:', '  - name: dev', '    role: worker', '    vendor: claude-code'].join('\n'),
      'prompts/dev.md': '# dev\n',
    });
    const primary = new Error('注入：团队约束审计失败');
    const cleanup = new Error('注入：仅 Conversation 记录回收失败');
    const originalAppend = env.eventLog.append.bind(env.eventLog);
    const originalQuery = env.testDb.db.query.bind(env.testDb.db);
    env.eventLog.append = async (input) => {
      if (input.type === CONVERSATION_EVENT_TYPES.teamConstrained) throw primary;
      return originalAppend(input);
    };
    env.testDb.db.query = (async <R>(sql: string, params?: readonly unknown[]) => {
      if (/DELETE FROM conversations WHERE id/.test(sql)) throw cleanup;
      return originalQuery<R>(sql, params);
    }) as typeof env.testDb.db.query;

    try {
      await assert.rejects(
        env.taskService.startWork({ request: '给订单服务加限流', teamId: 'coding' }),
        (error: unknown) => {
          assert.ok(error instanceof CoagentError);
          assert.equal(error.code, 'internal');
          assert.deepEqual(error.details?.cleanupErrors, [cleanup.message]);
          assert.deepEqual(error.details?.retainedState, {
            conversation: 'present',
            space: 'absent',
          });
          return true;
        },
      );
    } finally {
      env.eventLog.append = originalAppend;
      env.testDb.db.query = originalQuery;
    }

    assert.equal((await env.taskService.listConversations()).length, 1);
    // 空集断言红线：不用 list API 断 []，直接对表做 SQL 聚合 count。
    const remainingSpaces = await env.testDb.db.query<{ n: number }>(
      `select count(*)::int as n from collaboration_spaces where kind = 'conversation'`,
    );
    assert.equal(Number(remainingSpaces.rows[0]!.n), 0, '空间回收成功后不应残留 Conversation 空间');
    assert.deepEqual(env.delivered, []);
  });

  it('归属项目从 08 号票起在 manager 模式下也生效，作为硬要求带给 Manager', async () => {
    const project = await env.projectService.createProject({
      name: '限流治理',
      createdBy: 'human',
      activate: true,
    });
    const started = await env.taskService.startWork({
      request: '给订单服务加限流',
      projectId: project.id,
    });
    const toManager = env.delivered.find((d) => d.agentId === manager.id);
    assert.ok(toManager, '澄清消息应当投给 Manager');
    assert.match(toManager!.message.text, /限流治理/);
    assert.match(toManager!.message.text, new RegExp(`projectId: "${project.id}"`));
    assert.equal(started.task, null, '仍然是 Manager 判断可以开工时才物化任务');
  });

  it('指定了不存在的项目时立刻失败，不留下一条注定派不出去的会话', async () => {
    await assert.rejects(
      env.taskService.startWork({ request: '给订单服务加限流', projectId: 'prj_nope' }),
      (error: unknown) => (error as { code?: string }).code === 'project_not_found',
    );
    assert.equal((await env.taskService.listConversations()).length, 0);
  });

  it('Manager 重复验收不会在收件箱里堆出两条一样的待办', async () => {
    const client = await connect(manager.token);
    const task = await delegateViaTool(client, { requiresHumanAcceptance: true });
    await workerCompletes(task);

    await client.callTool({ name: 'accept_result', arguments: { taskId: task.id } });
    await client.callTool({ name: 'accept_result', arguments: { taskId: task.id } });

    const pending = await env.taskService.inboxProjection().pendingForTask(task.id);
    assert.equal(pending.length, 1, `实得 ${pending.length} 条待办`);
  });

  it('--direct 绕过 Manager 直接派单，并说清楚为什么走了这条路（SPEC §12、§13）', async () => {
    const started = await env.taskService.startWork({ request: '给订单服务加限流', direct: true });
    assert.equal(started.routing.mode, 'direct');
    assert.ok(started.task !== null);
    assert.match(started.routing.reason, /--direct/);
    // 人直接派的单默认需人工验收：除了人没有第二个验收方
    assert.equal(started.task!.requiresHumanAcceptance, true);
  });

  it('任务关单后，人机频道能看出"这件事结束了"，并请 Manager 去汇报', async () => {
    const started = await env.taskService.startWork({ request: '给订单服务加限流' });
    const client = await connect(manager.token);
    const task = await delegateViaTool(client, { conversationId: started.conversation.id });
    await workerCompletes(task);
    env.delivered.length = 0;

    await client.callTool({ name: 'accept_result', arguments: { taskId: task.id } });

    const completed = await env.eventLog.query({
      conversationId: started.conversation.id,
      types: [CONVERSATION_EVENT_TYPES.taskCompleted],
    });
    assert.equal(completed.length, 1, '人机频道要能看出任务关单了');
    assert.equal(completed[0]!.payload.taskId, task.id);

    const toManager = env.delivered.filter((d) => d.agentId === manager.id);
    assert.equal(toManager.length, 1);
    assert.match(toManager[0]!.message.text, /【去汇报】/);
    assert.match(toManager[0]!.message.text, new RegExp(started.conversation.id));
  });
});

describe('Manager 是 Workspace 单例 (SPEC §5)', () => {
  it('建第二个 Manager 会被挡住，并指出现有的那个是谁', async () => {
    await assert.rejects(env.createAgent({ name: 'manager-2', role: 'manager' }), (error: unknown) => {
      const err = error as { code?: string; message?: string };
      assert.equal(err.code, 'conflict');
      assert.match(String(err.message), /单例/);
      assert.match(String(err.message), /manager/);
      return true;
    });
    assert.equal((await env.agentStore.list({ role: 'manager' })).length, 1);
  });
});
