import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { TeamAssetService, type TeamAgentPort } from '../../src/kernel/teams/service.js';
import { loadWorkspaceRepoRegistry } from '../../src/kernel/repos/store.js';
import { CoagentError } from '../../src/shared/errors.js';
import { removeTempDir } from '../helpers/tmpdir.js';

/**
 * TeamAssetService 的 Workspace 注册表缝（07 号票，设计 07 §五/§九）。
 *
 * 钉住三件事：
 *   1. name-only 管辖条目经注册表解析后，resolveRepositoryRoute 与 team show 都走得通；
 *   2. 未装配注册表时行为如实——name-only 条目报"装配缺口"，不静默跳过；
 *   3. 注册表中间态：registeredRepo 区分"已注册但无团队管辖"与"不在任何注册仓库内"。
 */

let dataRoot: string;
let teamsRoot: string;
let reposFile: string;
let sandbox: string;

const slash = (p: string): string => p.replace(/\\/g, '/');

const noAgents: TeamAgentPort = {
  async create() {
    throw new Error('本测试不会实例化 Agent');
  },
  async list() {
    return [];
  },
  async liveLeaders() {
    return [];
  },
};

function service(withRegistry = true): TeamAssetService {
  return new TeamAssetService({
    teamsRoot,
    // 仓库匹配是纯文件查询，不碰事件日志；这里刻意不引入数据库。
    eventLog: undefined as never,
    agents: noAgents,
    ...(withRegistry ? { workspaceRepos: () => loadWorkspaceRepoRegistry(reposFile) } : {}),
  });
}

function writeRegistry(entries: ReadonlyArray<{ name: string; path: string }>): void {
  fs.writeFileSync(
    reposFile,
    ['repos:', ...entries.flatMap((repo) => [
      `  - name: ${repo.name}`,
      `    path: ${slash(repo.path)}`,
    ])].join('\n'),
    'utf8',
  );
}

function writeTeam(name: string, reposYaml: string | null): void {
  const dir = path.join(teamsRoot, name);
  fs.mkdirSync(path.join(dir, 'prompts'), { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'team.yaml'),
    ['members:', '  - name: dev', '    role: worker', '    vendor: claude-code'].join('\n'),
    'utf8',
  );
  fs.writeFileSync(path.join(dir, 'prompts', 'dev.md'), '# dev\n', 'utf8');
  if (reposYaml !== null) fs.writeFileSync(path.join(dir, 'repos.yaml'), reposYaml, 'utf8');
}

beforeEach(() => {
  dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent-ws-route-'));
  teamsRoot = path.join(dataRoot, 'teams');
  reposFile = path.join(dataRoot, 'repos.yaml');
  sandbox = path.join(dataRoot, 'sandbox');
  fs.mkdirSync(teamsRoot, { recursive: true });
  fs.mkdirSync(sandbox, { recursive: true });
});

afterEach(() => {
  removeTempDir(dataRoot);
});

describe('name-only 管辖条目经 Workspace 注册表解析', () => {
  it('resolveRepositoryRoute 命中：路径取自注册表', async () => {
    const repo = path.join(sandbox, 'core');
    const cwd = path.join(repo, 'src');
    fs.mkdirSync(cwd, { recursive: true });
    writeRegistry([{ name: 'core', path: repo }]);
    writeTeam('backend', 'repos:\n  - name: core\n');

    const resolved = await service().resolveRepositoryRoute(cwd);

    assert.equal(resolved.match?.teamName, 'backend');
    assert.equal(resolved.match?.repositoryName, 'core');
    assert.equal(path.resolve(resolved.match!.repositoryPath), path.resolve(repo));
    assert.deepEqual(resolved.unreadableTeams, []);
  });

  it('team show（require）解析 name-only：path 与 exists 如实给出', async () => {
    const repo = path.join(sandbox, 'core');
    fs.mkdirSync(repo, { recursive: true });
    writeRegistry([{ name: 'core', path: repo }]);
    writeTeam('backend', 'repos:\n  - name: core\n');

    const team = await service().require('backend');

    assert.equal(team.repos.length, 1);
    assert.equal(team.repos[0]!.name, 'core');
    assert.equal(path.resolve(team.repos[0]!.path), path.resolve(repo));
    assert.equal(team.repos[0]!.exists, true);
  });

  it('两个团队 name-only 管辖同一注册仓库 → 仍 conflict，不猜', async () => {
    const repo = path.join(sandbox, 'core');
    fs.mkdirSync(repo, { recursive: true });
    writeRegistry([{ name: 'core', path: repo }]);
    writeTeam('alpha', 'repos:\n  - name: core\n');
    writeTeam('beta', 'repos:\n  - name: core\n');

    await assert.rejects(service().resolveRepositoryRoute(repo), (error: unknown) => {
      assert.ok(error instanceof CoagentError);
      assert.equal(error.code, 'conflict');
      assert.match(error.message, /alpha/);
      assert.match(error.message, /beta/);
      assert.match(error.message, /--team/);
      return true;
    });
  });
});

