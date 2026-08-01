import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { createTaskTestEnv, type TaskTestEnv } from '../helpers/task-env.js';
import { createApiServer, type ApiServer } from '../../src/kernel/api/server.js';
import { SPACE_MCP_TOOLS, toolsForRole } from '../../src/kernel/mcp/tools.js';
import { TEST_AUTH } from '../helpers/api-auth.js';

/**
 * Agent 的编排入口（24 号票）：MCP 工具面上的协作空间组。
 *
 * 与 03 / 08 号票的 MCP 测试同款做法：用**官方 MCP 客户端**打真的 HTTP 端点，
 * 真 DB、真状态机。被替换的只有"把消息投给 Agent"那一步。
 *
 * 这里钉住的核心是分权：
 *   - **Worker 的工具面里压根不出现编排工具**（分权靠"没注册"，不靠"调了再拒"）；
 *   - Agent 的边界是它已有的职权与可达范围，不是"想拉谁拉谁"；
 *   - 成员身份不授予派活能力。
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

const actorOf = (agentId: string): string => `agent:${agentId}`;

describe('分权：Worker 的工具面里不出现编排工具（票上第 8 条）', () => {
  it('工具清单与实际注册完全一致——列表里说有的必须真的能调', async () => {
    const manager = await env.createAgent({ name: 'mgr', role: 'manager' });
    const leader = await env.createAgent({ name: 'lead', role: 'leader' });
    const worker = await env.createAgent({ name: 'w1' });

    for (const [agent, role, expectSpaceTools] of [
      [manager, 'manager', true],
      [leader, 'leader', true],
      [worker, 'worker', false],
    ] as const) {
      const client = await connect(agent.token);
      const listed = (await client.listTools()).tools.map((t) => t.name).sort();
      const declared = [...toolsForRole(role)].sort();
      assert.deepEqual(listed, declared, `${agent.name} 的实际工具面与声明的清单必须一致`);
      for (const tool of SPACE_MCP_TOOLS) {
        assert.equal(
          listed.includes(tool),
          expectSpaceTools,
          `${agent.name} ${expectSpaceTools ? '应当' : '不该'}看得见 ${tool}`,
        );
      }
    }
  });

  it('Worker 调编排工具时是"没有这个工具"，不是"你无权"', async () => {
    const worker = await env.createAgent({ name: 'w1' });
    const client = await connect(worker.token);
    const outcome = await client
      .callTool({ name: 'create_space', arguments: { title: '我要组队' } })
      .then(
        (result) => result,
        (error: unknown) => error,
      );
    const text = outcome instanceof Error ? outcome.message : textOf(outcome);
    // 分权靠"没注册"：回的必须是"没有这个工具"，不是一句"你无权"。
    // 后者会让模型开始猜自己该干什么，并把额度烧在试错上。
    assert.match(text, /not found|unknown tool|未知|不存在/i, text);
    assert.doesNotMatch(text, /无权|permission denied/i, text);
  });
});

describe('Agent 的编排：建空间、拉人，边界是已有的职权与可达范围', () => {
  it('Manager 能建空间并把它派过单的 Worker 拉进来', async () => {
    const manager = await env.createAgent({ name: 'mgr', role: 'manager' });
    const worker = await env.createAgent({ name: 'w1' });
    await env.taskService.delegate({
      title: '干活',
      spec: '。',
      assignee: worker.id,
      delegatedBy: actorOf(manager.id),
    });

    const client = await connect(manager.token);
    const created = await client.callTool({
      name: 'create_space',
      arguments: { title: '后端小队', members: [`agent:${worker.name}`] },
    });
    const text = textOf(created);
    assert.match(text, /已建协作空间/);
    assert.match(text, /成员 2 位/);
    // 提示词里要写清"成员身份不给派活能力"——模型极易把两者混起来
    assert.match(text, /派活仍然是 delegate_task|成员身份只给可见性/);

    const spaces = await env.spaceService.spacesForMember({ type: 'agent', id: manager.id });
    const mine = spaces.find((s) => s.title === '后端小队');
    assert.ok(mine);
    assert.equal(mine.origin, 'agent', 'Agent 建的空间来源必须如实记成 agent');
  });

  it('拉一个从没共处过的 Agent 被拒，错误里给出两条出路', async () => {
    const manager = await env.createAgent({ name: 'mgr', role: 'manager' });
    const stranger = await env.createAgent({ name: 'stranger' });
    const client = await connect(manager.token);

    const result = await client.callTool({
      name: 'create_space',
      arguments: { title: '硬拉', members: [`agent:${stranger.id}`] },
    });
    assert.equal((result as { isError?: boolean }).isError, true);
    const text = textOf(result);
    assert.match(text, /没有任何共处的协作空间/);
    assert.match(text, /delegate_task/);
    assert.match(text, /request_human/);

    // 被拒之后一个空间都没建出来
    assert.deepEqual(
      (await env.spaceService.list({ kind: 'conversation' })).filter((s) => s.title === '硬拉'),
      [],
    );
  });

  it('Agent 改不了人建的空间，错误指向 request_human', async () => {
    const manager = await env.createAgent({ name: 'mgr', role: 'manager' });
    const worker = await env.createAgent({ name: 'w1' });
    await env.taskService.delegate({
      title: '干活',
      spec: '。',
      assignee: worker.id,
      delegatedBy: actorOf(manager.id),
    });
    const { space } = await env.spaceService.createConversationSpace({
      title: '人建的',
      createdBy: 'human',
      members: [{ type: 'agent', id: manager.id }],
    });

    const client = await connect(manager.token);
    const result = await client.callTool({
      name: 'add_space_member',
      arguments: { space: space.id, member: `agent:${worker.id}` },
    });
    assert.equal((result as { isError?: boolean }).isError, true);
    assert.match(textOf(result), /只有人能/);
    assert.match(textOf(result), /request_human/);
  });

  it('任务线程的成员改不了，错误说清"改了会被同步覆盖所以这里报错"', async () => {
    const manager = await env.createAgent({ name: 'mgr', role: 'manager' });
    const worker = await env.createAgent({ name: 'w1' });
    const other = await env.createAgent({ name: 'w2' });
    const task = await env.taskService.delegate({
      title: '干活',
      spec: '。',
      assignee: worker.id,
      delegatedBy: actorOf(manager.id),
    });

    const client = await connect(manager.token);
    const result = await client.callTool({
      name: 'add_space_member',
      arguments: { space: `task:${task.id}`, member: `agent:${other.id}` },
    });
    assert.equal((result as { isError?: boolean }).isError, true);
    assert.match(textOf(result), /内核维护/);
    assert.match(textOf(result), /覆盖/);
  });

  it('list_spaces 说得出"你能跟谁说话"，默认只列还能投递的', async () => {
    const manager = await env.createAgent({ name: 'mgr', role: 'manager' });
    const worker = await env.createAgent({ name: 'w1' });
    const task = await env.taskService.delegate({
      title: '干活',
      spec: '。',
      assignee: worker.id,
      delegatedBy: actorOf(manager.id),
    });
    await env.taskService.cancel({
      taskId: task.id,
      actor: actorOf(manager.id),
      agentId: manager.id,
      reason: '不做了',
    });

    const client = await connect(manager.token);
    const active = textOf(await client.callTool({ name: 'list_spaces', arguments: {} }));
    assert.match(active, /还不在任何协作空间里/, '任务撤了，唯一那个空间已冻结');

    const withFrozen = textOf(
      await client.callTool({ name: 'list_spaces', arguments: { includeFrozen: true } }),
    );
    assert.match(withFrozen, /task_thread\/frozen/);
    assert.match(withFrozen, /2 位成员/);
  });

  it('不能把自己移出空间——那会留下一个没人管的房间', async () => {
    const manager = await env.createAgent({ name: 'mgr', role: 'manager' });
    const { space } = await env.spaceService.createConversationSpace({
      title: 'Manager 的小队',
      createdBy: actorOf(manager.id),
      origin: 'agent',
    });
    const client = await connect(manager.token);
    const result = await client.callTool({
      name: 'remove_space_member',
      arguments: { space: space.id, member: `agent:${manager.id}` },
    });
    assert.equal((result as { isError?: boolean }).isError, true);
    assert.match(textOf(result), /不能把自己移出/);
  });
});

describe('成员身份 ≠ 派活能力（票上第 9 条）', () => {
  it('把 Worker 拉进空间之后，它的工具面一个都没多', async () => {
    const manager = await env.createAgent({ name: 'mgr', role: 'manager' });
    const worker = await env.createAgent({ name: 'w1' });
    await env.taskService.delegate({
      title: '干活',
      spec: '。',
      assignee: worker.id,
      delegatedBy: actorOf(manager.id),
    });
    const before = (await (await connect(worker.token)).listTools()).tools.map((t) => t.name).sort();

    const client = await connect(manager.token);
    await client.callTool({
      name: 'create_space',
      arguments: { title: '小队', members: [`agent:${worker.id}`] },
    });

    const after = (await (await connect(worker.token)).listTools()).tools.map((t) => t.name).sort();
    assert.deepEqual(after, before, '进了空间不该多出任何能力，尤其不该多出 delegate_task');
    assert.ok(!after.includes('delegate_task'));
  });

  it('反过来也成立：派单不要求共处空间', async () => {
    const manager = await env.createAgent({ name: 'mgr', role: 'manager' });
    const stranger = await env.createAgent({ name: 'stranger' });
    const client = await connect(manager.token);

    const delegated = await client.callTool({
      name: 'delegate_task',
      arguments: {
        title: '派给从没共处过的人',
        spec: '做完它。',
        assignee: stranger.name,
      },
    });
    assert.notEqual((delegated as { isError?: boolean }).isError, true, textOf(delegated));
    assert.match(textOf(delegated), /已派单/);
  });
});

describe('幂等键铺满空间工具面（11 号票；SPEC §10：全员幂等）', () => {
  it('add_space_member / remove_space_member 带同键重放：返回首次结果，副作用不重做', async () => {
    const manager = await env.createAgent({ name: 'mgr', role: 'manager' });
    const worker = await env.createAgent({ name: 'w1' });
    await env.taskService.delegate({
      title: '干活',
      spec: '。',
      assignee: worker.id,
      delegatedBy: actorOf(manager.id),
    });

    const client = await connect(manager.token);
    const created = await client.callTool({
      name: 'create_space',
      arguments: { title: '幂等小队' },
    });
    const spaceId = /已建协作空间：(spc_\w+)/.exec(textOf(created))![1]!;

    // add：同键重放必须逐字返回首次结果（"已把 … 加进"），而不是改口"本来就在"
    const addArgs = {
      space: spaceId,
      member: `agent:${worker.id}`,
      idempotencyKey: 'add-1',
    };
    const firstAdd = await client.callTool({ name: 'add_space_member', arguments: addArgs });
    const replayedAdd = await client.callTool({ name: 'add_space_member', arguments: addArgs });
    assert.match(textOf(firstAdd), /已把 .* 加进/);
    assert.equal(textOf(replayedAdd), textOf(firstAdd), '重放的是首次结果原文');
    assert.equal(await env.spaceService.countMembers(spaceId), 2, '重放不重复加人');

    // remove：同键重放同样回放首次结果，而不是改口"本来就不在"
    const removeArgs = {
      space: spaceId,
      member: `agent:${worker.id}`,
      idempotencyKey: 'rm-1',
    };
    const firstRemove = await client.callTool({
      name: 'remove_space_member',
      arguments: removeArgs,
    });
    const replayedRemove = await client.callTool({
      name: 'remove_space_member',
      arguments: removeArgs,
    });
    assert.match(textOf(firstRemove), /已把 .* 移出/);
    assert.equal(textOf(replayedRemove), textOf(firstRemove), '重放的是首次结果原文');
    assert.equal(await env.spaceService.countMembers(spaceId), 1, '重放不重复删人');
  });
});
