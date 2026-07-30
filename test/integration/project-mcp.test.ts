import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { createTaskTestEnv, type TaskTestEnv } from '../helpers/task-env.js';
import { createApiServer, type ApiServer } from '../../src/kernel/api/server.js';
import { DELEGATOR_MCP_TOOLS, WORKER_MCP_TOOLS } from '../../src/kernel/mcp/tools.js';
import { TEST_AUTH } from '../helpers/api-auth.js';

/**
 * `create_project` / `close_project`（SPEC §10：派单方那一层）。
 *
 * 用官方 MCP 客户端打真的 HTTP 端点，理由同 03 号票：自己手写客户端测自己手写的
 * 服务端只能证明两边理解一致，证明不了协议本身对不对。
 *
 * 这里钉住的性质：
 *   1. 分权靠"没注册"——Worker 的工具列表里根本不存在这两个工具；
 *   2. 工具函数里没有 SQL、没有状态赋值，它调的就是 GUI / CLI 共用的那个领域服务；
 *   3. `create_project` 含升格语义（SPEC §10 明写）。
 */

let env: TaskTestEnv;
let api: ApiServer;
let baseUrl: string;
let clients: Client[] = [];

beforeEach(async () => {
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
  });
  const address = await api.listen({ host: '127.0.0.1', port: 0 });
  baseUrl = `http://127.0.0.1:${address.port}`;
});

afterEach(async () => {
  for (const client of clients) await client.close().catch(() => undefined);
  clients = [];
  await api?.close();
  await env?.close();
});

