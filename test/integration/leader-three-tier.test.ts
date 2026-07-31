import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { createTaskTestEnv, type TaskTestEnv } from '../helpers/task-env.js';
import { createApiServer, type ApiServer } from '../../src/kernel/api/server.js';
import { TEST_AUTH, authFetch } from '../helpers/api-auth.js';
import { taskDirLayout } from '../../src/kernel/tasks/directory.js';
import { TASK_EVENT_TYPES, CONVERSATION_EVENT_TYPES } from '../../src/kernel/tasks/events.js';
import type { TaskRecord } from '../../src/kernel/tasks/types.js';
import { WORKER_MCP_TOOLS } from '../../src/kernel/mcp/tools.js';

/**
 * Leader 层与三层验收链（06 号票；SPEC §5、§7、§8.5、§14）。
 *
 * ## 这里验的是什么
 *
 * 一个需求进来 → Manager 把整块活派给 Leader → Leader 拆两个子任务派两个 Worker
 * → 逐个验收 → 把团队总产出交回 Manager → Manager 总验收 → 人机频道收到报告。
 * 全程经**真的** MCP 工具面（官方 MCP 客户端打真 HTTP 端点）、真 DB、真任务目录、
 * 真状态机。被替换的只有"把消息投给 Agent"那一步（假投递），好断言每一跳到底
 * 投给了谁——三层最容易出的错恰恰是"某一跳没人接"，而它与"对面还没回"长得一样。
 *
 * **没有真实模型**：怎么拆、拆得对不对这类语义判断一概没被验证。
 * 那要一个登录过的 CLI（见 leader-e2e.test.ts 的门控部分）。
 */

let env: TaskTestEnv;
let api: ApiServer;
let baseUrl: string;
let clients: Client[] = [];

let manager: { id: string; name: string; token: string };
let leader: { id: string; name: string; token: string };
let dev1: { id: string; name: string; token: string };
let dev2: { id: string; name: string; token: string };

const TEAM = 'coagenthub-test-core';

const TEAM_YAML = [
  `name: ${TEAM}`,
  'title: 主力小队',
  'members:',
  '  - name: lead',
  '    role: leader',
  '    vendor: claude-code',
  '  - name: dev1',
  '    role: worker',
  '    vendor: claude-code',
  '  - name: dev2',
  '    role: worker',
  '    vendor: claude-code',
  '',
].join('\n');

async function tokenOf(id: string): Promise<string> {
  return env.agentStore.mcpTokenOf(id);
}

async function instantiateSingleMemberTeam(
  team: string,
  member: string,
  role: 'leader' | 'worker',
): Promise<{ id: string; name: string; token: string }> {
  env.writeTeam(team, {
    'team.yaml': [
      `name: ${team}`,
      `title: ${team}`,
      'members:',
      `  - name: ${member}`,
      `    role: ${role}`,
      '    vendor: claude-code',
      '',
    ].join('\n'),
    [`prompts/${member}.md`]: `# ${member}\n`,
  });
  const result = await env.teamService.instantiate({
    team,
    member,
    cwd: env.tasksRoot,
  });
  return {
    id: result.agent.id,
    name: result.agent.name,
    token: await tokenOf(result.agent.id),
  };
}

