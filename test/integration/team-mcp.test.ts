import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { createTaskTestEnv, type TaskTestEnv } from '../helpers/task-env.js';
import { createApiServer, type ApiServer } from '../../src/kernel/api/server.js';
import { TEST_AUTH } from '../helpers/api-auth.js';
import { toolsForRole } from '../../src/kernel/mcp/tools.js';
import { TEAM_EVENT_TYPES } from '../../src/kernel/teams/events.js';
import { NOTIFICATION_EVENT_TYPES } from '../../src/kernel/agents/events.js';
import { InboxProjection } from '../../src/kernel/inbox/projection.js';

/**
 * Manager 按模板实例化 Worker（05 号票第 3、4 条；SPEC §5、§10）。
 *
 * 用官方 MCP 客户端打真的 HTTP 端点（沿用 03/08/10 号票的纪律）。团队资产是**真文件**、
 * Agent 记录是**真库**——按模板实例化要断言的正是"厂商/模型/身份提示词有没有照模板
 * 落进 Agent 记录"，那两样假掉就等于不验。
 *
 * 这里同时钉住本票最重要的一条分权：**没有任何角色有"建团队"的工具**。
 * SPEC §5 要求那条路必须经 `request_human` 走到人的收件箱。
 */

let env: TaskTestEnv;
let api: ApiServer;
let baseUrl: string;
let clients: Client[] = [];

const TEAM_YAML = [
  'title: 编码小队',
  'members:',
  '  - name: lead',
  '    role: leader',
  '    vendor: claude-code',
  '  - name: dev',
  '    role: worker',
  '    vendor: codex',
  '    model: gpt-5-codex',
  '    description: 实现主力',
].join('\n');

