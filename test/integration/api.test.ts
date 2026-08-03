import { describe, it, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import WebSocket from 'ws';
import { createTestDb, type TestDb } from '../helpers/db.js';
import { EventLog } from '../../src/kernel/events/event-log.js';
import { createApiServer, type ApiServer } from '../../src/kernel/api/server.js';
import { AUTH_WS_OPTIONS, TEST_AUTH, authFetch } from '../helpers/api-auth.js';

let harness: TestDb;
let log: EventLog;
let server: ApiServer;
let base: string;
let wsUrl: string;
let stopRequested = 0;

before(async () => {
  harness = await createTestDb();
  log = new EventLog(harness.db);
  server = createApiServer({
    eventLog: log,
    version: '0.1.0-test',
    auth: TEST_AUTH,
    onStopRequest: async () => {
      stopRequested += 1;
    },
  });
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

/** fetch().json() 返回 unknown，测试里统一经此断言成 any，省掉满屏 as any。 */
const json = async (res: Response | Promise<Response>): Promise<any> => (await res).json();

/** 连上 WS 并订阅，resolve 时订阅已确认（避免竞态导致漏收事件）。 */
async function connectAndSubscribe(
  filter: Record<string, unknown> = {},
  since?: number,
): Promise<{ socket: WebSocket; messages: any[]; waitFor: (n: number) => Promise<any[]> }> {
  const socket = new WebSocket(wsUrl, AUTH_WS_OPTIONS);
  const messages: any[] = [];
  const waiters: { n: number; resolve: () => void }[] = [];

  socket.on('message', (raw) => {
    messages.push(JSON.parse(raw.toString()));
    for (const w of [...waiters]) {
      if (messages.length >= w.n) {
        waiters.splice(waiters.indexOf(w), 1);
        w.resolve();
      }
    }
  });

  await new Promise<void>((resolve, reject) => {
    socket.once('open', () => resolve());
    socket.once('error', reject);
  });

  const waitFor = (n: number): Promise<any[]> =>
    messages.length >= n
      ? Promise.resolve(messages)
      : new Promise<any[]>((resolve, reject) => {
          const timer = setTimeout(() => reject(new Error(`等待 ${n} 条 WS 消息超时，实收 ${messages.length}`)), 5000);
          waiters.push({
            n,
            resolve: () => {
              clearTimeout(timer);
              resolve(messages);
            },
          });
        });

  socket.send(JSON.stringify({ type: 'subscribe', id: 'sub1', filter, since }));
  await waitFor(1); // subscribed 确认
  assert.equal(messages[0].type, 'subscribed');
  return { socket, messages, waitFor };
}

describe('REST：健康与状态', () => {
  it('GET /api/health 返回 ok 与版本', async () => {
    // 刻意用**不带凭据**的裸 fetch：存活探测是显式豁免项（api/auth.ts 的
    // AUTH_EXEMPTIONS），CLI 的 probeDaemon 在还没有令牌时就要靠它
    const res = await fetch(`${base}/api/health`);
    assert.equal(res.status, 200);
    const body: any = await res.json();
    assert.equal(body.status, 'ok');
    assert.equal(body.version, '0.1.0-test');
    assert.equal(typeof body.uptimeSec, 'number');
  });

  it('GET /api/status 返回工作台摘要（coagent status 的数据源）', async () => {
    await log.append({ type: 'a' });
    const body = await json(authFetch(`${base}/api/status`));
    assert.equal(body.daemon.status, 'running');
    assert.equal(body.events.latestSeq, 1);
    assert.equal(typeof body.daemon.pid, 'number');
  });

  it('未知路由返回结构化 404，不是 HTML 报错页', async () => {
    const res = await authFetch(`${base}/api/nope`);
    assert.equal(res.status, 404);
    const body: any = await res.json();
    assert.equal(body.error.code, 'not_found');
    assert.equal(typeof body.error.message, 'string');
  });
});

describe('REST：事件追加与查询', () => {
  it('POST /api/events 追加事件，201 + 完整事件体', async () => {
    const res = await postEvent({
      type: 'agent.message',
      teamId: 'tem_core',
      taskId: 'tsk_042',
      payload: { text: '你好' },
    });
    assert.equal(res.status, 201);
    const event: any = await res.json();
    assert.match(event.id, /^evt_/);
    assert.equal(event.seq, 1);
    assert.equal(event.teamId, 'tem_core');
    assert.equal(event.taskId, 'tsk_042');
    assert.equal(event.projectId, null);
    assert.deepEqual(event.payload, { text: '你好' });
  });

  it('GET /api/events 按关联字段投影', async () => {
    await postEvent({ type: 'm', teamId: 'tem_a', projectId: 'prj_1' });
    await postEvent({ type: 'm', teamId: 'tem_a' });
    await postEvent({ type: 'm', teamId: 'tem_b', projectId: 'prj_1' });

    const byTeam = await json(authFetch(`${base}/api/events?teamId=tem_a`));
    assert.equal(byTeam.events.length, 2);
    const byProject = await json(authFetch(`${base}/api/events?projectId=prj_1`));
    assert.equal(byProject.events.length, 2);
    assert.equal(byProject.latestSeq, 3);
  });

  it('GET /api/events 支持 since 游标与 limit/order', async () => {
    for (let i = 0; i < 4; i++) await postEvent({ type: `e${i}` });
    const since = await json(authFetch(`${base}/api/events?since=2`));
    assert.deepEqual(since.events.map((e: any) => e.type), ['e2', 'e3']);
    const desc = await json(authFetch(`${base}/api/events?order=desc&limit=1`));
    assert.deepEqual(desc.events.map((e: any) => e.type), ['e3']);
  });

  it('缺 type 字段返回 400 invalid_request 并指出字段名', async () => {
    const res = await postEvent({ teamId: 'tem_a' });
    assert.equal(res.status, 400);
    const body: any = await res.json();
    assert.equal(body.error.code, 'invalid_request');
    assert.match(JSON.stringify(body), /type/);
  });

  it('非法 since 参数返回 400 而非静默当成 0', async () => {
    const res = await authFetch(`${base}/api/events?since=abc`);
    assert.equal(res.status, 400);
    assert.equal(((await res.json()) as any).error.code, 'invalid_request');
  });

  it('同类型已有事件时，新幂等键仍算新建（201），不被同类型旧事件干扰', async () => {
    await postEvent({ type: 'x', idempotencyKey: 'k-old' });
    const res = await postEvent({ type: 'x', idempotencyKey: 'k-new' });
    assert.equal(res.status, 201);
    const all = await json(authFetch(`${base}/api/events`));
    assert.equal(all.events.length, 2);
  });

  it('无幂等键的事件永远是 201 新建', async () => {
    assert.equal((await postEvent({ type: 'x' })).status, 201);
    assert.equal((await postEvent({ type: 'x' })).status, 201);
  });

  it('幂等键重复提交返回同一事件且只落一条', async () => {
    const first = await json(postEvent({ type: 'x', idempotencyKey: 'k1' }));
    const res2 = await postEvent({ type: 'x', idempotencyKey: 'k1' });
    const second: any = await res2.json();
    assert.equal(second.id, first.id);
    assert.equal(res2.status, 200, '幂等命中应是 200 而非 201');
    const all = await json(authFetch(`${base}/api/events`));
    assert.equal(all.events.length, 1);
  });
});

describe('WebSocket：实时订阅', () => {
  it('经 REST 追加的事件，WS 订阅端实时收到同一事件（01 票核心验收项）', async () => {
    const { socket, messages, waitFor } = await connectAndSubscribe();

    const posted = await json(postEvent({
      type: 'agent.message',
      teamId: 'tem_core',
      taskId: 'tsk_042',
      payload: { text: '限流已就位' },
    }));

    await waitFor(2);
    const pushed = messages[1];
    assert.equal(pushed.type, 'event');
    assert.equal(pushed.subscription, 'sub1');
    assert.deepEqual(pushed.event, posted, 'WS 推送的事件必须与 REST 返回的逐字段一致');
    socket.close();
  });

  it('订阅过滤器只推匹配的事件', async () => {
    const { socket, messages, waitFor } = await connectAndSubscribe({ taskId: 'tsk_1' });

    await postEvent({ type: 'm', taskId: 'tsk_2' });
    await postEvent({ type: 'm', taskId: 'tsk_1', payload: { keep: true } });
    await waitFor(2);

    assert.equal(messages.length, 2, '不匹配的事件不应推送');
    assert.deepEqual(messages[1].event.payload, { keep: true });
    socket.close();
  });

  it('since 游标补收断线期间错过的事件，再接实时流', async () => {
    const missed = await json(postEvent({ type: 'missed.1' }));
    await postEvent({ type: 'missed.2' });

    const { socket, messages, waitFor } = await connectAndSubscribe({}, missed.seq - 1);
    await waitFor(3); // subscribed + 2 条补收

    assert.deepEqual(messages.slice(1).map((m) => m.event.type), ['missed.1', 'missed.2']);

    await postEvent({ type: 'live.1' });
    await waitFor(4);
    assert.equal(messages[3].event.type, 'live.1');
    socket.close();
  });

  it('subscribed 确认里带 latestSeq，客户端可据此判断补收边界', async () => {
    await postEvent({ type: 'x' });
    const { socket, messages } = await connectAndSubscribe();
    assert.equal(messages[0].latestSeq, 1);
    socket.close();
  });

  it('过滤订阅的 latestSeq 是它自己能看到的最新 seq，不是全库值（否则补收进度永不归零）', async () => {
    const mine = await json(postEvent({ type: 'mine', taskId: 'tsk_1' }));
    // 别处又发生了一堆事——全库 seq 被推得很高，但这条订阅一条都收不到
    for (let i = 0; i < 3; i += 1) await postEvent({ type: 'noise', taskId: 'tsk_2' });
    const globalLatest = (await json(authFetch(`${base}/api/status`))).events.latestSeq;
    assert.ok(globalLatest > mine.seq, '前置：全库 seq 必须已经越过这条订阅的最后一条事件');

    const { socket, messages } = await connectAndSubscribe({ taskId: 'tsk_1' }, 0);
    // 客户端拿 latestSeq - deliveredSeq 当"还要补多少"：给全库值的话，这条订阅的
    // deliveredSeq 最多推到 mine.seq，差值恒为正，房间顶部就常驻一句「正在补收 N 条」。
    assert.equal(messages[0].latestSeq, mine.seq);
    socket.close();
  });

  it('多个订阅共存于一条连接，各自独立过滤', async () => {
    const { socket, messages, waitFor } = await connectAndSubscribe({ taskId: 'tsk_1' });
    socket.send(JSON.stringify({ type: 'subscribe', id: 'sub2', filter: { taskId: 'tsk_2' } }));
    await waitFor(2);

    await postEvent({ type: 'm', taskId: 'tsk_2' });
    await waitFor(3);
    assert.equal(messages[2].subscription, 'sub2');
    socket.close();
  });

  it('退订后不再收到事件', async () => {
    const { socket, messages, waitFor } = await connectAndSubscribe();
    socket.send(JSON.stringify({ type: 'unsubscribe', id: 'sub1' }));
    await waitFor(2);
    assert.equal(messages[1].type, 'unsubscribed');

    await postEvent({ type: 'ignored' });
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(messages.length, 2);
    socket.close();
  });

  it('畸形 WS 消息回结构化错误且不断开连接', async () => {
    const { socket, messages, waitFor } = await connectAndSubscribe();
    socket.send('这不是 json');
    await waitFor(2);
    assert.equal(messages[1].type, 'error');
    assert.equal(messages[1].error.code, 'invalid_request');
    assert.equal(socket.readyState, WebSocket.OPEN, '畸形消息不应导致断连');
    socket.close();
  });

  it('多个客户端都收到同一事件', async () => {
    const a = await connectAndSubscribe();
    const b = await connectAndSubscribe();
    await postEvent({ type: 'broadcast' });
    await Promise.all([a.waitFor(2), b.waitFor(2)]);
    assert.equal(a.messages[1].event.type, 'broadcast');
    assert.equal(b.messages[1].event.type, 'broadcast');
    a.socket.close();
    b.socket.close();
  });
});

describe('REST：守护进程控制', () => {
  it('POST /api/daemon/stop 触发优雅停机回调', async () => {
    const before = stopRequested;
    const res = await authFetch(`${base}/api/daemon/stop`, { method: 'POST' });
    assert.equal(res.status, 202);
    assert.equal(((await res.json()) as any).status, 'stopping');
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(stopRequested, before + 1);
  });
});