beforeEach(async () => {
  env = await createTaskTestEnv();
  api = createApiServer({
    auth: TEST_AUTH,
    eventLog: env.eventLog,
    version: 'test',
    taskService: env.taskService,
    projectService: env.projectService,
    spaceService: env.spaceService,
    teamService: env.teamService,
    lifecycle: env.lifecycle,
    agentStore: env.agentStore,
  });
  const address = await api.listen({ host: '127.0.0.1', port: 0 });
  baseUrl = `http://127.0.0.1:${address.port}`;

  env.writeTeam(TEAM, {
    'team.yaml': TEAM_YAML,
    'prompts/lead.md': '# 我是主力小队的 Leader\n',
    'prompts/dev1.md': '# 我是后端\n',
    'prompts/dev2.md': '# 我是前端\n',
  });

  manager = await env.createAgent({ name: 'manager', role: 'manager' });
  // 三个团队成员一律**按模板实例化**——这条路正是 05 号票留给 06 号票解锁的那道闸门
  const instantiated = [];
  for (const member of ['lead', 'dev1', 'dev2']) {
    const result = await env.teamService.instantiate({ team: TEAM, member, cwd: env.tasksRoot });
    instantiated.push({
      id: result.agent.id,
      name: result.agent.name,
      token: await tokenOf(result.agent.id),
    });
  }
  [leader, dev1, dev2] = instantiated as [typeof leader, typeof dev1, typeof dev2];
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

async function callOk(
  client: Client,
  name: string,
  args: Record<string, unknown>,
): Promise<string> {
  const result = await client.callTool({ name, arguments: args });
  assert.equal(result.isError, undefined, `${name} 本该成功：${textOf(result)}`);
  return textOf(result);
}

async function callFails(
  client: Client,
  name: string,
  args: Record<string, unknown>,
): Promise<string> {
  const result = await client.callTool({ name, arguments: args });
  assert.equal(result.isError, true, `${name} 本该失败，实得：${textOf(result)}`);
  return textOf(result);
}

function taskIdIn(text: string): string {
  const id = /(tsk_[A-Za-z0-9]+)/.exec(text)?.[1];
  assert.ok(id, `文本里没有任务 id：${text}`);
  return id;
}

/** 谁在这一刻收到了消息（假投递的记录）。 */
function deliveriesTo(agentId: string): Array<{ text: string; taskId: string | null }> {
  return env.delivered
    .filter((d) => d.agentId === agentId)
    .map((d) => ({ text: d.message.text, taskId: d.message.taskId ?? null }));
}

function writeResult(task: TaskRecord, status: string, summary: string): void {
  fs.writeFileSync(
    taskDirLayout(task.dir).result,
    `# 结果\n\n状态：${status}\n\n## 摘要\n\n${summary}\n`,
    'utf8',
  );
}

/** Worker 走完一轮：ack → 写 result.md → submit（全程经它自己的 MCP 工具面）。 */
async function workerCompletes(
  who: { id: string; token: string },
  taskId: string,
  summary: string,
): Promise<void> {
  const client = await connect(who.token);
  await callOk(client, 'ack_task', { taskId });
  writeResult(await env.taskService.get(taskId), 'SUCCESS', summary);
  await callOk(client, 'submit_task', { taskId });
}

// ---------------------------------------------------------------------------

describe('三层验收链：一个需求 → Leader 拆两个子任务 → 逐个验收 → Manager 总验收 → 汇报', () => {
  it('端到端跑通，每一跳都投到了正确的人手上', async () => {
    const managerClient = await connect(manager.token);
    const leaderClient = await connect(leader.token);

    // ---- 0. 人机频道：人提了一个需求，Manager 在这条会话里回话 ----
    const conversation = await env.taskService.createConversation({
      title: '给订单服务加限流',
      participants: ['human', `agent:${manager.id}`],
    });

    // ---- 1. Manager 把**整块活**派给 Leader（不是派给 Worker）----
    const teamTaskId = taskIdIn(
      await callOk(managerClient, 'delegate_task', {
        title: '给订单服务加限流',
        spec: '给订单服务加限流。验收标准：限流中间件可用，且有一份接入说明。',
        assignee: leader.name,
        conversationId: conversation.id,
      }),
    );
    const teamTask = await env.taskService.get(teamTaskId);
    assert.equal(teamTask.assigneeAgentId, leader.id, 'Manager 该把活派给 Leader');
    assert.equal(teamTask.teamId, TEAM, '任务要挂在团队上，团队频道才看得见');
    assert.equal(deliveriesTo(leader.id).length, 1, 'Leader 该收到派单消息');

    // ---- 2. Leader 接单、写 plan.md、拆两个子任务派两个 Worker ----
    await callOk(leaderClient, 'ack_task', { taskId: teamTaskId });
    // plan.md 归 Leader（SPEC §8.5）：它写在**自己那个**任务目录里
    const teamPlan = taskDirLayout(teamTask.dir).plan;
    fs.writeFileSync(
      teamPlan,
      [
        '# 执行计划',
        '',
        `- [~] node-1 限流中间件　assigned_to: ${dev1.name}`,
        `- [ ] node-2 接入说明　depends_on: node-1　assigned_to: ${dev2.name}`,
        '',
      ].join('\n'),
      'utf8',
    );

    const subOne = taskIdIn(
      await callOk(leaderClient, 'delegate_task', {
        title: '实现限流中间件',
        spec: '实现令牌桶限流中间件。验收标准：有单测，且能配置速率。',
        assignee: dev1.name,
      }),
    );
    const subTwo = taskIdIn(
      await callOk(leaderClient, 'delegate_task', {
        title: '写接入说明',
        spec: '写一份接入说明。验收标准：含配置项表格与一个示例。',
        assignee: dev2.name,
      }),
    );
    assert.notEqual(subOne, subTwo, '两个子任务必须是两个不同的任务');
    for (const [who, sub] of [
      [dev1, subOne],
      [dev2, subTwo],
    ] as const) {
      const record = await env.taskService.get(sub);
      assert.equal(record.delegatedBy, `agent:${leader.id}`, '子任务的派单方是 Leader');
      assert.equal(record.assigneeAgentId, who.id);
      assert.equal(record.teamId, TEAM, '子任务也要挂在同一个团队上');
      assert.equal(deliveriesTo(who.id).length, 1, `${who.name} 该收到派单消息`);
    }

    // ---- 3. 两个 Worker 各自完成并提交 → 验收请求都投给 Leader，不是 Manager ----
    await workerCompletes(dev1, subOne, '令牌桶中间件已实现，单测 6 条全过。');
    await workerCompletes(dev2, subTwo, '接入说明已写，含配置项表格与示例。');

    const reviewAsks = deliveriesTo(leader.id).filter((d) => d.text.startsWith('【待你验收】'));
    assert.equal(reviewAsks.length, 2, 'Leader 该收到两条验收请求');
    assert.deepEqual(
      reviewAsks.map((d) => d.taskId).sort(),
      [subOne, subTwo].sort(),
      '两条验收请求分别对应两个子任务',
    );
    assert.equal(
      deliveriesTo(manager.id).filter((d) => d.text.startsWith('【待你验收】')).length,
      0,
      'Worker 的产出不该越级投给 Manager 验收',
    );

    // ---- 4. Leader 逐个验收 ----
    for (const sub of [subOne, subTwo]) {
      await callOk(leaderClient, 'get_task', { taskId: sub });
      await callOk(leaderClient, 'accept_result', { taskId: sub, note: '对照 spec 核对无误。' });
      assert.equal((await env.taskService.get(sub)).status, 'completed');
    }

    // ---- 5. Leader 把团队总产出交回 Manager（这一步没有工具就走不通）----
    fs.writeFileSync(
      teamPlan,
      ['# 执行计划', '', '- [x] node-1 限流中间件', '- [x] node-2 接入说明', ''].join('\n'),
      'utf8',
    );
    writeResult(teamTask, 'SUCCESS', '两个子任务均已验收：中间件 + 接入说明。');
    await callOk(leaderClient, 'submit_task', { taskId: teamTaskId });

    const teamReview = deliveriesTo(manager.id).filter((d) => d.text.startsWith('【待你验收】'));
    assert.equal(teamReview.length, 1, 'Manager 该收到团队总产出的验收请求');
    assert.equal(teamReview[0]!.taskId, teamTaskId);

    // ---- 6. Manager 总验收 → 关单 → 人机频道收到最终报告的请求 ----
    await callOk(managerClient, 'accept_result', { taskId: teamTaskId, note: '团队产出达标。' });
    const closed = await env.taskService.get(teamTaskId);
    assert.equal(closed.status, 'completed');

    const conversationEvents = await env.eventLog.query({ conversationId: conversation.id });
    assert.ok(
      conversationEvents.some((e) => e.type === CONVERSATION_EVENT_TYPES.taskCompleted),
      '人机频道要能看出"这件事结束了"，即使 Manager 一句话都不说',
    );
    const report = deliveriesTo(manager.id).filter((d) => d.text.startsWith('【去汇报】'));
    assert.equal(report.length, 1, '内核该请 Manager 回人机频道汇报');

    // Manager 真的汇报了（这一步是模型行为，这里代它调工具，验的是通道通不通）
    await callOk(managerClient, 'send_message', {
      conversationId: conversation.id,
      text: '限流已上线：中间件 + 接入说明，两项均已验收。',
    });
    const finalEvents = await env.eventLog.query({ conversationId: conversation.id });
    assert.ok(
      finalEvents.some(
        (e) => e.type === CONVERSATION_EVENT_TYPES.message && /限流已上线/.test(String(e.payload.text)),
      ),
      '最终报告要落在人机频道上',
    );

    // ---- 7. 全程 Manager 没有直接指挥过任何 Team Worker ----
    for (const worker of [dev1, dev2]) {
      const fromManager = env.delivered.filter(
        (d) => d.agentId === worker.id && d.message.actor === `agent:${manager.id}`,
      );
      assert.equal(fromManager.length, 0, `Manager 越级给 ${worker.name} 发了消息`);
    }
  });
});

describe('Leader 打回重做：票面点名的动词，要走完整回路', () => {
  it('Leader request_revision → Worker 重新接单改完再交 → Leader 验收 → 交回 Manager', async () => {
    const managerClient = await connect(manager.token);
    const leaderClient = await connect(leader.token);
    const devClient = await connect(dev1.token);

    const teamTaskId = taskIdIn(
      await callOk(managerClient, 'delegate_task', {
        title: '团队总任务',
        spec: '做一件事。验收标准：结论满 3 条。',
        assignee: leader.name,
      }),
    );
    await callOk(leaderClient, 'ack_task', { taskId: teamTaskId });
    const subOne = taskIdIn(
      await callOk(leaderClient, 'delegate_task', {
        title: '子任务一',
        spec: '给出 3 条结论。验收标准：结论满 3 条且各有依据。',
        assignee: dev1.name,
      }),
    );

    // ---- 第一轮：Worker 交了一份不达标的 ----
    await callOk(devClient, 'ack_task', { taskId: subOne });
    writeResult(await env.taskService.get(subOne), 'SUCCESS', '只给出了 2 条结论。');
    await callOk(devClient, 'submit_task', { taskId: subOne });
    assert.equal((await env.taskService.get(subOne)).status, 'submitted');

    // ---- Leader 打回。**这一步必须立刻回炉**，否则任务停在 revision 没人推 ----
    const before = deliveriesTo(dev1.id).length;
    const revised = await callOk(leaderClient, 'request_revision', {
      taskId: subOne,
      reason: 'spec.md 要求结论满 3 条，你只给了 2 条，请补齐第三条并写清依据。',
    });
    assert.match(revised, /第 1 次返工/);

    const afterRevision = await env.taskService.get(subOne);
    assert.equal(afterRevision.status, 'assigned', '打回之后要自动回炉重派，不是停在 revision');
    assert.equal(afterRevision.revisionCount, 1);
    // 意见要真的投给原 Worker——不投的话它永远不知道要改什么
    const revisionMsgs = deliveriesTo(dev1.id).slice(before);
    assert.equal(revisionMsgs.length, 1);
    assert.match(revisionMsgs[0]!.text, /【打回重做】/);
    assert.match(revisionMsgs[0]!.text, /结论满 3 条/);
    // Manager 全程不该被惊动：这是团队内部的一轮返工
    assert.equal(
      deliveriesTo(manager.id).filter((d) => d.text.startsWith('【待你验收】')).length,
      0,
      '团队内部的返工不该越级惊动 Manager',
    );

    // ---- 第二轮：Worker 重新接单、改完再交 → Leader 这次验收通过 ----
    await callOk(devClient, 'ack_task', { taskId: subOne });
    writeResult(await env.taskService.get(subOne), 'SUCCESS', '已补齐第三条结论，各条都带依据。');
    await callOk(devClient, 'submit_task', { taskId: subOne });
    await callOk(leaderClient, 'accept_result', { taskId: subOne, note: '三条都在，通过。' });
    assert.equal((await env.taskService.get(subOne)).status, 'completed');

    // ---- 返工过的团队产出照样交得回 Manager，链条没被打断 ----
    writeResult(await env.taskService.get(teamTaskId), 'SUCCESS', '子任务返工一轮后达标。');
    await callOk(leaderClient, 'submit_task', { taskId: teamTaskId });
    await callOk(managerClient, 'accept_result', { taskId: teamTaskId, note: '团队产出达标。' });
    assert.equal((await env.taskService.get(teamTaskId)).status, 'completed');
  });

  it('Worker 自评 REVISION_NEEDED 时，Leader 不被允许 accept（这道闸门对 Leader 同样成立）', async () => {
    const managerClient = await connect(manager.token);
    const leaderClient = await connect(leader.token);
    const devClient = await connect(dev1.token);

    const teamTaskId = taskIdIn(
      await callOk(managerClient, 'delegate_task', {
        title: '团队总任务',
        spec: 'X。验收标准：X。',
        assignee: leader.name,
      }),
    );
    await callOk(leaderClient, 'ack_task', { taskId: teamTaskId });
    const subOne = taskIdIn(
      await callOk(leaderClient, 'delegate_task', {
        title: '子任务一',
        spec: 'A。验收标准：A。',
        assignee: dev1.name,
      }),
    );
    await callOk(devClient, 'ack_task', { taskId: subOne });
    writeResult(await env.taskService.get(subOne), 'REVISION_NEEDED', '我自评没达标。');
    await callOk(devClient, 'submit_task', { taskId: subOne });

    const refused = await callFails(leaderClient, 'accept_result', { taskId: subOne });
    assert.match(refused, /REVISION_NEEDED/);
    assert.match(refused, /不算成功/);
    // 没有绕过的参数：force 只给人
    assert.doesNotMatch(refused, /force: true/);
    assert.equal((await env.taskService.get(subOne)).status, 'submitted', '闸门挡住时状态不该动');
  });
});

describe('一个需求进来时，Manager 手上的名单必须与"不越级"这条规矩一致', () => {
  it('`coagent do` 的澄清消息把 Leader 单独列出来，并说清队里的 Worker 要经它', async () => {
    const started = await env.taskService.startWork({ request: '给订单服务加限流' });
    assert.equal(started.routing.mode, 'manager');
    assert.equal(started.task, null, '澄清阶段不该有任务');

    const clarify = deliveriesTo(manager.id).find((d) => d.text.startsWith('【人机频道】'));
    assert.ok(clarify, 'Manager 该收到澄清消息');

    // 1. Leader 单独成段，并带着"整块活派给它"的说明
    assert.match(clarify.text, /当前可派的 Team Leader/);
    assert.match(clarify.text, new RegExp(leader.name));
    assert.match(clarify.text, /整块活派给 Leader/);

    // 2. 队里的两个 Worker 落在"请经它们的 Leader"那一段，不是"可直接派"那一段
    const managedLine = clarify.text
      .split('\n')
      .find((line) => line.includes('请经它们的 Leader'));
    assert.ok(managedLine, `名单里缺"请经 Leader"那一段：\n${clarify.text}`);
    for (const worker of [dev1, dev2]) {
      assert.ok(managedLine.includes(worker.name), `${worker.name} 该被标成"要经 Leader"`);
    }
    assert.doesNotMatch(clarify.text, /当前可直接派的 Worker/);

    // 3. 团队归属要写出来：光看名字，Manager 分不出"独立 Worker"与"某队的队员"
    assert.match(clarify.text, new RegExp(`团队 ${TEAM}`));
  });

  it('Leader 离线时仅独立 Worker 可直派，团队 Worker 提示先恢复或创建 Leader', async () => {
    const solo = await env.createAgent({ name: 'solo-worker', role: 'worker' });
    // 团队不因 Leader 暂时离线而退回两层结构；否则同一队的指挥链会随运行状态漂移。
    const record = await env.agentStore.require(leader.id);
    await env.agentStore.transitionState(record.id, [record.state], 'disabled');

    await env.taskService.startWork({ request: '随手一件小事' });
    const clarify = deliveriesTo(manager.id).find((d) => d.text.startsWith('【人机频道】'));
    assert.ok(clarify);
    assert.doesNotMatch(clarify.text, /当前可派的 Team Leader/, '停用的 Leader 不该出现在可派名单里');

    const directLine = clarify.text
      .split('\n')
      .find((line) => line.includes('当前可直接派的 Worker'));
    assert.ok(directLine);
    assert.ok(directLine.includes(solo.name), '独立 Worker 仍应允许 Manager 直派');
    for (const worker of [dev1, dev2]) {
      assert.ok(!directLine.includes(worker.name), `${worker.name} 是 Team Worker，不应出现在直派名单`);
    }

    const needsLeader = clarify.text
      .split('\n')
      .find((line) => line.includes('没有可用 Leader'));
    assert.ok(needsLeader, `缺少“先恢复或创建 Leader”的提示：\n${clarify.text}`);
    for (const worker of [dev1, dev2]) {
      assert.ok(needsLeader.includes(worker.name), `${worker.name} 应列在需 Leader 的团队 Worker 中`);
    }
    assert.match(clarify.text, /恢复|创建|实例化/);
  });
});

describe('团队频道：同一份消息按视图过滤投影（SPEC §7）', () => {
  it('三层的事件全带 team_id；按 team / task 两个维度投影出来的是同一批行的子集', async () => {
    const managerClient = await connect(manager.token);
    const leaderClient = await connect(leader.token);

    const teamTaskId = taskIdIn(
      await callOk(managerClient, 'delegate_task', {
        title: '团队总任务',
        spec: '拆两个子任务。验收标准：两个都验收通过。',
        assignee: leader.name,
      }),
    );
    await callOk(leaderClient, 'ack_task', { taskId: teamTaskId });
    const subOne = taskIdIn(
      await callOk(leaderClient, 'delegate_task', {
        title: '子任务一',
        spec: 'A。验收标准：A 做完。',
        assignee: dev1.name,
      }),
    );
    await callOk(leaderClient, 'send_message', {
      taskId: subOne,
      text: 'node-1 开始了',
    });

    const teamChannel = await env.eventLog.query({ teamId: TEAM, limit: 200 });
    const parentThread = await env.eventLog.query({ taskId: teamTaskId, limit: 200 });
    const subThread = await env.eventLog.query({ taskId: subOne, limit: 200 });

    assert.ok(teamChannel.length > 0, '团队频道不该是空的');
    // 下面几条断言拿的都是"一页"。先证明这一页没被截断，否则"某条事件不在里面"
    // 完全可能只是它落在了第 201 条上，而断言照样绿（本项目栽过四次）。
    for (const [label, page] of [
      ['团队频道', teamChannel],
      ['父任务线程', parentThread],
      ['子任务线程', subThread],
    ] as const) {
      assert.ok(page.length < 200, `${label}超过一页，下面的断言不可信（${page.length} 条）`);
    }
    for (const event of teamChannel) assert.equal(event.teamId, TEAM);

    // 投影是"同一条流的过滤"，不是另一份日志：两条任务线程上**任务域与会话域**的
    // 事件必须逐条（按 seq）出现在团队频道里，而且只存了一份。
    //
    // 例外是 `space.*` 那一族：24 号票把空间事件挂在它 subject 的关联字段上
    // （task_id / project_id / conversation_id），刻意没有挂 team_id——空间域
    // 不认识任务的团队归属。所以团队频道里看不到"任务线程空间开出来了"这类
    // 基础设施事件。它们在任务线程里仍然完整可见，人要追空间的事去 `watch task:` 即可。
    // 这是一处**已知的不完整**，不是静默失效；真要补，该由空间域自己决定怎么拿到
    // 团队归属（见本票收尾回报）。
    const teamSeqs = new Set(teamChannel.map((e) => e.seq));
    const missing = [...parentThread, ...subThread]
      .filter((event) => !event.type.startsWith('space.'))
      .filter((event) => !teamSeqs.has(event.seq));
    assert.deepEqual(
      missing.map((e) => `${e.seq}:${e.type}`),
      [],
      '任务线程里的任务域/会话域事件必须全部出现在团队频道里',
    );
    // 空间事件确实在任务线程里（不是丢了，是没挂 team_id）
    assert.ok(
      subThread.some((e) => e.type.startsWith('space.')),
      '空间事件该挂在任务线程上',
    );
    assert.equal(
      new Set(teamChannel.map((e) => e.id)).size,
      teamChannel.length,
      '团队频道里出现了重复事件——消息被存了不止一份',
    );

    // 反过来：任务线程是团队频道的**真子集**，团队频道还含着别的任务
    assert.ok(
      teamChannel.length > parentThread.length,
      '团队频道该同时含着父任务与子任务的事件',
    );
    for (const event of subThread) assert.equal(event.taskId, subOne);

    // 那条进度消息只存了一份，两个视图看到的是同一行
    const inTeam = teamChannel.filter(
      (e) => e.type === TASK_EVENT_TYPES.message && /node-1 开始了/.test(String(e.payload.text)),
    );
    const inThread = subThread.filter(
      (e) => e.type === TASK_EVENT_TYPES.message && /node-1 开始了/.test(String(e.payload.text)),
    );
    assert.equal(inTeam.length, 1);
    assert.equal(inThread.length, 1);
    assert.equal(inTeam[0]!.id, inThread[0]!.id, '两个视图看到的必须是同一条事件');
  });

  it('REST 的 /api/events?teamId= 与内核直查同源（GUI 与 CLI 订的是同一条流）', async () => {
    const managerClient = await connect(manager.token);
    await callOk(managerClient, 'delegate_task', {
      title: '团队总任务',
      spec: 'X。验收标准：X。',
      assignee: leader.name,
    });

    const response = await authFetch(`${baseUrl}/api/events?teamId=${TEAM}`);
    assert.equal(response.status, 200);
    const body = (await response.json()) as { events: Array<{ id: string; teamId: string }> };
    const direct = await env.eventLog.query({ teamId: TEAM });
    assert.deepEqual(
      body.events.map((e) => e.id),
      direct.map((e) => e.id),
    );
    for (const event of body.events) assert.equal(event.teamId, TEAM);
  });
});

describe('不越级（SPEC §5）：机制形态就是 21 号票的 kind 三档', () => {
  it('Manager cannot attach an explicitly team-owned task to an independent Leader', async () => {
    const independentLeader = await env.createAgent({
      name: 'independent-leader',
      role: 'leader',
    });
    const managerClient = await connect(manager.token);
    const before = await env.taskService.list();

    const result = await callFails(managerClient, 'delegate_task', {
      title: '独立 Leader 不能冒充团队 Leader',
      spec: '显式归属团队的任务必须交给该团队的 Leader。',
      assignee: independentLeader.name,
      teamId: TEAM,
    });

    assert.match(result, /团队归属|执行者|teamId/);
    assert.equal((await env.taskService.list()).length, before.length, '拒绝后不应留下任务');
  });

  it('Manager cannot use an independent Worker to bypass a requested team Leader', async () => {
    const independent = await env.createAgent({ name: 'independent-worker' });
    const managerClient = await connect(manager.token);
    const before = await env.taskService.list();

    const result = await callFails(managerClient, 'delegate_task', {
      title: '不能借独立 Worker 绕过团队链',
      spec: '显式归属团队的工作必须先交给该团队 Leader。',
      assignee: independent.name,
      teamId: TEAM,
    });

    assert.match(result, /Leader|团队|越级/);
    assert.equal((await env.taskService.list()).length, before.length, '拒绝后不应留下任务');
  });

  it('Manager cannot delegate directly to a Team Worker while that team has an active Leader', async () => {
    const managerClient = await connect(manager.token);
    const before = await env.taskService.list();

    const result = await callFails(managerClient, 'delegate_task', {
      title: '越级子任务',
      spec: '应由 Leader 拆分并派发。',
      assignee: dev1.name,
    });

    assert.match(result, /Leader|越级|团队/);
    assert.equal((await env.taskService.list()).length, before.length, '拒绝后不应留下任务');
  });

  it('Manager cannot attach a task for a Leader to another team', async () => {
    const otherTeam = 'coagenthub-test-wrong-leader-team';
    await instantiateSingleMemberTeam(otherTeam, 'dev', 'worker');
    const managerClient = await connect(manager.token);
    const before = await env.taskService.list();

    const result = await callFails(managerClient, 'delegate_task', {
      title: '伪装成其他团队的总任务',
      spec: '团队任务必须跟执行它的 Leader 归属一致。',
      assignee: leader.name,
      teamId: otherTeam,
    });

    assert.match(result, /团队归属|执行者|teamId/);
    assert.equal((await env.taskService.list()).length, before.length, '拒绝后不应留下任务');
  });

  it('Leader cannot delegate a task to a Worker from another team', async () => {
    const outsider = await instantiateSingleMemberTeam('coagenthub-test-other', 'dev', 'worker');
    const leaderClient = await connect(leader.token);
    const before = await env.taskService.list();

    const result = await callFails(leaderClient, 'delegate_task', {
      title: '跨团队子任务',
      spec: '只能由对方团队自己的 Leader 派发。',
      assignee: outsider.name,
    });

    assert.match(result, /本团队 Worker|指挥范围/);
    assert.equal((await env.taskService.list()).length, before.length, '拒绝后不应留下任务');
  });

  it('Leader cannot attach a task for its own Worker to another team', async () => {
    const otherTeam = 'coagenthub-test-wrong-task-team';
    await instantiateSingleMemberTeam(otherTeam, 'dev', 'worker');
    const leaderClient = await connect(leader.token);
    const before = await env.taskService.list();

    const result = await callFails(leaderClient, 'delegate_task', {
      title: '伪装成跨团队归属的子任务',
      spec: '执行者虽然在本团队，任务也必须归属本团队。',
      assignee: dev1.name,
      teamId: otherTeam,
    });

    assert.match(result, /团队归属|本团队|teamId/);
    assert.equal((await env.taskService.list()).length, before.length, '拒绝后不应留下任务');
  });

  it('Leader cannot delegate a task to another Leader', async () => {
    const otherLeader = await instantiateSingleMemberTeam(
      'coagenthub-test-other-lead',
      'lead',
      'leader',
    );
    const leaderClient = await connect(leader.token);

    const result = await callFails(leaderClient, 'delegate_task', {
      title: '横向转派',
      spec: 'Leader 之间不能互相派单。',
      assignee: otherLeader.name,
    });

    assert.match(result, /本团队 Worker|指挥范围/);
  });

  it('Manager still cannot delegate a Team Worker when that team has no usable Leader', async () => {
    const record = await env.agentStore.require(leader.id);
    await env.agentStore.transitionState(record.id, [record.state], 'disabled');
    const managerClient = await connect(manager.token);
    const before = await env.taskService.list();

    const result = await callFails(managerClient, 'delegate_task', {
      title: '无 Leader 时仍不可越级',
      spec: '团队 Worker 仍必须经 Leader 层派发。',
      assignee: dev1.name,
    });

    assert.match(result, /Team Worker|团队 Worker|Leader|越级/);
    assert.equal((await env.taskService.list()).length, before.length, '拒绝后不应留下任务');
  });

  it('Manager cannot delegate a Team Worker from a team that has no Leader record', async () => {
    const workerOnly = await instantiateSingleMemberTeam(
      'coagenthub-test-worker-only',
      'dev',
      'worker',
    );
    const managerClient = await connect(manager.token);

    const result = await callFails(managerClient, 'delegate_task', {
      title: '无 Leader 团队仍不可越级',
      spec: '团队 Worker 必须经 Leader 层派发。',
      assignee: workerOnly.name,
    });

    assert.match(result, /团队.*Worker|Leader|越级/);
  });

  it('Human REST direct routing can assign a Team Worker regardless of the Agent hierarchy', async () => {
    const response = await authFetch(`${baseUrl}/api/work`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        request: '人工直接处理这项紧急工作',
        agent: dev1.name,
        direct: true,
      }),
    });

    assert.equal(response.status, 201);
    const body = (await response.json()) as { task: TaskRecord | null };
    assert.equal(body.task?.assigneeAgentId, dev1.id);
    assert.equal(body.task?.delegatedBy, 'human');
  });

  it('Leader 在**自己那条**任务线程上 escalate → 投给 Manager', async () => {
    const managerClient = await connect(manager.token);
    const leaderClient = await connect(leader.token);
    const teamTaskId = taskIdIn(
      await callOk(managerClient, 'delegate_task', {
        title: '团队总任务',
        spec: 'X。验收标准：X。',
        assignee: leader.name,
      }),
    );
    await callOk(leaderClient, 'ack_task', { taskId: teamTaskId });

    const before = deliveriesTo(manager.id).length;
    const text = await callOk(leaderClient, 'send_message', {
      taskId: teamTaskId,
      kind: 'escalate',
      reason: 'blocked',
      text: '队里缺一个懂 Redis 的人手，我没有起进程的工具。',
    });
    assert.match(text, /已投递给 manager/);
    const escalations = deliveriesTo(manager.id).slice(before);
    assert.equal(escalations.length, 1);
    assert.match(escalations[0]!.text, /【escalate/);
    assert.equal(escalations[0]!.taskId, teamTaskId);
  });

  it('Leader 在**自己派出去的**子任务上 escalate → 转人，并告诉它正确动作', async () => {
    const managerClient = await connect(manager.token);
    const leaderClient = await connect(leader.token);
    const teamTaskId = taskIdIn(
      await callOk(managerClient, 'delegate_task', {
        title: '团队总任务',
        spec: 'X。验收标准：X。',
        assignee: leader.name,
      }),
    );
    await callOk(leaderClient, 'ack_task', { taskId: teamTaskId });
    const subOne = taskIdIn(
      await callOk(leaderClient, 'delegate_task', {
        title: '子任务一',
        spec: 'A。验收标准：A。',
        assignee: dev1.name,
      }),
    );

    const before = deliveriesTo(manager.id).length;
    const text = await callOk(leaderClient, 'send_message', {
      taskId: subOne,
      kind: 'escalate',
      reason: 'conflict',
      text: '这个子任务我自己也拿不准。',
    });
    // 这条线程的派单方就是 Leader 自己，没有更上一级可去 → 转人
    assert.match(text, /转人/);
    assert.equal(
      deliveriesTo(manager.id).length,
      before,
      'escalate 不该跨线程投进 Manager 手上另一个任务的会话',
    );
    // 而且要告诉它正确动作是什么，否则它只会原地再试一次
    const undelivered = await env.eventLog.query({
      taskId: subOne,
      types: [TASK_EVENT_TYPES.messageUndelivered],
    });
    assert.equal(undelivered.length, 1);
    assert.match(String(undelivered[0]!.payload.detail), /派给你的那条任务线程/);
  });

  it('Leader 没有 Manager 专属组：要人手只能说给 Manager 听', async () => {
    const leaderClient = await connect(leader.token);
    const names = (await leaderClient.listTools()).tools.map((t) => t.name);
    for (const exclusive of ['spawn_worker', 'sleep_agent', 'wake_agent', 'list_agents', 'request_human']) {
      assert.ok(!names.includes(exclusive), `Leader 不该看到 ${exclusive}`);
    }
    // 分权靠"没注册"：调它拿到的是 MCP 协议层的"这个工具不存在"，
    // 不是内核的一句"你无权"——后者会让模型以为再试一次或换个说法就能过。
    const attempt = await leaderClient.callTool({
      name: 'spawn_worker',
      arguments: { name: 'x' },
    });
    assert.equal(attempt.isError, true);
    assert.match(textOf(attempt), /spawn_worker/);
    assert.doesNotMatch(textOf(attempt), /无权|权限不足/);
  });

  it('Worker 那一层不受影响：仍然看不到任何派单方工具', async () => {
    const names = (await (await connect(dev1.token)).listTools()).tools.map((t) => t.name).sort();
    assert.deepEqual(names, [...WORKER_MCP_TOOLS].sort() as string[]);
  });
});

