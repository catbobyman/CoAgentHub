import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import WebSocket from 'ws';
import { createTaskTestEnv, type TaskTestEnv } from '../helpers/task-env.js';
import { TEST_AUTH, TEST_KERNEL_TOKEN } from '../helpers/api-auth.js';
import { createApiServer, type ApiServer } from '../../src/kernel/api/server.js';
import { GUI_SESSION_COOKIE, deriveGuiSessionToken } from '../../src/kernel/api/auth.js';

/**
 * GUI 会话 cookie 在**真的 HTTP/WS 面上**的行为（16 号票）。
 *
 * 判据本身由 test/unit/api-auth.test.ts 的判决表钉死；这里验的是 23 号票同款的
 * 那件事：两个执法点**真的把 Cookie/Host/Origin 喂给了判据**，而且喂的方式一致。
 * 浏览器的三条通道（取 HTML、XHR、WS）没有一条能带 Authorization 头，
 * cookie 是它们唯一的凭据载体——某个执法点忘了传 cookie 字段，症状就是
 * "GUI 在这条通道上永远 401"，或者反过来"这条通道对无凭据进程敞开"。
 */

let env: TaskTestEnv;
let api: ApiServer;
let baseUrl: string;
let wsUrl: string;

const VALID_COOKIE = `${GUI_SESSION_COOKIE}=${deriveGuiSessionToken(TEST_KERNEL_TOKEN)}`;
const WRONG_COOKIE = `${GUI_SESSION_COOKIE}=stale-or-forged-session-value`;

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
  wsUrl = `ws://127.0.0.1:${address.port}/ws`;
});

afterEach(async () => {
  await api?.close();
  await env?.close();
});

async function cookieCall(
  method: string,
  path: string,
  options: { cookie?: string; origin?: string } = {},
): Promise<{ status: number; body: any }> {
  const response = await fetch(`${baseUrl}${path}`, {
    method,
    headers: {
      ...(options.cookie === undefined ? {} : { cookie: options.cookie }),
      ...(options.origin === undefined ? {} : { origin: options.origin }),
    },
  });
  const text = await response.text();
  return { status: response.status, body: text === '' ? undefined : JSON.parse(text) };
}

/** 试着连一次 WS（凭据放在 Cookie 头里），回报握手结果。 */
function tryWs(
  headers: Record<string, string>,
): Promise<{ ok: boolean; status?: number; body?: any }> {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(wsUrl, { headers });
    const timer = setTimeout(() => {
      socket.terminate();
      reject(new Error('WS 握手既没成功也没被拒，超时'));
    }, 5000);
    socket.on('open', () => {
      clearTimeout(timer);
      socket.close();
      resolve({ ok: true });
    });
    socket.on('unexpected-response', (_req, res) => {
      clearTimeout(timer);
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => chunks.push(chunk));
      res.on('end', () => {
        let body: any;
        try {
          body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        } catch {
          body = Buffer.concat(chunks).toString('utf8');
        }
        resolve({ ok: false, status: res.statusCode, body });
      });
    });
    socket.on('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
  });
}

describe('cookie 载体：REST 与 WS 同一份判据', () => {
  const presentations: Array<{
    label: string;
    cookie: string;
    origin?: string;
    reason: string | null;
  }> = [
    { label: '合法 cookie', cookie: VALID_COOKIE, reason: null },
    { label: '值不对的 cookie', cookie: WRONG_COOKIE, reason: 'gui_session_mismatch' },
    {
      label: '合法 cookie 但跨站 Origin',
      cookie: VALID_COOKIE,
      origin: 'https://evil.com',
      reason: 'gui_origin_forbidden',
    },
  ];

  for (const presentation of presentations) {
    it(`${presentation.label}：REST 与 WS 判决一致（${presentation.reason ?? '放行'}）`, async () => {
      const rest = await cookieCall('GET', '/api/tasks', {
        cookie: presentation.cookie,
        ...(presentation.origin === undefined ? {} : { origin: presentation.origin }),
      });
      const ws = await tryWs({
        cookie: presentation.cookie,
        ...(presentation.origin === undefined ? {} : { origin: presentation.origin }),
      });

      if (presentation.reason === null) {
        assert.equal(rest.status, 200, JSON.stringify(rest.body));
        assert.equal(ws.ok, true, 'REST 放行了，WS 也必须放行');
        return;
      }

      assert.equal(rest.status, 401);
      assert.equal(rest.body.error.details.reason, presentation.reason);
      assert.equal(ws.ok, false, 'REST 拒了，WS 也必须拒');
      assert.equal(ws.status, 401);
      assert.equal(
        ws.body.error.message,
        rest.body.error.message,
        '连文案都必须一样：不一样就说明有个执法点没把 Cookie/Origin 喂给判据',
      );
      assert.equal(ws.body.error.details.reason, presentation.reason);
    });
  }

  it('带合法 cookie 的 WS 能正常订阅收事件（cookie 通道不是只过握手）', async () => {
    const socket = new WebSocket(wsUrl, { headers: { cookie: VALID_COOKIE } });
    const messages: any[] = [];
    await new Promise<void>((resolve, reject) => {
      socket.once('open', () => resolve());
      socket.once('error', reject);
    });
    socket.on('message', (raw) => messages.push(JSON.parse(raw.toString())));
    socket.send(JSON.stringify({ type: 'subscribe', id: 's1' }));
    await new Promise((r) => setTimeout(r, 150));
    await env.eventLog.append({ type: 'gui.smoke' });
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(messages[0]?.type, 'subscribed');
    assert.ok(
      messages.some((m) => m.type === 'event' && m.event.type === 'gui.smoke'),
      `应收到实时事件，实得 ${JSON.stringify(messages)}`,
    );
    socket.close();
  });

  it('写路径也照走 cookie（GUI 的 XHR 全是它）：POST /api/events 落下一条', async () => {
    const response = await fetch(`${baseUrl}/api/events`, {
      method: 'POST',
      headers: { cookie: VALID_COOKIE, 'content-type': 'application/json' },
      body: JSON.stringify({ type: 'gui.cookie.write-smoke' }),
    });
    assert.equal(response.status, 201, await response.text());
    const events = await env.eventLog.query({ types: ['gui.cookie.write-smoke'] });
    assert.equal(events.length, 1, '事件必须真的落了库，而不是只回了个状态码');
  });
});

