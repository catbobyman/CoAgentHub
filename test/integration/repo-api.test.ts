import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createTestDb, type TestDb } from '../helpers/db.js';
import { removeTempDir } from '../helpers/tmpdir.js';
import { TEST_AUTH, authFetch } from '../helpers/api-auth.js';
import { EventLog } from '../../src/kernel/events/event-log.js';
import { createApiServer, type ApiServer } from '../../src/kernel/api/server.js';
import { RepoRegistryService } from '../../src/kernel/repos/service.js';

/**
 * Workspace 仓库注册表的 REST 查询面（07 号票，设计 07 §十三.10）。
 *
 * 钉住四件事：
 *   1. GET /api/repos 给出名称/路径/描述/exists/管辖团队；
 *   2. exists 如实标注（路径不存在不硬失败）；
 *   3. repos.yaml 读坏的团队进 brokenTeams，不跳过；
 *   4. GET /api/repos/:name 查得到 / 查不到（404）都如实；未知查询参数 400。
 */

let testDb: TestDb;
let api: ApiServer;
let baseUrl: string;
let dataRoot: string;
let teamsRoot: string;
let reposFile: string;

const slash = (p: string): string => p.replace(/\\/g, '/');

beforeEach(async () => {
  testDb = await createTestDb();
  dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent-repo-api-'));
  teamsRoot = path.join(dataRoot, 'teams');
  reposFile = path.join(dataRoot, 'repos.yaml');
  fs.mkdirSync(teamsRoot, { recursive: true });
  api = createApiServer({
    auth: TEST_AUTH,
    eventLog: new EventLog(testDb.db),
    version: 'test',
    repoService: new RepoRegistryService({ reposFile, teamsRoot }),
  });
  const address = await api.listen({ host: '127.0.0.1', port: 0 });
  baseUrl = `http://127.0.0.1:${address.port}`;
});

afterEach(async () => {
  await api?.close();
  await testDb?.close();
  removeTempDir(dataRoot);
});

async function call(
  method: string,
  route: string,
): Promise<{ status: number; body: any }> {
  const response = await authFetch(`${baseUrl}${route}`, { method });
  const text = await response.text();
  return { status: response.status, body: text === '' ? undefined : JSON.parse(text) };
}

function writeRegistry(entries: ReadonlyArray<{ name: string; path: string; description?: string }>): void {
  fs.writeFileSync(
    reposFile,
    ['repos:', ...entries.flatMap((repo) => [
      `  - name: ${repo.name}`,
      `    path: ${slash(repo.path)}`,
      ...(repo.description !== undefined ? [`    description: ${repo.description}`] : []),
    ])].join('\n'),
    'utf8',
  );
}

function writeTeam(name: string, reposYaml: string): void {
  const dir = path.join(teamsRoot, name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'repos.yaml'), reposYaml, 'utf8');
}

describe('GET /api/repos', () => {
  it('list：名称/路径/描述/exists/管辖团队全给出；已注册暂无管辖是合法中间态', async () => {
    const core = path.join(dataRoot, 'core');
    fs.mkdirSync(core, { recursive: true });
    const missing = path.join(dataRoot, 'not-cloned');
    writeRegistry([
      { name: 'core', path: core, description: '主仓库' },
      { name: 'future', path: missing },
    ]);
    writeTeam('alpha', 'repos:\n  - name: core\n');

    const listed = await call('GET', '/api/repos');

    assert.equal(listed.status, 200);
    assert.equal(listed.body.count, 2);
    assert.deepEqual(listed.body.brokenTeams, []);
    const byName = Object.fromEntries(
      listed.body.repos.map((repo: any) => [repo.name, repo]),
    );
    assert.equal(byName.core.path, slash(core));
    assert.equal(byName.core.description, '主仓库');
    assert.equal(byName.core.exists, true);
    assert.deepEqual(byName.core.governedBy, ['alpha']);
    // 路径不存在不硬失败，exists 如实标注；governedBy 空数组 = 暂无团队管辖
    assert.equal(byName.future.exists, false);
    assert.deepEqual(byName.future.governedBy, []);
  });

  it('repos.yaml 读坏的团队进 brokenTeams，不跳过', async () => {
    const core = path.join(dataRoot, 'core');
    writeRegistry([{ name: 'core', path: core }]);
    writeTeam('good', 'repos:\n  - name: core\n');
    writeTeam('bad', 'repos:\n  - name: core\n    vender: x\n');

    const listed = await call('GET', '/api/repos');

    assert.equal(listed.status, 200);
    assert.equal(listed.body.count, 1);
    assert.deepEqual(listed.body.repos[0].governedBy, ['good']);
    assert.equal(listed.body.brokenTeams.length, 1);
    assert.equal(listed.body.brokenTeams[0].name, 'bad');
  });

  it('注册表文件不存在 → 空列表，不是错误', async () => {
    const listed = await call('GET', '/api/repos');

    assert.equal(listed.status, 200);
    assert.equal(listed.body.count, 0);
    assert.deepEqual(listed.body.repos, []);
  });

  it('未知查询参数 → 400（严格纪律）', async () => {
    const listed = await call('GET', '/api/repos?limit=1');

    assert.equal(listed.status, 400);
  });
});

describe('GET /api/repos/:name', () => {
  it('show：查得到返回注册条目与管辖团队', async () => {
    const core = path.join(dataRoot, 'core');
    writeRegistry([{ name: 'core', path: core, description: '主仓库' }]);
    writeTeam('alpha', 'repos:\n  - name: core\n');

    const shown = await call('GET', '/api/repos/core');

    assert.equal(shown.status, 200);
    assert.equal(shown.body.name, 'core');
    assert.equal(shown.body.path, slash(core));
    assert.equal(shown.body.exists, false);
    assert.deepEqual(shown.body.governedBy, ['alpha']);
  });

  it('show：查不到 → 404 not_found，并列出已注册名单', async () => {
    writeRegistry([{ name: 'core', path: path.join(dataRoot, 'core') }]);

    const shown = await call('GET', '/api/repos/nope');

    assert.equal(shown.status, 404);
    assert.equal(shown.body.error.code, 'not_found');
    assert.match(shown.body.error.message, /core/);
  });
});
