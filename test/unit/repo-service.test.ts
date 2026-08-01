import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { removeTempDir } from '../helpers/tmpdir.js';
import { CoagentError } from '../../src/shared/errors.js';
import { RepoRegistryService } from '../../src/kernel/repos/service.js';

/**
 * RepoRegistryService：Workspace 注册表与团队管辖声明两层模型的查询汇合
 * （07 号票，设计 §五）。list/show 都要给出：名称/路径/描述/exists/管辖团队列表。
 */

let dataRoot: string;
let teamsRoot: string;
let reposFile: string;

beforeEach(() => {
  dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent-repo-svc-'));
  teamsRoot = path.join(dataRoot, 'teams');
  reposFile = path.join(dataRoot, 'repos.yaml');
  fs.mkdirSync(teamsRoot, { recursive: true });
});

afterEach(() => {
  removeTempDir(dataRoot);
});

const slash = (p: string): string => p.replace(/\\/g, '/');

function service(): RepoRegistryService {
  return new RepoRegistryService({ reposFile, teamsRoot });
}

function writeTeam(name: string, reposYaml: string | null): void {
  const dir = path.join(teamsRoot, name);
  fs.mkdirSync(dir, { recursive: true });
  if (reposYaml !== null) fs.writeFileSync(path.join(dir, 'repos.yaml'), reposYaml, 'utf8');
}

describe('repo list：两层模型汇合', () => {
  it('注册仓库带管辖团队名单；已注册暂无团队管辖是合法中间态', () => {
    const core = path.join(dataRoot, 'core');
    const sandbox = path.join(dataRoot, 'sandbox');
    fs.mkdirSync(core, { recursive: true });
    fs.writeFileSync(
      reposFile,
      [
        'repos:',
        '  - name: core',
        `    path: ${slash(core)}`,
        '    description: 主仓库',
        '  - name: sandbox',
        `    path: ${slash(sandbox)}`,
      ].join('\n'),
      'utf8',
    );
    // alpha 只写 name（注册表解析）；beta 写 path 且与注册表一致
    writeTeam('alpha', 'repos:\n  - name: core\n');
    writeTeam('beta', `repos:\n  - name: core\n    path: ${slash(core)}\n`);

    const { repos, brokenTeams } = service().list();
    assert.deepEqual(brokenTeams, []);
    assert.deepEqual(
      repos.map((r) => [r.name, r.path, r.description, r.exists, r.governedBy]),
      [
        ['core', slash(core), '主仓库', true, ['alpha', 'beta']],
        // 空数组不是数据缺失：新克隆的仓库还没决定谁管，`coagent do` 靠这个态给提示
        ['sandbox', slash(sandbox), null, false, []],
      ],
    );
  });

  it('注册表文件不存在 → 空列表，不抛错', () => {
    const { repos, brokenTeams } = service().list();
    assert.deepEqual(repos, []);
    assert.deepEqual(brokenTeams, []);
  });

  it('团队 repos.yaml 读坏 → 原样报进 brokenTeams，不跳过也不让 list 整个失败', () => {
    const core = path.join(dataRoot, 'core');
    fs.writeFileSync(reposFile, `repos:\n  - name: core\n    path: ${slash(core)}\n`, 'utf8');
    writeTeam('good', 'repos:\n  - name: core\n');
    writeTeam('bad', 'repos:\n  - name: core\n    vender: x\n');

    const { repos, brokenTeams } = service().list();
    // 空集会说谎：先证明查询本身非空，再谈 broken
    assert.equal(repos.length, 1);
    assert.deepEqual(repos[0]!.governedBy, ['good']);
    assert.equal(brokenTeams.length, 1);
    assert.equal(brokenTeams[0]!.name, 'bad');
    assert.match(brokenTeams[0]!.message, /vender/);
  });

  it('同名不同路径的团队登记 → 冲突进 brokenTeams（报错不猜，不在 list 里猜一个）', () => {
    fs.writeFileSync(
      reposFile,
      `repos:\n  - name: core\n    path: ${slash(path.join(dataRoot, 'registered'))}\n`,
      'utf8',
    );
    writeTeam('bad', `repos:\n  - name: core\n    path: ${slash(path.join(dataRoot, 'other'))}\n`);

    const { repos, brokenTeams } = service().list();
    assert.equal(repos.length, 1);
    assert.deepEqual(repos[0]!.governedBy, []);
    assert.equal(brokenTeams.length, 1);
    assert.match(brokenTeams[0]!.message, /不猜/);
  });
});

describe('repo show：查单个', () => {
  it('查得到：返回注册条目与管辖团队', () => {
    const core = path.join(dataRoot, 'core');
    fs.writeFileSync(reposFile, `repos:\n  - name: core\n    path: ${slash(core)}\n`, 'utf8');
    writeTeam('alpha', 'repos:\n  - name: core\n');

    const view = service().show('core');
    assert.equal(view.name, 'core');
    assert.equal(view.path, slash(core));
    assert.equal(view.exists, false);
    assert.deepEqual(view.governedBy, ['alpha']);
  });

  it('查不到（注册表非空）→ not_found，列出已注册的名单', () => {
    fs.writeFileSync(
      reposFile,
      `repos:\n  - name: core\n    path: ${slash(dataRoot)}\n`,
      'utf8',
    );
    let caught: unknown;
    try {
      service().show('nope');
    } catch (error) {
      caught = error;
    }
    assert.ok(caught instanceof CoagentError);
    assert.equal((caught as CoagentError).code, 'not_found');
    assert.match((caught as CoagentError).message, /core/);
  });

  it('查不到（注册表是空的）→ 明说"注册表当前是空的"，不装成名单里漏了', () => {
    let caught: unknown;
    try {
      service().show('nope');
    } catch (error) {
      caught = error;
    }
    assert.ok(caught instanceof CoagentError);
    assert.match((caught as CoagentError).message, /注册表当前是空的/);
  });
});
