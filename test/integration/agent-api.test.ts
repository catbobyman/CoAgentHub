import { describe, it, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createTestDb, type TestDb } from '../helpers/db.js';
import { removeTempDir } from '../helpers/tmpdir.js';
import { EventLog } from '../../src/kernel/events/event-log.js';
import { createApiServer, type ApiServer } from '../../src/kernel/api/server.js';
import { AgentSupervisor } from '../../src/kernel/agents/supervisor.js';
import { createManagerService, type ManagerService } from '../../src/kernel/agents/manager.js';
import { createAdapterRegistry } from '../../src/kernel/adapters/registry.js';
import { TEST_AUTH, authFetch } from '../helpers/api-auth.js';
import { FakeVendorPoolGate } from '../helpers/quota-gate.js';

/**
 * `/api/agents` 的契约：字段命名（小驼峰）与严格校验。
 *
 * 与 01 号票的 api-strictness 同一条纪律，理由也一样：一个被静默忽略的过滤参数
 * 会让投影退化成全量返回，看起来一切正常却把别的对象的数据混进来。
 * Agent 这组端点尤其要紧——`state` 拼错就会把已停用的 Agent 也列出来派工。
 */

const ROOT = path.resolve(fileURLToPath(import.meta.url), '../../..');
const FAKE_CLI = path.join(ROOT, 'test', 'helpers', 'fake-claude-cli.mjs');

let harness: TestDb;
let server: ApiServer;
let supervisor: AgentSupervisor;
let managerService: ManagerService;
let base: string;
let workDir: string;
let scratchDir: string;

before(async () => {
  harness = await createTestDb();
  workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent-api-cwd-'));
  scratchDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent-api-scratch-'));

  const eventLog = new EventLog(harness.db);
  supervisor = new AgentSupervisor({
    pools: new FakeVendorPoolGate(),
    db: harness.db,
    eventLog,
    registry: createAdapterRegistry({
      scratchDir,
      claudeCode: {
        command: process.execPath,
        commandArgs: [FAKE_CLI],
        env: { ...process.env, COAGENT_FAKE_BEHAVIOR: '{}' },
      },
    }),
    settings: { maxResumeRetries: 1, resumeBackoffMs: 20 },
  });
  managerService = createManagerService({
    registry: supervisor,
    defaults: { name: 'manager', vendor: 'claude-code', cwd: workDir, model: null },
  });
  server = createApiServer({
    eventLog,
    version: '0.1.0-test',
    auth: TEST_AUTH,
    supervisor,
    managerService,
  });
  const { port } = await server.listen({ host: '127.0.0.1', port: 0 });
  base = `http://127.0.0.1:${port}`;
});

after(async () => {
  await supervisor?.stopAll().catch(() => undefined);
  await server?.close();
  await harness?.close();
  removeTempDir(workDir);
  removeTempDir(scratchDir);
});

beforeEach(async () => {
  await supervisor.stopAll().catch(() => undefined);
  await harness.db.query('TRUNCATE agents');
  await harness.db.query('TRUNCATE events RESTART IDENTITY');
});

