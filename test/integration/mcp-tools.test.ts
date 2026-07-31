import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { createTaskTestEnv, type TaskTestEnv } from '../helpers/task-env.js';
import { createApiServer, type ApiServer } from '../../src/kernel/api/server.js';
import { taskDirLayout } from '../../src/kernel/tasks/directory.js';
import { WORKER_MCP_TOOLS } from '../../src/kernel/mcp/tools.js';
import { TASK_EVENT_TYPES } from '../../src/kernel/tasks/events.js';
import type { TaskRecord } from '../../src/kernel/tasks/types.js';
import { TEST_AUTH } from '../helpers/api-auth.js';

/**
 * 内核 MCP 工具面（SPEC §10）——Agent 操作平台状态的唯一通道。
 *
 * 这里用**官方 MCP 客户端**打真的 HTTP 端点：自己手写一个客户端去测自己手写的
 * 服务端只能证明两边理解一致，证明不了协议本身对不对。真实的 Claude Code 用的
 * 也是这套 SDK 的客户端实现。
 */

let env: TaskTestEnv;
let api: ApiServer;
let baseUrl: string;
let worker: { id: string; name: string; token: string };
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
  worker = await env.createAgent({ name: 'w1' });
});

afterEach(async () => {
  for (const client of clients) await client.close().catch(() => undefined);
  clients = [];
  await api?.close();
  await env?.close();
});