describe('防循环三段式在三层下的行为（21 号票的 chain_peer_key）', () => {
  it('Leader 同时跟 Manager 和两个 Worker 说话，三条链的链深互不污染', async () => {
    const managerClient = await connect(manager.token);
    const leaderClient = await connect(leader.token);

    const teamTaskId = taskIdIn(
      await callOk(managerClient, 'delegate_task', {
        title: '团队总任务',
        spec: 'X。验收标准：X。',
        assignee: leader.name,
      }),
    );
    await callOk(leaderClient, 'ack_task', { taskId: teamTaskId });
    const subOne = taskIdIn(
      await callOk(leaderClient, 'delegate_task', {
        title: '子任务一',
        spec: 'A。验收标准：A。',
        assignee: dev1.name,
      }),
    );
    const subTwo = taskIdIn(
      await callOk(leaderClient, 'delegate_task', {
        title: '子任务二',
        spec: 'B。验收标准：B。',
        assignee: dev2.name,
      }),
    );

    const send = async (
      taskId: string,
      to: string | null,
      text: string,
    ): Promise<{ chainDepth?: number; noProgressCount?: number }> => {
      const { delivery } = await env.taskService.postTaskMessage({
        taskId,
        text,
        actor: `agent:${leader.id}`,
        agentId: leader.id,
        ...(to === null
          ? { kind: 'escalate' as const, reason: 'risk' as const }
          : { kind: 'request' as const, to, requestType: 'question' as const }),
      });
      assert.ok(delivery.attempted && delivery.delivered, `本该投出去：${JSON.stringify(delivery)}`);
      return delivery;
    };

    // Leader ↔ Manager 在父任务线程上来回三次
    assert.equal((await send(teamTaskId, null, 'a1')).chainDepth, 1);
    assert.equal((await send(teamTaskId, null, 'a2')).chainDepth, 2);
    assert.equal((await send(teamTaskId, null, 'a3')).chainDepth, 3);

    // 与 dev1、dev2 的对话各在自己的子任务线程上，从 1 开始——
    // 三条链落在三个任务上，计数器天然隔离
    assert.equal((await send(subOne, dev1.name, 'b1')).chainDepth, 1);
    assert.equal((await send(subOne, dev1.name, 'b2')).chainDepth, 2);
    assert.equal((await send(subTwo, dev2.name, 'c1')).chainDepth, 1);

    // 回头再跟 Manager 说一句：父任务那条链**接着** 3 往下走，没有被 b/c 打断
    assert.equal((await send(teamTaskId, null, 'a4')).chainDepth, 4);
    assert.equal((await send(subTwo, dev2.name, 'c2')).chainDepth, 2);

    // 同一条线程上换对话对象：链深按对端重算（27b34d2 修的就是这一条）。
    // dev1 与 Leader 共处子任务一的空间，所以 Leader 能在父任务线程上 request 它。
    assert.equal((await send(teamTaskId, dev1.name, 'd1')).chainDepth, 1);
    assert.equal((await send(teamTaskId, dev1.name, 'd2')).chainDepth, 2);
    // 换回 Manager，链深也从 1 重算（不是接着之前的 4）
    assert.equal((await send(teamTaskId, null, 'a5')).chainDepth, 1);

    // 无进展预算按**任务整体**池化，与对端是谁无关：父任务上一共发了 7 条
    assert.equal((await send(teamTaskId, null, 'a6')).noProgressCount, 8);
    // 子任务二只发过 2 条，一点没被父任务那边的 8 条污染
    assert.equal((await send(subTwo, dev2.name, 'c3')).noProgressCount, 3);
  });
});

