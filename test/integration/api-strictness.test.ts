import { describe, it, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import WebSocket from 'ws';
import { createTestDb, type TestDb } from '../helpers/db.js';
import { EventLog } from '../../src/kernel/events/event-log.js';
import { createApiServer, type ApiServer } from '../../src/kernel/api/server.js';
import { AUTH_WS_OPTIONS, TEST_AUTH, authFetch } from '../helpers/api-auth.js';

/**
 * 未知字段与未知查询参数必须**报错**，不能静默忽略。
 *
 * 这条不是洁癖，是 SPEC §7 的正确性前提：核心机制是"消息只存一份，各视图按字段
 * 过滤投影"。一个被忽略的过滤参数会让投影退化成全量返回——在 GUI 上就等于项目
 * 视图里混进了别的项目的事件，而且不报错、看起来一切正常。写入侧同理：静默丢弃
 * 关联字段，事件是落库了，却投影不到任何视图里。
 *
 * 最容易踩的具体形态是下划线写法：SPEC 正文用 team_id / project_id 描述数据模型
 * （那是数据库列名），照搬到 JSON 上就会命中这里。
 */

let harness: TestDb;
let log: EventLog;
let server: ApiServer;
let base: string;
let wsUrl: string;

before(async () => {
  harness = await createTestDb();
  log = new EventLog(harness.db);
  server = createApiServer({ eventLog: log, version: '0.1.0-test', auth: TEST_AUTH });
  const { port } = await server.listen({ host: '127.0.0.1', port: 0 });
  base = `http://127.0.0.1:${port}`;
  wsUrl = `ws://127.0.0.1:${port}/ws`;
});

after(async () => {
  await server?.close();
  await harness?.close();
});

beforeEach(async () => {
  await harness.db.query('TRUNCATE events RESTART IDENTITY');
});

const postEvent = (body: unknown) =>
  authFetch(`${base}/api/events`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });

const json = async (res: Response | Promise<Response>): Promise<any> => (await res).json();

describe('写入端：未知字段必须被拒绝', () => {
  it('下划线写法的关联字段被拒，并直接告知正确的小驼峰写法', async () => {
    const res = await postEvent({
      type: 'smoke.test',
      team_id: 'team_smoke',
      project_id: 'prj_1',
    });

    assert.equal(res.status, 400, '静默丢弃关联字段会让事件投影不到任何视图');
    const body = await json(res);
    assert.equal(body.error.code, 'invalid_request');
    assert.match(body.error.message, /team_id/);
    assert.match(body.error.message, /teamId/, '要直接给出正确写法，而不是只说"不认识"');
  });

  it('完全无关的未知字段也被拒，不静默吞掉', async () => {
    const res = await postEvent({ type: 'smoke.junk', totally_bogus_field: 'xyz' });
    assert.equal(res.status, 400);
    const body = await json(res);
    assert.match(body.error.message, /totally_bogus_field/);
  });

  it('被拒的请求不落库', async () => {
    await postEvent({ type: 'smoke.test', team_id: 'team_smoke' });
    const events = await log.query({});
    assert.equal(events.length, 0, '校验失败的事件不该被写进日志');
  });

  it('正确的小驼峰写法照常工作（回归）', async () => {
    const res = await postEvent({
      type: 'smoke.test',
      teamId: 'team_smoke',
      projectId: 'prj_1',
      taskId: 'tsk_1',
      conversationId: 'cnv_1',
      agentId: 'agt_1',
      actor: 'human',
      payload: { text: '正常' },
      idempotencyKey: 'k1',
    });
    assert.equal(res.status, 201);
    const event = await json(res);
    assert.equal(event.teamId, 'team_smoke');
    assert.equal(event.projectId, 'prj_1');
  });
});

describe('读取端：未知查询参数必须被拒绝（否则投影退化成全量）', () => {
  beforeEach(async () => {
    await log.append({ type: 'a.b', teamId: 'tem_1', projectId: 'prj_1' });
    await log.append({ type: 'a.b', teamId: 'tem_1', projectId: 'prj_2' });
  });

  it('?project_id= 被拒，而不是把全部事件当成"无过滤"返回', async () => {
    const res = await authFetch(`${base}/api/events?project_id=prj_nonexistent`);
    assert.equal(
      res.status,
      400,
      '这是最危险的一种：拼错的过滤参数静默返回全量，在 GUI 上就是跨项目数据泄漏',
    );
    const body = await json(res);
    assert.equal(body.error.code, 'invalid_request');
    assert.match(body.error.message, /projectId/, '要给出正确写法');
  });

  it('任意未知查询参数同样被拒', async () => {
    const res = await authFetch(`${base}/api/events?bogus=1`);
    assert.equal(res.status, 400);
    assert.match((await json(res)).error.message, /bogus/);
  });

  it('正确的小驼峰过滤照常投影（回归）', async () => {
    const hit = await json(authFetch(`${base}/api/events?projectId=prj_1`));
    assert.equal(hit.events.length, 1);
    assert.equal(hit.events[0].projectId, 'prj_1');

    const miss = await json(authFetch(`${base}/api/events?projectId=prj_nonexistent`));
    assert.equal(miss.events.length, 0, '过滤不中就该是 0 条，不是全部');
  });
});

describe('WebSocket 订阅过滤器：同一类缺陷的实时侧', () => {
  /**
   * 实时侧的后果比 REST 更严重：一个拼错的过滤键若被忽略，订阅就从"只收本项目"
   * 变成"收全库"，而客户端毫不知情。16/17 号 GUI 票的三栏订阅全靠它。
   */
  it('订阅过滤器里的下划线键被拒，且连接不断开', async () => {
    const socket = new WebSocket(wsUrl, AUTH_WS_OPTIONS);
    const messages: any[] = [];
    await new Promise((resolve) => socket.on('open', resolve));
    socket.on('message', (raw) => messages.push(JSON.parse(raw.toString())));

    socket.send(JSON.stringify({ type: 'subscribe', id: 's1', filter: { project_id: 'prj_1' } }));
    await new Promise((r) => setTimeout(r, 300));

    const error = messages.find((m) => m.type === 'error');
    assert.ok(error, `未知过滤键应回错误，实得：${JSON.stringify(messages)}`);
    assert.equal(error.error.code, 'invalid_request');
    assert.match(error.error.message, /projectId/);
    assert.ok(
      !messages.some((m) => m.type === 'subscribed'),
      '不该在过滤器无效的情况下建立订阅',
    );
    assert.equal(socket.readyState, WebSocket.OPEN, '一次手滑不该让整条时间流掉线');

    socket.close();
  });

  it('正确的小驼峰过滤器照常订阅（回归）', async () => {
    const socket = new WebSocket(wsUrl, AUTH_WS_OPTIONS);
    const messages: any[] = [];
    await new Promise((resolve) => socket.on('open', resolve));
    socket.on('message', (raw) => messages.push(JSON.parse(raw.toString())));

    socket.send(JSON.stringify({ type: 'subscribe', id: 's1', filter: { projectId: 'prj_1' } }));
    await new Promise((r) => setTimeout(r, 300));

    assert.ok(messages.some((m) => m.type === 'subscribed'));
    assert.ok(!messages.some((m) => m.type === 'error'));
    socket.close();
  });
});