const post = (path: string, body?: unknown) =>
  authFetch(`${base}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });

const json = async (res: Response | Promise<Response>): Promise<any> => (await res).json();

async function createAgent(name = 'w1', overrides: Record<string, unknown> = {}) {
  return post('/api/agents', { name, vendor: 'claude-code', cwd: workDir, ...overrides });
}

describe('/api/agents 写入端的严格校验', () => {
  it('创建成功返回 201 与小驼峰字段', async () => {
    const res = await createAgent();
    assert.equal(res.status, 201);
    const body: any = await res.json();
    assert.match(body.id, /^agt_/);
    assert.equal(body.sessionEstablished, false);
    assert.ok('resumeAttempts' in body, '字段名一律小驼峰');
    assert.ok(!('session_id' in body), '线上 JSON 不该出现下划线字段名');
  });

  it('下划线写法被拒并直接给出正确的小驼峰写法', async () => {
    const body = await json(
      post('/api/agents', { name: 'x', vendor: 'claude-code', cwd: workDir, team_id: 'tem_1' }),
    );
    assert.equal(body.error.code, 'invalid_request');
    assert.match(body.error.message, /teamId/);
  });

  it('未知字段被拒而不是静默忽略', async () => {
    const res = await createAgent('y', { sandbox: true });
    assert.equal(res.status, 400);
    const body: any = await res.json();
    assert.match(body.error.message, /未知字段.*sandbox/);
  });

  /**
   * 这条用例换过两次主角，现在**没有主角了**：codex 在 12 号票、kimi 在 14 号票
   * 相继落地，枚举里三家全都实现了，"未实现的厂商"这个场景不复存在
   * （老断言写的是 kimi → 400，而 14 号票落地后它返回的是无沙箱闸门的 412，
   * 于是自 14c3abb 起一直红着——测试自己的注释预言过要换，只是没人换）。
   *
   * 它守的那条路仍在：**建 Agent 绝不静默变成另一家**——用户以为在跑 Kimi Worker、
   * 实际在烧 Claude 的额度，是这一族里最坏的失败形态。所以断言改成 kimi 当前的
   * 真实归宿：撞上无沙箱闸门被显式拒绝（412），而不是悄悄建成一个别家的 Agent。
   * 枚举外的厂商由下一条用例守（gpt-cli → 400）。
   */
  it('建 Kimi 撞上无沙箱闸门被显式拒绝，而不是静默回退到 Claude Code', async () => {
    const res = await createAgent('z', { vendor: 'kimi' });
    assert.equal(res.status, 412, '默认档拒绝创建是前置条件不满足，不是参数错');
    const body: any = await res.json();
    assert.equal(body.error.code, 'precondition_failed');
    assert.match(body.error.message, /noSandbox/, '要指名改哪个配置项');
    assert.match(body.error.message, /claude-code/, '要给出换一家这条出路');

    const listed = await json(authFetch(`${base}/api/agents`));
    assert.deepEqual(
      (listed.agents ?? []).filter((a: any) => a.name === 'z'),
      [],
      '被拒绝就该一条记录都不留，更不该留下一个 vendor 被悄悄换成 claude-code 的 z',
    );
  });

  it('厂商值不在枚举里时报参数错误', async () => {
    const res = await createAgent('z2', { vendor: 'gpt-cli' });
    assert.equal(res.status, 400);
  });

  it('工作目录不存在时报前置依赖错误（会话按目录作用域）', async () => {
    const res = await createAgent('z3', { cwd: path.join(workDir, '并不存在') });
    assert.equal(res.status, 412);
    const body: any = await res.json();
    assert.match(body.error.message, /工作目录不存在/);
  });

  it('重名报 409 conflict', async () => {
    await createAgent('dup');
    const res = await createAgent('dup');
    assert.equal(res.status, 409);
    assert.equal(((await res.json()) as any).error.code, 'conflict');
  });
});

describe('/api/agents 查询端的严格校验', () => {
  it('未知查询参数被拒（拼错的过滤器会让投影退化成全量）', async () => {
    const res = await authFetch(`${base}/api/agents?status=active`);
    assert.equal(res.status, 400);
    const body: any = await res.json();
    assert.match(body.error.message, /未知字段.*status/);
  });

  it('state 取值不在枚举里时报错', async () => {
    const res = await authFetch(`${base}/api/agents?state=running`);
    assert.equal(res.status, 400);
  });

  it('按 state 过滤生效', async () => {
    await createAgent('a1');
    await createAgent('a2', { autoStart: false });
    const active = await json(authFetch(`${base}/api/agents?state=active`));
    const sleeping = await json(authFetch(`${base}/api/agents?state=sleeping`));
    assert.deepEqual(
      active.agents.map((a: any) => a.name),
      ['a1'],
    );
    assert.deepEqual(
      sleeping.agents.map((a: any) => a.name),
      ['a2'],
    );
  });

  it('找不到的 Agent 返回 404 与专用错误码 agent_not_found', async () => {
    const res = await authFetch(`${base}/api/agents/agt_nope`);
    assert.equal(res.status, 404);
    assert.equal(((await res.json()) as any).error.code, 'agent_not_found');
  });

  it('logs 是事件日志按 agentId 的投影，且沿用同一套查询参数校验', async () => {
    const created: any = await (await createAgent('logsub')).json();
    const bad = await authFetch(`${base}/api/agents/logsub/logs?agentId=${created.id}`);
    assert.equal(bad.status, 400, 'agentId 由路径决定，不该再从查询串接受');

    const body = await json(authFetch(`${base}/api/agents/logsub/logs?limit=10`));
    assert.equal(body.agentId, created.id);
    assert.ok(
      body.events.every((e: any) => e.agentId === created.id),
      '投影必须只含这个 Agent 的事件',
    );
  });
});

describe('/api/agents 消息端', () => {
  it('空消息被拒', async () => {
    await createAgent('m1');
    const res = await post('/api/agents/m1/messages', { text: '' });
    assert.equal(res.status, 400);
  });

  it('未知字段被拒', async () => {
    await createAgent('m2');
    const res = await post('/api/agents/m2/messages', { text: 'hi', priority: 'high' });
    assert.equal(res.status, 400);
    assert.match(((await res.json()) as any).error.message, /未知字段.*priority/);
  });

  it('投递成功返回 202', async () => {
    await createAgent('m3');
    const res = await post('/api/agents/m3/messages', { text: '你好' });
    assert.equal(res.status, 202);
    assert.equal(((await res.json()) as any).accepted, true);
  });

  it('无参端点也拒绝多余请求体字段', async () => {
    await createAgent('m4');
    const res = await post('/api/agents/m4/sleep', { force: true });
    assert.equal(res.status, 400);
    // 与其他端点同一句式：无参端点也走 zod strict，提示措辞全站一致
    assert.match(((await res.json()) as any).error.message, /未知字段.*force/);
  });
});

/**
 * Manager 是 Workspace 单例（SPEC §5）。
 *
 * 单例这件事必须在**每一个入口**上都成立，而不只是在那个"正规"的入口上：
 * `POST /api/manager` 与 `POST /api/agents {role:'manager'}` 是两条路，
 * 两条都得撞上同一堵墙，否则单例就只是一句注释。
 */
describe('/api/manager：Workspace 单例', () => {
  it('还没有 Manager 时报 not_found，并告诉人怎么建', async () => {
    const res = await authFetch(`${base}/api/manager`);
    assert.equal(res.status, 404);
    const body: any = await res.json();
    assert.equal(body.error.code, 'not_found');
    assert.match(body.error.message, /coagent manager init/);
  });

  it('POST 幂等：第一次 201 created:true，第二次 200 created:false', async () => {
    const first = await post('/api/manager', { autoStart: false });
    assert.equal(first.status, 201);
    const created: any = await first.json();
    assert.equal(created.created, true);
    assert.equal(created.role, 'manager');

    const second = await post('/api/manager', { autoStart: false });
    assert.equal(second.status, 200);
    const reused: any = await second.json();
    assert.equal(reused.created, false);
    assert.equal(reused.id, created.id);
  });

  it('绕道 /api/agents 也建不出第二个 Manager', async () => {
    await post('/api/manager', { autoStart: false });
    const res = await createAgent('manager-2', { role: 'manager', autoStart: false });
    assert.equal(res.status, 409);
    const body: any = await res.json();
    assert.equal(body.error.code, 'conflict');
    assert.match(body.error.message, /单例/);

    const listed: any = await json(authFetch(`${base}/api/agents`));
    assert.equal(listed.agents.filter((a: any) => a.role === 'manager').length, 1);
  });

  it('未知字段照样被拒（与其他端点同一条纪律）', async () => {
    const res = await post('/api/manager', { vendour: 'claude-code' });
    assert.equal(res.status, 400);
    assert.match(((await res.json()) as any).error.message, /未知字段.*vendour/);
  });
});

describe('停用 / 启用的 REST 面（SPEC §6 的 Disabled 态，票 010）', () => {
  it('disable 后消息被拒；enable 回到休眠，可再被消息唤醒', async () => {
    const created: any = await json(createAgent('w-disable', { autoStart: false }));

    const disabled: any = await json(post(`/api/agents/${created.id}/disable`, { reason: '在改它的目录' }));
    assert.equal(disabled.state, 'disabled');

    const rejected = await post(`/api/agents/${created.id}/messages`, { text: '在吗' });
    // 409 而不是 412（22 号票）：412 那一档在本项目里一路都指"环境里缺东西"
    // （Docker 没起、CLI 没装），而"这个 Agent 你自己停用了"是对象状态与操作冲突。
    assert.equal(rejected.status, 409, 'disabled 与 sleeping 的区别就是这一条：消息不唤醒它');
    assert.equal(((await rejected.json()) as any).error.code, 'conflict');

    const enabled: any = await json(post(`/api/agents/${created.id}/enable`));
    assert.equal(enabled.state, 'sleeping', '启用默认不拉进程 —— 启用与开始烧额度是两件事');
    assert.equal(enabled.pid, null);

    const accepted = await post(`/api/agents/${created.id}/messages`, { text: '现在呢' });
    assert.equal(accepted.status, 202);
  });

  it('enable --start 立刻拉起进程，响应里带 pid', async () => {
    const created: any = await json(createAgent('w-enable-start', { autoStart: false }));
    await post(`/api/agents/${created.id}/disable`);
    const enabled: any = await json(post(`/api/agents/${created.id}/enable`, { start: true }));
    assert.equal(enabled.state, 'active');
    assert.ok(typeof enabled.pid === 'number');
  });

  it('未知字段与未知查询参数照样被拒（与其他端点同一条纪律）', async () => {
    const created: any = await json(createAgent('w-strict', { autoStart: false }));
    const bad = await post(`/api/agents/${created.id}/disable`, { resaon: '拼错了' });
    assert.equal(bad.status, 400);
    assert.match(((await bad.json()) as any).error.message, /未知字段.*resaon/);

    // `role` 是本票新加的过滤维度，同样要严格
    const badQuery = await authFetch(`${base}/api/agents?roles=worker`);
    assert.equal(badQuery.status, 400);
  });

  it('列表按 role 过滤（Manager 派单前要找可用 Worker）', async () => {
    await json(createAgent('w-role-1', { autoStart: false }));
    await json(createAgent('m-role-1', { role: 'manager', autoStart: false }));
    const workers: any = await json(authFetch(`${base}/api/agents?role=worker`));
    assert.deepEqual(workers.agents.map((a: any) => a.name), ['w-role-1']);
  });

  it('Agent 记录带上消费游标与最近活动时刻（GUI 要显示"闲了多久"）', async () => {
    const created: any = await json(createAgent('w-fields', { autoStart: false }));
    assert.equal(created.deliveredSeq, 0);
    assert.ok(typeof created.lastActiveAt === 'string' && !Number.isNaN(Date.parse(created.lastActiveAt)));
  });
});