async function connect(token: string): Promise<Client> {
  const client = new Client({ name: 'test-agent', version: '0.0.0' });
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

describe('MCP 项目工具：分权 (SPEC §10)', () => {
  it('派单方看得见 create_project / close_project，Worker 一个都看不见', async () => {
    const manager = await env.createAgent({ name: 'mgr', role: 'manager' });
    const worker = await env.createAgent({ name: 'w1' });

    const managerTools = (await (await connect(manager.token)).listTools()).tools.map((t) => t.name);
    const workerTools = (await (await connect(worker.token)).listTools()).tools.map((t) => t.name);

    // Manager 在派单方那一组之上还多一层专属组（10 号票），故用包含而不是相等
    for (const expected of DELEGATOR_MCP_TOOLS) {
      assert.ok(managerTools.includes(expected), `Manager 工具面缺 ${expected}`);
    }
    assert.ok(managerTools.includes('create_project'));
    assert.ok(managerTools.includes('close_project'));

    assert.deepEqual(workerTools.sort(), [...WORKER_MCP_TOOLS].sort() as string[]);
    for (const forbidden of ['create_project', 'close_project']) {
      assert.ok(!workerTools.includes(forbidden), `Worker 不该看到 ${forbidden}`);
    }
  });

  it('Leader 与 Manager 拿到的是同一套（§10 的表把它们并成一行）', async () => {
    const leader = await env.createAgent({ name: 'lead', role: 'leader' });
    const tools = (await (await connect(leader.token)).listTools()).tools.map((t) => t.name);
    assert.ok(tools.includes('create_project'));
  });
});

describe('MCP create_project：与 GUI / CLI 共用同一领域服务 (SPEC §10)', () => {
  it('建出来的项目直接是 active——派单方没有别的办法启动它', async () => {
    const manager = await env.createAgent({ name: 'mgr', role: 'manager' });
    const client = await connect(manager.token);

    const result = await client.callTool({
      name: 'create_project',
      arguments: { name: '结算重构', goal: '把结算从单体里拆出来' },
    });
    assert.equal(result.isError, undefined, textOf(result));

    const projects = await env.projectService.list();
    assert.equal(projects.length, 1);
    assert.equal(projects[0]!.name, '结算重构');
    assert.equal(projects[0]!.status, 'active');
    assert.equal(projects[0]!.createdBy, `agent:${manager.id}`);
    assert.match(textOf(result), new RegExp(projects[0]!.id));
  });

  it('带 fromConversationId 就是升格：会话经 conversation_links 挂上', async () => {
    const manager = await env.createAgent({ name: 'mgr', role: 'manager' });
    const conversation = await env.taskService.createConversation({ title: '聊聊' });
    const client = await connect(manager.token);

    const result = await client.callTool({
      name: 'create_project',
      arguments: { name: '结算重构', fromConversationId: conversation.id },
    });
    assert.equal(result.isError, undefined, textOf(result));

    const links = await env.taskService.listConversationLinks(conversation.id);
    assert.deepEqual(
      links.map((l) => l.targetType),
      ['project'],
    );
  });

  it('带 fromTaskId 就是把一个已经在跑的任务升格成项目', async () => {
    const manager = await env.createAgent({ name: 'mgr', role: 'manager' });
    const worker = await env.createAgent({ name: 'w1' });
    const task = await env.taskService.delegate({
      title: '拆模块',
      spec: '拆',
      assignee: worker.id,
      delegatedBy: `agent:${manager.id}`,
    });
    const client = await connect(manager.token);

    await client.callTool({
      name: 'create_project',
      arguments: { name: '结算重构', fromTaskId: task.id },
    });

    const updated = await env.taskService.get(task.id);
    assert.ok(updated.projectId, '任务应当被挂进新项目');
    assert.equal(updated.status, 'assigned', '升格不该动任务的执行状态');
  });

  it('同一个幂等键重复调用只建一个项目', async () => {
    const manager = await env.createAgent({ name: 'mgr', role: 'manager' });
    const client = await connect(manager.token);
    for (let i = 0; i < 2; i++) {
      await client.callTool({
        name: 'create_project',
        arguments: { name: '结算重构', idempotencyKey: 'k1' },
      });
    }
    assert.equal((await env.projectService.list()).length, 1);
  });

  it('重名报结构化错误码 conflict，而不是含糊的一句失败', async () => {
    const manager = await env.createAgent({ name: 'mgr', role: 'manager' });
    const client = await connect(manager.token);
    await client.callTool({ name: 'create_project', arguments: { name: '结算重构' } });
    const again = await client.callTool({ name: 'create_project', arguments: { name: '结算重构' } });
    assert.equal(again.isError, true);
    assert.match(textOf(again), /conflict/);
  });
});

describe('MCP close_project (SPEC §10)', () => {
  it('项目下的任务都收了才准关；没收完时报错并列出是哪几个', async () => {
    const manager = await env.createAgent({ name: 'mgr', role: 'manager' });
    const worker = await env.createAgent({ name: 'w1' });
    const project = await env.projectService.createProject({
      name: 'p1',
      createdBy: `agent:${manager.id}`,
      activate: true,
    });
    const task = await env.taskService.delegate({
      title: '干活',
      spec: '干',
      assignee: worker.id,
      delegatedBy: `agent:${manager.id}`,
      projectId: project.id,
    });
    const client = await connect(manager.token);

    const refused = await client.callTool({
      name: 'close_project',
      arguments: { projectId: project.id },
    });
    assert.equal(refused.isError, true);
    assert.match(textOf(refused), new RegExp(task.id));
    assert.equal((await env.projectService.get(project.id)).status, 'active');

    await env.taskService.cancel({ taskId: task.id, actor: 'human', reason: '不做了' });
    const closed = await client.callTool({
      name: 'close_project',
      arguments: { projectId: project.id, note: '目标达成' },
    });
    assert.equal(closed.isError, undefined, textOf(closed));
    assert.equal((await env.projectService.get(project.id)).status, 'completed');
  });

  it('派单方没有 force：强行收工是人的越权门（SPEC §5）', async () => {
    const manager = await env.createAgent({ name: 'mgr', role: 'manager' });
    const client = await connect(manager.token);
    const tool = (await client.listTools()).tools.find((t) => t.name === 'close_project');
    assert.ok(tool);
    assert.ok(
      !Object.keys((tool.inputSchema as { properties?: object }).properties ?? {}).includes('force'),
      'close_project 不该暴露 force',
    );
  });
});

describe('MCP delegate_task：把任务派进项目 (SPEC §4)', () => {
  it('带 projectId 派单，任务事件随即出现在项目活动流里', async () => {
    const manager = await env.createAgent({ name: 'mgr', role: 'manager' });
    const worker = await env.createAgent({ name: 'w1' });
    const project = await env.projectService.createProject({
      name: 'p1',
      createdBy: `agent:${manager.id}`,
      activate: true,
    });
    const client = await connect(manager.token);

    const result = await client.callTool({
      name: 'delegate_task',
      arguments: {
        title: '拆模块',
        spec: '拆出来，验收标准：能独立部署',
        assignee: 'w1',
        projectId: project.id,
      },
    });
    assert.equal(result.isError, undefined, textOf(result));

    const tasks = await env.taskService.list({ projectId: project.id });
    assert.equal(tasks.length, 1);
    const activity = await env.projectService.activity(project.id, { limit: 100 });
    assert.ok(activity.some((e) => e.taskId === tasks[0]!.id));
  });

  it('派进一个不存在的项目当场报错，不静默存一个悬空引用', async () => {
    const manager = await env.createAgent({ name: 'mgr', role: 'manager' });
    await env.createAgent({ name: 'w1' });
    const client = await connect(manager.token);

    const result = await client.callTool({
      name: 'delegate_task',
      arguments: { title: 't', spec: 's', assignee: 'w1', projectId: 'prj_nope' },
    });
    assert.equal(result.isError, true);
    assert.match(textOf(result), /project_not_found/);
    assert.equal((await env.taskService.list()).length, 0, '失败的派单必须整条回滚');
  });
});