describe('bootstrap：一次性 ticket 换 httpOnly cookie', () => {
  /** 持 Bearer 换一张 ticket（coagent gui 干的事）。 */
  async function mintTicket(): Promise<{ ticket: string; authPath: string }> {
    const response = await fetch(`${baseUrl}/api/gui/tickets`, {
      method: 'POST',
      headers: { authorization: `Bearer ${TEST_KERNEL_TOKEN}` },
    });
    assert.equal(response.status, 201, await response.clone().text());
    return (await response.json()) as { ticket: string; authPath: string };
  }

  it('全流程：Bearer 换 ticket → /auth 核销 → Set-Cookie → cookie 打得通 API', async () => {
    const { ticket, authPath } = await mintTicket();
    assert.equal(authPath, `/auth?ticket=${ticket}`, 'CLI 直接拼 baseUrl + authPath 打开浏览器');

    const redeemed = await fetch(`${baseUrl}${authPath}`, { redirect: 'manual' });
    assert.equal(redeemed.status, 302, await redeemed.text());
    assert.equal(redeemed.headers.get('location'), '/');

    const setCookie = redeemed.headers.get('set-cookie');
    assert.ok(setCookie !== null, '必须发 Set-Cookie');
    assert.match(setCookie, new RegExp(`^${GUI_SESSION_COOKIE}=`));
    assert.match(setCookie, /HttpOnly/i, 'JS 不许摸到凭据');
    assert.match(setCookie, /SameSite=Strict/i, '跨站请求不许带着它');
    assert.match(setCookie, /Max-Age=\d+/i, '要持久：第二次直开 localhost 即用');
    assert.match(setCookie, /Path=\//, '三条通道（HTML/XHR/WS）都要覆盖');
    assert.ok(!/Secure/i.test(setCookie), 'http://localhost 上带 Secure 的 cookie 会被部分浏览器丢弃');

    // 拿发下来的 cookie 走一遍真 API——闭环到"浏览器此后能用"
    const cookiePair = setCookie.split(';')[0]!;
    const viaCookie = await fetch(`${baseUrl}/api/tasks`, { headers: { cookie: cookiePair } });
    assert.equal(viaCookie.status, 200);
  });

  it('ticket 一次性：核销第二次 → 401（浏览器历史里的 URL 事后无害）', async () => {
    const { authPath } = await mintTicket();
    assert.equal((await fetch(`${baseUrl}${authPath}`, { redirect: 'manual' })).status, 302);
    const again = await fetch(`${baseUrl}${authPath}`, { redirect: 'manual' });
    assert.equal(again.status, 401);
    const body: any = await again.json();
    assert.equal(body.error.code, 'unauthorized');
    assert.match(body.error.message, /coagent gui/, '自诊断：指路重新换票，而不是让人去猜');
  });

  it('没带 ticket / 瞎编 ticket 打 /auth → 401，绝不发 cookie（豁免的是路，不是随便进）', async () => {
    for (const path of ['/auth', '/auth?ticket=', '/auth?ticket=made-up-value']) {
      const response = await fetch(`${baseUrl}${path}`, { redirect: 'manual' });
      assert.equal(response.status, 401, path);
      assert.equal(response.headers.get('set-cookie'), null, `${path} 竟然发了 cookie`);
    }
  });

  it('换票端点本身要凭据：无凭据 / Agent 的 mcp token 都换不出 ticket', async () => {
    const anonymous = await fetch(`${baseUrl}/api/gui/tickets`, { method: 'POST' });
    assert.equal(anonymous.status, 401);
    const worker = await env.createAgent({ name: 'w-gui' });
    const asAgent = await fetch(`${baseUrl}/api/gui/tickets`, {
      method: 'POST',
      headers: { authorization: `Bearer ${worker.token}` },
    });
    assert.equal(asAgent.status, 401, 'Agent 拿自己的 mcp token 换 GUI 会话 = 拿到人的全部界面');
  });
});