async function connect(token = worker.token): Promise<Client> {
  const client = new Client({ name: 'test-worker', version: '0.0.0' });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp/${token}`)));
  clients.push(client);
  return client;
}

async function delegate(): Promise<TaskRecord> {
  return env.taskService.delegate({
    title: '写一份 X 调研报告',
    spec: '调研 X，给出 3 条结论。',
    assignee: worker.id,
    delegatedBy: 'human',
  });
}

/** 取出工具返回的文本内容。 */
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

describe('MCP 工具面：Worker 侧 (SPEC §10)', () => {
  it('列出的正是规格给 Worker 的那几个工具，派单方工具一个都没有', async () => {
    const client = await connect();
    const { tools } = await client.listTools();
    const names = tools.map((t) => t.name).sort();
    assert.deepEqual(names, [...WORKER_MCP_TOOLS].sort() as string[]);
    // 派单方与 Manager 专属工具属于 04 号票，现在不该出现在 Worker 的工具面上
    for (const forbidden of ['delegate_task', 'accept_result', 'spawn_worker', 'request_human']) {
      assert.ok(!names.includes(forbidden), `Worker 不该看到 ${forbidden}`);
    }
  });

  it('list_tasks defaults to the Worker own assignments and read_thread reads their events', async () => {
    const mine = await delegate();
    const mineToo = await delegate();
    const other = await env.createAgent({ name: 'w2' });
    const theirs = await env.taskService.delegate({
      title: 'another worker task',
      spec: 's',
      assignee: other.id,
      delegatedBy: 'human',
    });
    const client = await connect();

    const listed = textOf(await client.callTool({ name: 'list_tasks', arguments: {} }));
    assert.match(listed, new RegExp(mine.id));
    assert.match(listed, new RegExp(mineToo.id));
    assert.doesNotMatch(listed, new RegExp(theirs.id));

    const firstPage = textOf(
      await client.callTool({ name: 'list_tasks', arguments: { limit: 1 } }),
    );
    const firstTaskId = [mine.id, mineToo.id].find((id) => firstPage.includes(id));
    assert.ok(firstTaskId);
    const expectedNextId = firstTaskId === mine.id ? mineToo.id : mine.id;
    const nextPage = textOf(
      await client.callTool({
        name: 'list_tasks',
        arguments: { limit: 1, afterId: firstTaskId },
      }),
    );
    assert.match(nextPage, new RegExp(expectedNextId));
    assert.doesNotMatch(nextPage, new RegExp(firstTaskId));

    const markerEvent = await env.eventLog.append({
      type: TASK_EVENT_TYPES.message,
      actor: 'human',
      taskId: mine.id,
      payload: { text: 'pagination marker' },
    });
    const threadResult = await client.callTool({
      name: 'read_thread',
      arguments: { taskId: mine.id, limit: 1 },
    });
    assert.equal(threadResult.isError, undefined, textOf(threadResult));
    assert.match(textOf(threadResult), /\[\d+\].*\.created/);
    const firstSeq = Number(textOf(threadResult).match(/\[(\d+)\]/)?.[1]);
    assert.ok(Number.isSafeInteger(firstSeq));
    const nextThreadPage = textOf(
      await client.callTool({
        name: 'read_thread',
        arguments: { taskId: mine.id, limit: 1, since: markerEvent.seq - 1 },
      }),
    );
    assert.match(nextThreadPage, /pagination marker/);
  });

  it('Worker cannot widen list_tasks to the whole workspace', async () => {
    const other = await env.createAgent({ name: 'w2' });
    const theirs = await env.taskService.delegate({
      title: 'another worker task',
      spec: 's',
      assignee: other.id,
      delegatedBy: 'human',
    });
    const client = await connect();

    const result = await client.callTool({
      name: 'list_tasks',
      arguments: { scope: 'all' },
    });

    assert.equal(result.isError, true, textOf(result));
    assert.doesNotMatch(textOf(result), new RegExp(theirs.id));
  });

  it('Worker cannot read a task thread whose collaboration space never included them', async () => {
    const other = await env.createAgent({ name: 'w2' });
    const theirs = await env.taskService.delegate({
      title: 'private task',
      spec: 's',
      assignee: other.id,
      delegatedBy: 'human',
    });
    const client = await connect();

    const result = await client.callTool({
      name: 'read_thread',
      arguments: { taskId: theirs.id },
    });

    assert.equal(result.isError, true, textOf(result));
    assert.match(textOf(result), /unauthorized|协作空间|成员/);
  });

  it('A former task-space member can still read the frozen history after reassignment', async () => {
    const task = await delegate();
    const replacement = await env.createAgent({ name: 'w2' });
    await env.taskService.reassign({
      taskId: task.id,
      assignee: replacement.id,
      actor: 'human',
    });
    const client = await connect();

    const result = await client.callTool({
      name: 'read_thread',
      arguments: { taskId: task.id },
    });

    assert.equal(result.isError, undefined, textOf(result));
    assert.match(textOf(result), /task\.lifecycle\.created/);
  });

  it('Worker cannot read a conversation whose collaboration space never included them', async () => {
    const other = await env.createAgent({ name: 'w2' });
    const { conversation } = await env.spaceService.createConversationSpace({
      title: 'private conversation',
      createdBy: 'human',
      members: [{ type: 'agent', id: other.id }],
    });
    const client = await connect();

    const result = await client.callTool({
      name: 'read_thread',
      arguments: { conversationId: conversation.id },
    });

    assert.equal(result.isError, true, textOf(result));
    assert.match(textOf(result), /协作空间|成员/);
  });

  it('A former conversation-space member retains read-only access to its history', async () => {
    const { conversation, space } = await env.spaceService.createConversationSpace({
      title: 'former conversation',
      createdBy: 'human',
      members: [{ type: 'agent', id: worker.id }],
    });
    await env.spaceService.removeMember({
      spaceRef: space.id,
      member: { type: 'agent', id: worker.id },
      actor: 'human',
    });
    const client = await connect();

    const result = await client.callTool({
      name: 'read_thread',
      arguments: { conversationId: conversation.id },
    });

    assert.equal(result.isError, undefined, textOf(result));
    assert.match(textOf(result), /space\.lifecycle\.created/);
  });

  it('An Agent retains history that it previously saw through a removed team identity', async () => {
    const team = 'query-history-team';
    env.writeTeam(team, {
      'team.yaml': [
        `name: ${team}`,
        'title: 查询历史团队',
        'members:',
        '  - name: reader',
        '    role: worker',
        '    vendor: claude-code',
        '',
      ].join('\n'),
      'prompts/reader.md': '# 历史读取者\n',
    });
    const instantiated = await env.teamService.instantiate({
      team,
      member: 'reader',
      cwd: env.tasksRoot,
    });
    const token = await env.agentStore.mcpTokenOf(instantiated.agent.id);
    const { conversation, space } = await env.spaceService.createConversationSpace({
      title: '曾向整个团队开放的会话',
      createdBy: 'human',
      members: [{ type: 'team', id: team }],
    });
    await env.spaceService.removeMember({
      spaceRef: space.id,
      member: { type: 'team', id: team },
      actor: 'human',
    });
    const client = await connect(token);

    const result = await client.callTool({
      name: 'read_thread',
      arguments: { conversationId: conversation.id },
    });

    assert.equal(result.isError, undefined, textOf(result));
    assert.match(textOf(result), /space\.lifecycle\.created/);
  });

  it('get_task 不给 taskId 时返回它当前那个任务，并带上需求正文与目录', async () => {
    const task = await delegate();
    const client = await connect();
    const result = await client.callTool({ name: 'get_task', arguments: {} });
    const text = textOf(result);
    assert.equal(result.isError, undefined);
    assert.match(text, new RegExp(task.id));
    assert.match(text, /给出 3 条结论/);
    assert.match(text, /assigned/);
  });

  it('ack_task 把状态迁到 in_progress，且这一步只有工具能做到', async () => {
    const task = await delegate();
    const client = await connect();
    const result = await client.callTool({ name: 'ack_task', arguments: { taskId: task.id } });
    assert.equal(result.isError, undefined);
    assert.equal((await env.taskService.get(task.id)).status, 'in_progress');
  });

  it('send_message 进任务线程，`watch task:<id>` 才看得见 Worker 在说什么', async () => {
    const task = await delegate();
    const client = await connect();
    await client.callTool({
      name: 'send_message',
      arguments: { text: '已读完需求，开始检索。' },
    });
    const thread = await env.eventLog.query({ taskId: task.id, types: [TASK_EVENT_TYPES.message] });
    assert.equal(thread.length, 1);
    assert.equal(thread[0]!.payload.text, '已读完需求，开始检索。');
    assert.equal(thread[0]!.agentId, worker.id);
  });

  /**
   * 21 号票：kind 三档走**真 MCP 协议**（zod schema + 工具 handler），不止是
   * 直接调 TaskService。这里补的是 mcp-tools.test.ts 之前没覆盖到的一层——
   * agent-messaging-e2e.test.ts 虽然也走真协议，但那边是真子进程，跑得慢，
   * 不适合逐个分支穷举；这里用假投递，跑得快，穷举参数校验与基本投递。
   */
  describe('send_message 的 kind（21 号票，真 MCP 协议）', () => {
    it('request 共处空间即可真投递唤醒，isError 应为 undefined', async () => {
      const peer = await env.createAgent({ name: 'w2' });
      await env.spaceService.createConversationSpace({
        title: 'w1 与 w2 的小队',
        createdBy: `agent:${worker.id}`,
        origin: 'agent',
        members: [{ type: 'agent', id: peer.id }],
      });
      const task = await delegate();
      const client = await connect();
      const result = await client.callTool({
        name: 'send_message',
        arguments: {
          taskId: task.id,
          kind: 'request',
          to: 'w2',
          requestType: 'question',
          text: '这段接口你之前写过吗？',
        },
      });
      assert.equal(result.isError, undefined, JSON.stringify(result));
      assert.equal(
        env.delivered.filter((d) => d.agentId === peer.id).length,
        1,
        '真投递应当经 AgentDispatcher.send 到达 w2',
      );
    });

    it('kind 给非法枚举值会被 zod schema 当场拒绝', async () => {
      const task = await delegate();
      const client = await connect();
      const result = await client.callTool({
        name: 'send_message',
        arguments: { taskId: task.id, text: 'x', kind: 'bogus' },
      });
      assert.equal(result.isError, true);
    });

    it('request 缺 requestType：内核报 invalid_request，不是静默当成 inform', async () => {
      const task = await delegate();
      const client = await connect();
      const result = await client.callTool({
        name: 'send_message',
        arguments: { taskId: task.id, text: 'x', kind: 'request', to: 'w1' },
      });
      assert.equal(result.isError, true);
      assert.match(textOf(result), /invalid_request/);
    });

    it('request 指向不共处任何空间的收件人：报错并给出指引，不静默不投', async () => {
      await env.createAgent({ name: 'w2' }); // 不与 w1 共处任何空间
      const task = await delegate();
      const client = await connect();
      const result = await client.callTool({
        name: 'send_message',
        arguments: { taskId: task.id, text: 'x', kind: 'request', requestType: 'question', to: 'w2' },
      });
      assert.equal(result.isError, true);
      assert.match(textOf(result), /经派单方|协作空间/);
    });
  });

  it('submit_task 前内核先校验 result.md，格式不对就拒绝并把正确写法告诉 Worker', async () => {
    const task = await delegate();
    const client = await connect();
    await client.callTool({ name: 'ack_task', arguments: {} });

    const result = await client.callTool({ name: 'submit_task', arguments: {} });
    assert.equal(result.isError, true);
    const text = textOf(result);
    assert.match(text, /状态：SUCCESS/);
    assert.match(text, /invalid_request/);
    assert.equal((await env.taskService.get(task.id)).status, 'in_progress');
  });

  it('result.md 写对之后 submit_task 通过，任务进入待验收', async () => {
    const task = await delegate();
    const client = await connect();
    await client.callTool({ name: 'ack_task', arguments: {} });
    fs.writeFileSync(
      taskDirLayout(task.dir).result,
      '状态：SUCCESS\n\n## 摘要\n\n三条结论已写进 deliverables/report.md。\n',
      'utf8',
    );

    const result = await client.callTool({ name: 'submit_task', arguments: {} });
    assert.equal(result.isError, undefined);
    const updated = await env.taskService.get(task.id);
    assert.equal(updated.status, 'submitted');
    assert.equal(updated.resultStatus, 'SUCCESS');
  });

  it('未 ack 就 submit 时报的是 invalid_transition，不是 result.md 的事', async () => {
    const task = await delegate();
    fs.writeFileSync(taskDirLayout(task.dir).result, '状态：SUCCESS\n\n干完了。', 'utf8');
    const client = await connect();
    const result = await client.callTool({ name: 'submit_task', arguments: {} });
    assert.equal(result.isError, true);
    assert.match(textOf(result), /invalid_transition/);
  });

  it('带同一个幂等键重复调用只生效一次（SPEC §10：全员幂等）', async () => {
    const task = await delegate();
    const client = await connect();
    await client.callTool({ name: 'ack_task', arguments: { idempotencyKey: 'k1' } });
    const again = await client.callTool({ name: 'ack_task', arguments: { idempotencyKey: 'k1' } });
    assert.equal(again.isError, undefined, `重复调用不该报错：${textOf(again)}`);

    const changes = await env.eventLog.query({
      taskId: task.id,
      types: [TASK_EVENT_TYPES.statusChanged],
    });
    assert.equal(changes.length, 1);
  });

  it('拿别人的任务 id 调工具会被挡住，不会串台', async () => {
    const other = await env.createAgent({ name: 'w2' });
    const task = await env.taskService.delegate({
      title: '别人的活',
      spec: 's',
      assignee: other.id,
      delegatedBy: 'human',
    });
    const client = await connect();
    const result = await client.callTool({ name: 'ack_task', arguments: { taskId: task.id } });
    assert.equal(result.isError, true);
    assert.match(textOf(result), /执行者不是你/);
  });

  it('token 不对连不上——工具面必须能认出调用方是谁', async () => {
    await assert.rejects(connect('不存在的token'));
  });

  it('没有可干的任务时 get_task 明确说清楚，而不是回一个空壳', async () => {
    const client = await connect();
    const result = await client.callTool({ name: 'get_task', arguments: {} });
    assert.equal(result.isError, true);
    assert.match(textOf(result), /没有.*任务/);
  });
});
