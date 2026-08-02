import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { createTaskTestEnv, type TaskTestEnv } from '../helpers/task-env.js';
import { createApiServer, type ApiServer } from '../../src/kernel/api/server.js';
import { MANAGER_MCP_TOOLS } from '../../src/kernel/mcp/tools.js';
import { TEST_AUTH } from '../helpers/api-auth.js';

/**
 * Manager 专属工具组（票 010，SPEC §10 的角色表：只给 `manager`，不给 `leader`）。
 *
 * 用官方 MCP 客户端打真的 HTTP 端点（沿用 03/08 号票的纪律）：自己手写客户端
 * 测自己手写的服务端只能证明两边理解一致，证明不了协议本身对不对。
 *
 * 生命周期那一侧用假实现（{@link TaskTestEnv.lifecycle}）——真实现会真的拉 CLI
 * 子进程、真的烧订阅额度（SPEC §2 约束 2）。真进程那一层在 agent-lifecycle.test.ts。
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

describe('Manager 专属组：分权边界', () => {
  it('Manager 有这五个，Leader 与 Worker 一个都没有', async () => {
    const manager = await env.createAgent({ name: 'mgr', role: 'manager' });
    const leader = await env.createAgent({ name: 'lead', role: 'leader' });
    const worker = await env.createAgent({ name: 'w1' });

    const namesOf = async (token: string): Promise<string[]> =>
      (await (await connect(token)).listTools()).tools.map((t) => t.name);

    const managerTools = await namesOf(manager.token);
    const leaderTools = await namesOf(leader.token);
    const workerTools = await namesOf(worker.token);

    for (const tool of MANAGER_MCP_TOOLS) {
      assert.ok(managerTools.includes(tool), `Manager 工具面缺 ${tool}`);
      // 能起进程 = 能花钱。让每个 Leader 都能 spawn_worker 的话，
      // "当前有几个进程在烧额度"就不再有单一负责人（SPEC §2 约束 2）
      assert.ok(!leaderTools.includes(tool), `Leader 不该看到 ${tool}`);
      assert.ok(!workerTools.includes(tool), `Worker 不该看到 ${tool}`);
    }
  });

  it('停用/启用不在工具面里 —— 那是人对 Agent 的闸门', async () => {
    // 让 Agent 自己按这道闸门，闸门就没有意义了（与不给它 force / strict 同理）
    const manager = await env.createAgent({ name: 'mgr', role: 'manager' });
    const tools = (await (await connect(manager.token)).listTools()).tools.map((t) => t.name);
    for (const forbidden of ['disable_agent', 'enable_agent', 'delete_agent']) {
      assert.ok(!tools.includes(forbidden), `工具面不该有 ${forbidden}`);
    }
  });
});

describe('Manager 专属组：行为', () => {
  it('list_agents 列出各自状态，并说清 disabled/error 派单会失败', async () => {
    const manager = await env.createAgent({ name: 'mgr', role: 'manager' });
    await env.createAgent({ name: 'w1' });
    const broken = await env.createAgent({ name: 'w2' });
    await env.agentStore.transitionState(broken.id, ['sleeping'], 'error', {
      lastError: '连续启动失败',
    });

    const client = await connect(manager.token);
    const text = textOf(await client.callTool({ name: 'list_agents', arguments: {} }));

    assert.match(text, /w1/);
    assert.match(text, /w2/);
    assert.match(text, /连续启动失败/, '异常原因要直接给出来，别让 Manager 再问一轮');
    assert.match(text, /不会被消息唤醒|派单会失败|要人处理/);
  });

  it('list_agents 支持按角色过滤（派单前找可用 Worker 的正常用法）', async () => {
    const manager = await env.createAgent({ name: 'mgr', role: 'manager' });
    await env.createAgent({ name: 'w1' });
    const client = await connect(manager.token);
    const text = textOf(
      await client.callTool({ name: 'list_agents', arguments: { role: 'worker' } }),
    );
    assert.match(text, /w1/);
    assert.ok(!text.includes('mgr'), '按 worker 过滤时不该出现 Manager 自己');
  });

  it('spawn_worker 起的一定是 worker；cwd 省略时不补 Manager 的目录（07 号票路线 C）', async () => {
    const manager = await env.createAgent({ name: 'mgr', role: 'manager' });
    const me = await env.agentStore.resolve(manager.id);
    const client = await connect(manager.token);

    const text = textOf(
      await client.callTool({ name: 'spawn_worker', arguments: { name: '新来的' } }),
    );
    assert.match(text, /新来的/);

    const created = await env.agentStore.resolve('新来的');
    assert.equal(created.role, 'worker', 'Manager 不能借这个工具造出第二个 Manager');
    // 工具层不再把 Manager 的 cwd 当默认值补进去——省略要原样穿透给监督者，
    // 由它分配 per-Agent 家目录；补了的话"多 Worker 共用 cwd"的隐患就还在
    const createCall = env.lifecycleCalls.find((c) => c.action === 'create' && c.target === '新来的');
    assert.ok(createCall, 'spawn_worker 必须落到生命周期服务上');
    assert.equal(
      (createCall!.detail as { cwd?: string }).cwd,
      undefined,
      'cwd 省略时不该由工具层补默认值',
    );
    assert.notEqual(created.cwd, me.cwd, 'Worker 不再与 Manager 共用 cwd（设计 §三红利 1）');

    // 红利 1 的另一半：两个 Worker 的家目录互不相同
    await client.callTool({ name: 'spawn_worker', arguments: { name: '第二个' } });
    const second = await env.agentStore.resolve('第二个');
    assert.notEqual(second.cwd, created.cwd, '多 Worker 的家目录必须互不相同');

    // 建完就能直接派给它 —— 否则这个工具只是登记了个名字
    const task = await env.taskService.delegate({
      title: '第一件事',
      spec: '做完写 result.md',
      assignee: '新来的',
      delegatedBy: `agent:${manager.id}`,
    });
    assert.equal(task.assigneeAgentId, created.id);
  });

  it('sleep_agent / wake_agent 落到领域服务上，且不许 Manager 睡自己', async () => {
    const manager = await env.createAgent({ name: 'mgr', role: 'manager' });
    const worker = await env.createAgent({ name: 'w1' });
    const client = await connect(manager.token);

    await client.callTool({ name: 'sleep_agent', arguments: { agent: 'w1', reason: '这阵没活' } });
    assert.ok(
      env.lifecycleCalls.some((c) => c.action === 'sleep' && c.target === worker.id),
      'sleep_agent 必须真的落到生命周期服务上',
    );

    await client.callTool({ name: 'wake_agent', arguments: { agent: 'w1' } });
    assert.ok(env.lifecycleCalls.some((c) => c.action === 'wake' && c.target === worker.id));

    // 睡自己：进程会在这次调用返回之前被停掉，而人机频道就没人接了
    const selfSleep = await client.callTool({ name: 'sleep_agent', arguments: { agent: 'mgr' } });
    assert.equal((selfSleep as { isError?: boolean }).isError, true);
    assert.match(textOf(selfSleep), /不能让自己休眠/);
    assert.ok(!env.lifecycleCalls.some((c) => c.action === 'sleep' && c.target === manager.id));
  });

  it('request_human 进收件箱，并让 Manager 停下来等回复', async () => {
    const manager = await env.createAgent({ name: 'mgr', role: 'manager' });
    const client = await connect(manager.token);

    const text = textOf(
      await client.callTool({
        name: 'request_human',
        arguments: {
          question: '要不要为这件事新建一个团队？',
          context: '现有 Worker 都在别的项目上。',
          urgency: 'blocker',
        },
      }),
    );
    assert.match(text, /收件箱/);
    assert.match(text, /停下来等人回复/, '不说这一句的话，模型会自己替人拍板往下做');

    const notifications = await env.eventLog.query({
      typePrefix: 'notification.',
      limit: 10,
    });
    assert.equal(notifications.length, 1, 'Inbox 是对 notification.* 的投影（SPEC §4）');
    assert.equal(notifications[0]!.payload.needsHuman, true);
    assert.equal(notifications[0]!.agentId, manager.id);
  });
});


describe('spawn_worker 模板路径的幂等预查（11 号票评审：名字算法与 instantiate 同一份）', () => {
  function writeResearchTeam(): void {
    env.writeTeam('research', {
      'team.yaml': [
        'name: research',
        'title: 调研团队',
        'members:',
        '  - name: digger',
        '    role: worker',
        '    vendor: claude-code',
        '',
      ].join('\n'),
      'prompts/digger.md': '# 挖掘者\n',
    });
  }

  it('默认名（<团队>-<成员>）同键重放命中预查，不重复实例化', async () => {
    const manager = await env.createAgent({ name: 'mgr', role: 'manager' });
    writeResearchTeam();
    const client = await connect(manager.token);

    const first = textOf(
      await client.callTool({
        name: 'spawn_worker',
        arguments: { team: 'research', member: 'digger', idempotencyKey: 'spawn-t1' },
      }),
    );
    assert.match(first, /research-digger/);

    const replay = textOf(
      await client.callTool({
        name: 'spawn_worker',
        arguments: { team: 'research', member: 'digger', idempotencyKey: 'spawn-t1' },
      }),
    );
    assert.match(replay, /幂等命中/, '同键重放该在预查命中，而不是再跑一遍 instantiate');
    const named = (await env.agentStore.list()).filter((a) => a.name === 'research-digger');
    assert.equal(named.length, 1, '重放不许实例化出第二个同名 Agent');
  });

  it('显式名带首尾空白：预查与 instantiate 算同一个名字（钉住算法分叉）', async () => {
    // 曾经的预查名是 `name ?? `${team}-${member}``，instantiate 用的是
    // `(name ?? defaultAgentName(team, member)).trim()`——显式名带空白时两边
    // 错开，重放预查 miss，于是再跑一遍 instantiate 撞名称冲突。对齐成同一份
    // 算法之后，重放照常命中。
    const manager = await env.createAgent({ name: 'mgr', role: 'manager' });
    writeResearchTeam();
    const client = await connect(manager.token);

    const first = textOf(
      await client.callTool({
        name: 'spawn_worker',
        arguments: { team: 'research', member: 'digger', name: 'custom ', idempotencyKey: 'spawn-t2' },
      }),
    );
    assert.match(first, /custom/);
    const created = await env.agentStore.resolve('custom');

    const replay = textOf(
      await client.callTool({
        name: 'spawn_worker',
        arguments: { team: 'research', member: 'digger', name: 'custom ', idempotencyKey: 'spawn-t2' },
      }),
    );
    assert.match(replay, /幂等命中/, '带空白的显式名重放也该命中（判据一份）');
    assert.match(replay, new RegExp(created.id));
    assert.equal((await env.agentStore.list()).filter((a) => a.name === 'custom').length, 1);
  });
});