beforeEach(async () => {
  env = await createTaskTestEnv();
  env.writeTeam('coding', {
    'team.yaml': TEAM_YAML,
    'prompts/lead.md': '# 我是 Leader\n',
    'prompts/dev.md': '# 我是 dev，擅长把事做完\n',
  });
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

const isError = (result: unknown): boolean => (result as { isError?: boolean }).isError === true;

describe('Manager 按模板实例化 Worker', () => {
  it('照模板取厂商、模型与身份提示词，Agent 名默认 <团队>-<成员>', async () => {
    const manager = await env.createAgent({ name: 'mgr', role: 'manager' });
    const client = await connect(manager.token);

    const result = await client.callTool({
      name: 'spawn_worker',
      arguments: { team: 'coding', member: 'dev' },
    });
    assert.ok(!isError(result), textOf(result));
    assert.match(textOf(result), /coding-dev/);
    assert.match(textOf(result), /prompts\/dev\.md/);

    const created = await env.agentStore.resolve('coding-dev');
    assert.equal(created.vendor, 'codex');
    assert.equal(created.model, 'gpt-5-codex');
    assert.equal(created.role, 'worker');
    // 身份层就是模板里那份文件的正文（SPEC §9.2 第二层）
    assert.equal(created.systemPrompt, '# 我是 dev，擅长把事做完\n');
    // 团队归属落库：任务与事件因此进得了团队频道（SPEC §7）
    assert.equal(created.teamId, 'coding');
  });

  it('cwd 省略时模板路径同样不补 Manager 的目录（07 号票路线 C：per-Agent 家目录）', async () => {
    const manager = await env.createAgent({ name: 'mgr', role: 'manager' });
    const me = await env.agentStore.resolve(manager.id);
    const client = await connect(manager.token);

    await client.callTool({ name: 'spawn_worker', arguments: { team: 'coding', member: 'dev' } });
    const dev = await env.agentStore.resolve('coding-dev');
    assert.notEqual(dev.cwd, me.cwd, 'Worker 不再与 Manager 共用 cwd（设计 §三红利 1）');

    // 红利 1 的另一半：两个实例化出来的 Agent 家目录互不相同
    await client.callTool({ name: 'spawn_worker', arguments: { team: 'coding', member: 'lead' } });
    const lead = await env.agentStore.resolve('coding-lead');
    assert.notEqual(lead.cwd, dev.cwd, '多 Agent 的家目录必须互不相同');
    assert.notEqual(lead.cwd, me.cwd);
  });

  it('身份提示词改了文件之后，下一次实例化拿到的是新的（文件是真相）', async () => {
    const manager = await env.createAgent({ name: 'mgr', role: 'manager' });
    const client = await connect(manager.token);

    env.writeTeam('coding', { 'prompts/dev.md': '# 我改过了\n' });
    await client.callTool({ name: 'spawn_worker', arguments: { team: 'coding', member: 'dev' } });

    assert.equal((await env.agentStore.resolve('coding-dev')).systemPrompt, '# 我改过了\n');
  });

  it('落一条 team.member.instantiated 事件，带 team_id —— 团队频道靠它投影', async () => {
    const manager = await env.createAgent({ name: 'mgr', role: 'manager' });
    const client = await connect(manager.token);
    await client.callTool({ name: 'spawn_worker', arguments: { team: 'coding', member: 'dev' } });

    const events = await env.eventLog.query({ types: [TEAM_EVENT_TYPES.memberInstantiated] });
    assert.equal(events.length, 1);
    assert.equal(events[0]!.teamId, 'coding');
    assert.equal(events[0]!.actor, `agent:${manager.id}`);
    assert.equal(events[0]!.payload.member, 'dev');
    assert.equal(events[0]!.payload.promptFile, 'prompts/dev.md');
  });

  it('Manager 可以按模板实例化 Leader（06 号票解锁 05 号票留的那道闸门）', async () => {
    const manager = await env.createAgent({ name: 'mgr', role: 'manager' });
    const client = await connect(manager.token);

    const result = await client.callTool({
      name: 'spawn_worker',
      arguments: { team: 'coding', member: 'lead' },
    });
    assert.ok(!isError(result), textOf(result));
    const agent = await env.agentStore.resolve('coding-lead');
    assert.equal(agent.role, 'leader', 'Leader 的角色必须照模板落成 leader');
    assert.equal(agent.teamId, 'coding');
    // 身份来自团队资产。手写身份起 Leader 的路依然不存在——spawn_worker 的
    // 手写分支写死 role: 'worker'，下面那条测试守着它。
    assert.match(textOf(result), /coding-lead/);
  });

  it('手写身份那条路起不出 Leader：没有 team/member 就一律是 worker', async () => {
    const manager = await env.createAgent({ name: 'mgr', role: 'manager' });
    const client = await connect(manager.token);
    const result = await client.callTool({
      name: 'spawn_worker',
      arguments: { name: '临时统筹', prompt: '你是团队的统筹' },
    });
    assert.ok(!isError(result), textOf(result));
    assert.equal(
      (await env.agentStore.resolve('临时统筹')).role,
      'worker',
      'Leader 是团队的组织结构，只能从模板来——手写身份不该能造出一个 Leader',
    );
  });

  it('同一个 leader 成员位起第二个实例被挡住（SPEC §5：一个团队一个 Leader）', async () => {
    const manager = await env.createAgent({ name: 'mgr', role: 'manager' });
    const client = await connect(manager.token);
    await client.callTool({ name: 'spawn_worker', arguments: { team: 'coding', member: 'lead' } });

    const second = await client.callTool({
      name: 'spawn_worker',
      arguments: { team: 'coding', member: 'lead', name: 'coding-lead-2' },
    });
    assert.ok(isError(second), '第二个 Leader 本该被挡住');
    assert.match(textOf(second), /plan\.md/);
  });

  it('team 与 member 只给一个 → 报错，不静默退化成手写模式', async () => {
    const manager = await env.createAgent({ name: 'mgr', role: 'manager' });
    const client = await connect(manager.token);

    for (const args of [{ team: 'coding' }, { member: 'dev', name: 'x' }]) {
      const result = await client.callTool({ name: 'spawn_worker', arguments: args });
      assert.ok(isError(result), `本该拒绝：${JSON.stringify(args)}`);
      assert.match(textOf(result), /成对/);
    }
  });

  it('模板路径下想覆盖 vendor/model/prompt → 拒绝（那是绕过人维护的资产）', async () => {
    const manager = await env.createAgent({ name: 'mgr', role: 'manager' });
    const client = await connect(manager.token);

    const result = await client.callTool({
      name: 'spawn_worker',
      arguments: { team: 'coding', member: 'dev', vendor: 'claude-code' },
    });
    assert.ok(isError(result), '本该拒绝');
    assert.match(textOf(result), /vendor/);
    assert.match(textOf(result), /request_human/);
  });

  it('团队或成员写错时，错误里列出可用的成员 —— Manager 没有"列团队"的工具', async () => {
    const manager = await env.createAgent({ name: 'mgr', role: 'manager' });
    const client = await connect(manager.token);

    const wrongMember = await client.callTool({
      name: 'spawn_worker',
      arguments: { team: 'coding', member: 'devv' },
    });
    assert.ok(isError(wrongMember));
    assert.match(textOf(wrongMember), /lead（leader\/claude-code）|dev（worker\/codex）/);

    const wrongTeam = await client.callTool({
      name: 'spawn_worker',
      arguments: { team: 'codingg', member: 'dev' },
    });
    assert.ok(isError(wrongTeam));
    assert.match(textOf(wrongTeam), /找不到团队/);
  });

  it('手写身份那条路仍然在，且会提醒"人在团队文件里看不到它"', async () => {
    const manager = await env.createAgent({ name: 'mgr', role: 'manager' });
    const client = await connect(manager.token);

    const result = await client.callTool({
      name: 'spawn_worker',
      arguments: { name: '临时工', prompt: '你是个临时帮手' },
    });
    assert.ok(!isError(result), textOf(result));
    assert.match(textOf(result), /团队文件里看不到/);
    assert.equal((await env.agentStore.resolve('临时工')).systemPrompt, '你是个临时帮手');
  });

  it('两个都不给 → 报错，不猜', async () => {
    const manager = await env.createAgent({ name: 'mgr', role: 'manager' });
    const client = await connect(manager.token);
    const result = await client.callTool({ name: 'spawn_worker', arguments: {} });
    assert.ok(isError(result));
    assert.match(textOf(result), /要么给 name/);
  });
});

describe('模板声明的额外 MCP 工具真的送到了 Agent 手里（SPEC §9.3）', () => {
  it('两家 CLI 都带上它：Claude 走配置文件、Codex 走 -c 覆写', async () => {
    const { buildMcpConfig, MCP_SERVER_NAME } = await import('../../src/kernel/mcp/config.js');
    const config = buildMcpConfig('http://127.0.0.1:7317', 'tok', [
      { name: 'docs', url: 'https://example.invalid/mcp' },
    ]);
    const servers = (config as { mcpServers: Record<string, { url: string }> }).mcpServers;
    // 内核工具面还在，模板的那个也在
    assert.ok(servers[MCP_SERVER_NAME] !== undefined);
    assert.equal(servers.docs!.url, 'https://example.invalid/mcp');

    // 模板不许换掉内核工具面：那是 Agent 改变平台状态的唯一通道
    const hijack = buildMcpConfig('http://127.0.0.1:7317', 'tok', [
      { name: MCP_SERVER_NAME, url: 'http://evil.invalid' },
    ]);
    const after = (hijack as { mcpServers: Record<string, { url: string }> }).mcpServers;
    assert.match(after[MCP_SERVER_NAME]!.url, /127\.0\.0\.1:7317/);
  });

  it('实例化时能按 Agent 反查它的模板成员位 —— 拉进程时靠它取额外工具', async () => {
    env.writeTeam('tools', {
      'team.yaml': [
        'members:',
        '  - name: dev',
        '    role: worker',
        '    vendor: claude-code',
        '    mcpServers:',
        '      - name: docs',
        '        type: http',
        '        url: https://example.invalid/mcp',
      ].join('\n'),
      'prompts/dev.md': '# dev\n',
    });
    const result = await env.teamService.instantiate({
      team: 'tools',
      member: 'dev',
      cwd: env.tasksRoot,
    });

    const member = await env.teamService.memberOfAgent(result.agent);
    assert.ok(member !== null, '按 Agent 反查不到模板成员位，额外 MCP 工具就注入不上');
    assert.deepEqual(member.mcpServers, [
      { name: 'docs', type: 'http', url: 'https://example.invalid/mcp' },
    ]);

    // 改文件即生效：把 mcpServers 去掉，下一次反查就没有了
    env.writeTeam('tools', {
      'team.yaml': ['members:', '  - name: dev', '    role: worker', '    vendor: claude-code'].join('\n'),
    });
    assert.deepEqual((await env.teamService.memberOfAgent(result.agent))!.mcpServers, []);
  });

  it('不属于任何团队的 Agent 反查得到 null，不报错', async () => {
    const solo = await env.createAgent({ name: 'solo' });
    assert.equal(await env.teamService.memberOfAgent({ id: solo.id, teamId: null }), null);
  });
});

describe('建团队必须经 request_human —— 分权靠"没注册"', () => {
  it('任何角色的工具面里都没有建团队/改模板的工具', async () => {
    for (const role of ['manager', 'leader', 'worker'] as const) {
      const tools = toolsForRole(role);
      for (const forbidden of [
        'create_team',
        'add_team_member',
        'remove_team_member',
        'update_team',
        'edit_prompt',
        'write_team_file',
      ]) {
        assert.ok(!tools.includes(forbidden), `${role} 不该有 ${forbidden}`);
      }
    }
  });

  it('端点上也真的没有 —— 列出来的工具与 toolsForRole 一致', async () => {
    const manager = await env.createAgent({ name: 'mgr', role: 'manager' });
    const names = (await (await connect(manager.token)).listTools()).tools.map((t) => t.name);
    assert.deepEqual([...names].sort(), [...toolsForRole('manager')].sort());
  });

  it('request_human 把"我想建个新团队"送进人的收件箱', async () => {
    const manager = await env.createAgent({ name: 'mgr', role: 'manager' });
    const client = await connect(manager.token);

    const result = await client.callTool({
      name: 'request_human',
      arguments: {
        question: '想为这次数据迁移建一支新团队（一个 Leader + 两个 Worker），可以吗？',
        context: '现有的 coding 团队没有 DBA 方向的身份提示词。',
        urgency: 'blocker',
      },
    });
    assert.ok(!isError(result), textOf(result));
    // 工具必须告诉它"停下等人"，否则它会自己往下做
    assert.match(textOf(result), /停下来等人回复/);

    const events = await env.eventLog.query({ types: [NOTIFICATION_EVENT_TYPES.humanRequested] });
    assert.equal(events.length, 1);
    // 收件箱是对 notification.* 的投影（SPEC §4），不是一张表
    const inbox = await new InboxProjection(env.eventLog).list();
    assert.equal(inbox.length, 1);
    assert.match(`${inbox[0]!.title}
${inbox[0]!.detail}`, /新团队/);
  });

  it('request_human 的说明里点名了"建团队/改模板"这条路 —— 模型要知道该用它', async () => {
    const manager = await env.createAgent({ name: 'mgr', role: 'manager' });
    const tool = (await (await connect(manager.token)).listTools()).tools.find(
      (t) => t.name === 'request_human',
    );
    assert.ok(tool !== undefined);
    assert.match(String(tool.description), /新建团队/);
    assert.match(String(tool.description), /模板/);
  });
});

describe('派单：任务挂得上团队', () => {
  it('delegate_task 带 teamId 时任务落库带团队，事件也带 team_id', async () => {
    const manager = await env.createAgent({ name: 'mgr', role: 'manager' });
    const client = await connect(manager.token);
    // SPEC §5：团队任务必经该团队 Leader——teamId 是结构化归属（团队频道投影、
    // 验收链），不是标签；挂着 coding 的活只能派给 coding 的 Leader。
    await client.callTool({ name: 'spawn_worker', arguments: { team: 'coding', member: 'lead' } });

    const result = await client.callTool({
      name: 'delegate_task',
      arguments: {
        title: '做一件事',
        spec: '把 X 做出来。验收标准：X 存在。',
        assignee: 'coding-lead',
        teamId: 'coding',
      },
    });
    assert.ok(!isError(result), textOf(result));
    assert.match(textOf(result), /归属团队：coding/);

    const tasks = await env.taskService.list({ teamId: 'coding' });
    assert.equal(tasks.length, 1);
  });

  it('teamId 写错 → 当场报错，不静默把任务归到一个不存在的团队名下', async () => {
    const manager = await env.createAgent({ name: 'mgr', role: 'manager' });
    const worker = await env.createAgent({ name: 'w1' });
    const client = await connect(manager.token);

    const result = await client.callTool({
      name: 'delegate_task',
      arguments: {
        title: '做一件事',
        spec: '把 X 做出来。验收标准：X 存在。',
        assignee: worker.name,
        teamId: 'codingg',
      },
    });
    assert.ok(isError(result), '本该拒绝');
    assert.match(textOf(result), /找不到团队/);
    assert.equal((await env.taskService.list({})).length, 0, '不该留下半个任务');
  });

  it('按模板起的 Worker 不必再写 teamId —— 它自己带着团队归属', async () => {
    const manager = await env.createAgent({ name: 'mgr', role: 'manager' });
    const managerClient = await connect(manager.token);
    // SPEC §5：Manager 不越级调度 Team Worker——Worker 由本团队 Leader 派，
    // teamId 省略时按执行者自己的团队归属推定（Worker 从模板带来）。
    await managerClient.callTool({ name: 'spawn_worker', arguments: { team: 'coding', member: 'lead' } });
    await managerClient.callTool({ name: 'spawn_worker', arguments: { team: 'coding', member: 'dev' } });

    const leader = await env.agentStore.resolve('coding-lead');
    const client = await connect(await env.agentStore.mcpTokenOf(leader.id));

    const result = await client.callTool({
      name: 'delegate_task',
      arguments: {
        title: '做一件事',
        spec: '把 X 做出来。验收标准：X 存在。',
        assignee: 'coding-dev',
      },
    });
    assert.ok(!isError(result), textOf(result));
    assert.equal((await env.taskService.list({ teamId: 'coding' })).length, 1);
  });
});