describe('两个执法点：一个团队一个 Leader（MCP 与 REST 说的是同一句话）', () => {
  it('第二个 Leader 在 spawn_worker 与 REST /instantiate 两处被同一句话挡住', async () => {
    // Leader 已经在 beforeEach 里按模板起过了，这里再起第二个
    const managerClient = await connect(manager.token);
    const viaMcp = await callFails(managerClient, 'spawn_worker', {
      team: TEAM,
      member: 'lead',
      name: `${TEAM}-lead-2`,
    });

    const response = await authFetch(`${baseUrl}/api/teams/${TEAM}/instantiate`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ member: 'lead', name: `${TEAM}-lead-3`, cwd: env.tasksRoot }),
    });
    assert.equal(response.status, 409);
    const viaRest = (await response.json()) as { error: { code: string; message: string } };

    // 两个执法点必须逐字说同一句话（t23 的教训：只对判据返回值断言的话，
    // 两侧的措辞会各自漂移，而人只会在其中一条路上读到有用的指引）。
    assert.equal(viaRest.error.code, 'conflict');
    assert.ok(
      viaMcp.includes(viaRest.error.message),
      `MCP 与 REST 的说法不一致：\nMCP: ${viaMcp}\nREST: ${viaRest.error.message}`,
    );
    assert.match(viaRest.error.message, /plan\.md/);
    assert.match(viaRest.error.message, /agent disable/);
  });
});
