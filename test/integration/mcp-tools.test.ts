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
    taskService: env.taskService,
    projectService: env.projectService,
    spaceService: env.spaceService,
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
