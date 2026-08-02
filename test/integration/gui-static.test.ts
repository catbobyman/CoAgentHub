import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventLog } from '../../src/kernel/events/event-log.js';
import { createTestDb, type TestDb } from '../helpers/db.js';
import { TEST_AUTH, TEST_KERNEL_TOKEN } from '../helpers/api-auth.js';
import { createApiServer, type ApiServer } from '../../src/kernel/api/server.js';
import { GUI_SESSION_COOKIE, deriveGuiSessionToken } from '../../src/kernel/api/auth.js';

/**
 * 内核直供静态 GUI（16 号票）：express 托管 dist/gui + SPA fallback。
 *
 * 两条底线：
 * 1. **每一条 GUI 通道都在鉴权后面**——GET / 与静态资源对无凭据进程一律 401
 *    （SPEC §1.3："不要把 / 加进豁免名单"）。
 * 2. **fallback 不吞保留前缀**——/api、/ws、/auth、/mcp 的未知路径必须仍走
 *    各自的语义（404 JSON / 401），绝不悄悄回一页 HTML：把 API 的错误换成
 *    HTML 是给所有客户端的自诊断能力挖坑。
 */

let testDb: TestDb;
let eventLog: EventLog;
let api: ApiServer;
let baseUrl: string;
let distDir: string;

const VALID_COOKIE = `${GUI_SESSION_COOKIE}=${deriveGuiSessionToken(TEST_KERNEL_TOKEN)}`;
const INDEX_HTML = '<!doctype html><html lang="zh-CN"><body><div id="root"></div></body></html>';

beforeEach(async () => {
  testDb = await createTestDb();
  eventLog = new EventLog(testDb.db);
  distDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent-gui-dist-'));
  fs.writeFileSync(path.join(distDir, 'index.html'), INDEX_HTML, 'utf8');
  fs.mkdirSync(path.join(distDir, 'assets'));
  fs.writeFileSync(path.join(distDir, 'assets', 'app.js'), 'console.log("gui")', 'utf8');

  api = createApiServer({
    eventLog,
    version: 'test',
    auth: TEST_AUTH,
    gui: { distDir },
  });
  const address = await api.listen({ host: '127.0.0.1', port: 0 });
  baseUrl = `http://127.0.0.1:${address.port}`;
});

afterEach(async () => {
  await api?.close();
  await testDb?.close();
  fs.rmSync(distDir, { recursive: true, force: true });
});

function get(pathname: string, cookie?: string): Promise<Response> {
  return fetch(`${baseUrl}${pathname}`, {
    headers: cookie === undefined ? {} : { cookie },
    redirect: 'manual',
  });
}

describe('静态 GUI：全部通道都在鉴权后面', () => {
  it('带 cookie：/ 回 index.html，静态资源回文件本体', async () => {
    const index = await get('/', VALID_COOKIE);
    assert.equal(index.status, 200);
    assert.match(index.headers.get('content-type') ?? '', /text\/html/);
    assert.equal(await index.text(), INDEX_HTML);

    const asset = await get('/assets/app.js', VALID_COOKIE);
    assert.equal(asset.status, 200);
    assert.match(asset.headers.get('content-type') ?? '', /javascript/);
  });

  it('无凭据进程（模拟 Agent 的 curl）：/、静态资源、SPA 路由全部 401', async () => {
    for (const pathname of ['/', '/index.html', '/assets/app.js', '/tasks/tsk_042']) {
      const response = await get(pathname);
      assert.equal(response.status, 401, pathname);
      const body: any = await response.json();
      assert.equal(body.error.code, 'unauthorized', `${pathname} 必须回结构化 401，不是 HTML`);
    }
  });

  it('SPA fallback：带 cookie 的深链路由回 index.html（浏览器刷新不 404）', async () => {
    for (const pathname of ['/tasks/tsk_042', '/projects/prj_007', '/inbox']) {
      const response = await get(pathname, VALID_COOKIE);
      assert.equal(response.status, 200, pathname);
      assert.equal(await response.text(), INDEX_HTML, pathname);
    }
  });

  it('fallback 不吞保留前缀：/api 未知路径仍是 404 JSON，/auth 仍是 401，绝不回 HTML', async () => {
    const apiMiss = await get('/api/definitely-not-a-route', VALID_COOKIE);
    assert.equal(apiMiss.status, 404);
    assert.match(apiMiss.headers.get('content-type') ?? '', /application\/json/);
    assert.equal(((await apiMiss.json()) as any).error.code, 'not_found');

    const auth = await get('/auth?ticket=nope', VALID_COOKIE);
    assert.equal(auth.status, 401, '/auth 的语义不被 fallback 覆盖');

    const mcp = await get('/mcp/some-token', VALID_COOKIE);
    assert.notEqual(mcp.headers.get('content-type'), 'text/html', '/mcp 不归 GUI 管');
  });

  it('POST 不走 fallback：对 SPA 路由发 POST 是 404，不是一页 HTML', async () => {
    const response = await fetch(`${baseUrl}/tasks/tsk_042`, {
      method: 'POST',
      headers: { cookie: VALID_COOKIE },
    });
    assert.equal(response.status, 404);
  });

  it('不给 gui 装配项：/ 照旧 404（现状不因新能力而变）', async () => {
    const bare = createApiServer({ eventLog, version: 'test', auth: TEST_AUTH });
    const address = await bare.listen({ host: '127.0.0.1', port: 0 });
    try {
      const response = await fetch(`http://127.0.0.1:${address.port}/`, {
        headers: { cookie: VALID_COOKIE },
      });
      assert.equal(response.status, 404);
    } finally {
      await bare.close();
    }
  });

  it('distDir 缺 index.html：装配即报错（设了没生效且不报错是红线）', () => {
    const empty = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent-gui-empty-'));
    try {
      assert.throws(
        () => createApiServer({ eventLog, version: 'test', auth: TEST_AUTH, gui: { distDir: empty } }),
        /index\.html/,
      );
    } finally {
      fs.rmSync(empty, { recursive: true, force: true });
    }
  });
});