describe('未装配注册表：行为如实，不静默降级', () => {
  it('resolveRepositoryRoute 遇 name-only 条目 → fail-closed 报"装配缺口"', async () => {
    const repo = path.join(sandbox, 'core');
    fs.mkdirSync(repo, { recursive: true });
    writeTeam('backend', 'repos:\n  - name: core\n');

    await assert.rejects(service(false).resolveRepositoryRoute(repo), (error: unknown) => {
      assert.ok(error instanceof CoagentError);
      assert.equal(error.code, 'precondition_failed');
      assert.match(error.message, /装配缺口/);
      return true;
    });
  });

  it('team show（require）遇 name-only 条目 → 直接报"装配缺口"，不给半份资产', async () => {
    writeTeam('backend', 'repos:\n  - name: core\n');

    await assert.rejects(service(false).require('backend'), (error: unknown) => {
      assert.ok(error instanceof CoagentError);
      assert.match(error.message, /装配缺口/);
      return true;
    });
  });

  it('list 遇 name-only 条目 → 团队进 broken 且说明"装配缺口"，不跳过', async () => {
    writeTeam('backend', 'repos:\n  - name: core\n');
    writeTeam('plain', null);

    const { teams, broken } = await service(false).list();

    assert.deepEqual(teams.map((team) => team.name), ['plain']);
    assert.equal(broken.length, 1);
    assert.equal(broken[0]!.name, 'backend');
    assert.match(broken[0]!.message, /装配缺口/);
  });
});

describe('注册表中间态：registeredRepo', () => {
  it('cwd 在已注册仓库内但无团队管辖 → match null 且 registeredRepo 指向该仓库', async () => {
    const repo = path.join(sandbox, 'core');
    const cwd = path.join(repo, 'src');
    fs.mkdirSync(cwd, { recursive: true });
    writeRegistry([{ name: 'core', path: repo }]);
    writeTeam('plain', null);

    const resolved = await service().resolveRepositoryRoute(cwd);

    assert.equal(resolved.match, null);
    assert.deepEqual(resolved.registeredRepo, { name: 'core', path: slash(repo) });
  });

  it('cwd 不在任何注册仓库内 → registeredRepo 为 null', async () => {
    const elsewhere = path.join(sandbox, 'elsewhere');
    fs.mkdirSync(elsewhere, { recursive: true });
    writeRegistry([{ name: 'core', path: path.join(sandbox, 'core') }]);
    writeTeam('plain', null);

    const resolved = await service().resolveRepositoryRoute(elsewhere);

    assert.equal(resolved.match, null);
    assert.equal(resolved.registeredRepo, null);
  });

  it('嵌套注册取最深匹配', async () => {
    const mono = path.join(sandbox, 'mono');
    const sub = path.join(mono, 'services', 'api');
    const cwd = path.join(sub, 'src');
    fs.mkdirSync(cwd, { recursive: true });
    writeRegistry([
      { name: 'mono', path: mono },
      { name: 'api', path: sub },
    ]);

    const resolved = await service().resolveRepositoryRoute(cwd);

    assert.equal(resolved.match, null);
    assert.equal(resolved.registeredRepo?.name, 'api');
  });

  it('未装配注册表 → registeredRepo 为 undefined（两种"没命中"无法区分，如实上报）', async () => {
    writeTeam('plain', null);

    const resolved = await service(false).resolveRepositoryRoute(sandbox);

    assert.equal(resolved.match, null);
    assert.equal(resolved.registeredRepo, undefined);
  });
});
