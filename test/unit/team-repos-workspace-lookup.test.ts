import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { removeTempDir } from '../helpers/tmpdir.js';
import { CoagentError } from '../../src/shared/errors.js';
import {
  loadAllTeamRepositoryAssets,
  loadTeamAsset,
  sameRepoPath,
} from '../../src/kernel/teams/store.js';
import { loadWorkspaceRepoRegistry } from '../../src/kernel/repos/store.js';

/**
 * 团队 repos.yaml 的 `path` 可选化（07 号票，设计 §五结论 3）——三分支：
 *
 *   1. 只写 name → 去 Workspace 注册表查，查不到报错（附两个文件路径）；
 *   2. 写了 path → 就地声明（团队私有认得），与 05 号票行为一致；
 *   3. 写了 path、注册表里有同名不同路径 → 报错不猜，附两处文件与行号。
 *
 * 向后兼容：现有写着 path 的资产行为不变（strictObject 的未知字段纪律不动）。
 */

let teamsRoot: string;
let dataRoot: string;
let reposFile: string;

beforeEach(() => {
  dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent-team-repos-'));
  teamsRoot = path.join(dataRoot, 'teams');
  reposFile = path.join(dataRoot, 'repos.yaml');
});

afterEach(() => {
  removeTempDir(dataRoot);
});

const slash = (p: string): string => p.replace(/\\/g, '/');

function writeTeam(name: string, reposYaml: string): void {
  const dir = path.join(teamsRoot, name);
  fs.mkdirSync(path.join(dir, 'prompts'), { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'team.yaml'),
    'members:\n  - name: dev\n    role: worker\n    vendor: claude-code\n',
    'utf8',
  );
  fs.writeFileSync(path.join(dir, 'prompts', 'dev.md'), '# dev\n', 'utf8');
  fs.writeFileSync(path.join(dir, 'repos.yaml'), reposYaml, 'utf8');
}

function expectFailure(run: () => unknown, ...patterns: RegExp[]): CoagentError {
  let caught: unknown;
  try {
    run();
  } catch (error) {
    caught = error;
  }
  assert.ok(caught instanceof CoagentError, '本该报错，实际成功了');
  for (const pattern of patterns) assert.match((caught as CoagentError).message, pattern);
  return caught as CoagentError;
}

describe('分支 1：只写 name → 去 Workspace 注册表查', () => {
  it('注册表里有 → 解析出注册路径，exists 如实标注', () => {
    const repoDir = path.join(dataRoot, 'core');
    fs.mkdirSync(repoDir, { recursive: true });
    fs.writeFileSync(reposFile, `repos:\n  - name: core\n    path: ${slash(repoDir)}\n`, 'utf8');
    writeTeam('coding', 'repos:\n  - name: core\n    description: 主仓库\n');

    const team = loadTeamAsset(teamsRoot, 'coding', loadWorkspaceRepoRegistry(reposFile));
    assert.deepEqual(
      team.repos.map((r) => [r.name, r.path, r.description, r.exists]),
      [['core', slash(repoDir), '主仓库', true]],
    );
  });

  it('注册表里没有 → 报错，同时指出团队文件与注册表文件', () => {
    fs.writeFileSync(reposFile, `repos:\n  - name: other\n    path: ${slash(dataRoot)}\n`, 'utf8');
    writeTeam('coding', 'repos:\n  - name: core\n');

    const teamReposYaml = path.join(teamsRoot, 'coding', 'repos.yaml');
    const error = expectFailure(
      () => loadTeamAsset(teamsRoot, 'coding', loadWorkspaceRepoRegistry(reposFile)),
      /只写了 name/,
      /core/,
    );
    // 两个文件路径都要在错误里——人的下一步动作就在那两个文件里
    assert.ok(error.message.includes(teamReposYaml), '错误里要有团队 repos.yaml 的路径');
    assert.ok(error.message.includes(reposFile), '错误里要有 Workspace 注册表的路径');
    assert.match(error.message, /第 2 行/);
  });

  it('调用方没装配注册表 → 报"装配缺口"，不静默跳过（必填优于可选）', () => {
    writeTeam('coding', 'repos:\n  - name: core\n');
    expectFailure(() => loadTeamAsset(teamsRoot, 'coding'), /装配缺口/, /core/);
  });
});

describe('分支 2：写了 path → 就地声明（向后兼容）', () => {
  it('注册表里没有同名条目 → 团队私有认得，行为与 05 号票一致', () => {
    const repoDir = path.join(dataRoot, 'private');
    fs.writeFileSync(
      reposFile,
      `repos:\n  - name: other\n    path: ${slash(dataRoot)}\n`,
      'utf8',
    );
    writeTeam('coding', `repos:\n  - name: mine\n    path: ${slash(repoDir)}\n`);

    const team = loadTeamAsset(teamsRoot, 'coding', loadWorkspaceRepoRegistry(reposFile));
    assert.deepEqual(
      team.repos.map((r) => [r.name, r.path, r.exists]),
      [['mine', slash(repoDir), false]],
    );
  });

  it('没有注册表（旧调用形态）→ 写 path 的资产行为完全不变', () => {
    const repoDir = path.join(dataRoot, 'legacy');
    fs.mkdirSync(repoDir, { recursive: true });
    writeTeam('coding', `repos:\n  - name: mine\n    path: ${slash(repoDir)}\n`);

    const team = loadTeamAsset(teamsRoot, 'coding');
    assert.deepEqual(
      team.repos.map((r) => [r.name, r.path, r.exists]),
      [['mine', slash(repoDir), true]],
    );
  });

  it('写了 path 且与注册表同名同路径 → 一致，不报错', () => {
    const repoDir = path.join(dataRoot, 'core');
    fs.writeFileSync(reposFile, `repos:\n  - name: core\n    path: ${slash(repoDir)}\n`, 'utf8');
    writeTeam('coding', `repos:\n  - name: core\n    path: ${slash(repoDir)}\n`);

    const team = loadTeamAsset(teamsRoot, 'coding', loadWorkspaceRepoRegistry(reposFile));
    assert.equal(team.repos[0]!.path, slash(repoDir));
  });

  it('写法差异（尾斜杠）不算不一致——判据是 path.resolve 词法归一', () => {
    const repoDir = path.join(dataRoot, 'core');
    fs.writeFileSync(reposFile, `repos:\n  - name: core\n    path: ${slash(repoDir)}/\n`, 'utf8');
    writeTeam('coding', `repos:\n  - name: core\n    path: ${slash(repoDir)}\n`);

    const team = loadTeamAsset(teamsRoot, 'coding', loadWorkspaceRepoRegistry(reposFile));
    assert.equal(team.repos.length, 1);
  });
});

describe('分支 3：同名不同路径 → 报错不猜', () => {
  it('错误里有两个文件路径与两处行号', () => {
    fs.writeFileSync(
      reposFile,
      `repos:\n  - name: core\n    path: ${slash(path.join(dataRoot, 'registered'))}\n`,
      'utf8',
    );
    writeTeam(
      'coding',
      `repos:\n  - name: core\n    path: ${slash(path.join(dataRoot, 'declared'))}\n`,
    );

    const teamReposYaml = path.join(teamsRoot, 'coding', 'repos.yaml');
    const error = expectFailure(
      () => loadTeamAsset(teamsRoot, 'coding', loadWorkspaceRepoRegistry(reposFile)),
      /不猜/,
      /core/,
    );
    assert.ok(error.message.includes(teamReposYaml), '错误里要有团队 repos.yaml 的路径');
    assert.ok(error.message.includes(reposFile), '错误里要有 Workspace 注册表的路径');
    // 两处行号：团队文件第 2 行、注册表文件第 2 行
    assert.match(error.message, /第 2 行/g);
    assert.ok(
      (error.message.match(/第 2 行/g) ?? []).length >= 2,
      '两处文件各要有一处行号',
    );
  });

  it('loadAllTeamRepositoryAssets 里：冲突团队落进 broken，不静默猜一个', () => {
    fs.writeFileSync(
      reposFile,
      `repos:\n  - name: core\n    path: ${slash(path.join(dataRoot, 'registered'))}\n`,
      'utf8',
    );
    writeTeam(
      'bad',
      `repos:\n  - name: core\n    path: ${slash(path.join(dataRoot, 'declared'))}\n`,
    );
    writeTeam('good', 'repos:\n  - name: core\n');

    const registry = loadWorkspaceRepoRegistry(reposFile);
    const { teams, broken } = loadAllTeamRepositoryAssets(teamsRoot, registry);
    // 空集会说谎：先证明查询本身读到了东西
    assert.deepEqual(
      teams.map((t) => t.name),
      ['good'],
    );
    assert.deepEqual(
      teams[0]!.repos.map((r) => [r.name, r.path]),
      [['core', slash(path.join(dataRoot, 'registered'))]],
    );
    assert.equal(broken.length, 1);
    assert.equal(broken[0]!.name, 'bad');
    assert.match(broken[0]!.message, /不猜/);
  });
});

describe('sameRepoPath：两处登记是不是同一个仓库（判据一份）', () => {
  it('path.resolve 词法归一：尾斜杠与 . 段不算差异', () => {
    const base = slash(path.join(dataRoot, 'core'));
    assert.equal(sameRepoPath(base, `${base}/`), true);
    assert.equal(sameRepoPath(base, `${slash(dataRoot)}/./core`), true);
    assert.equal(sameRepoPath(base, slash(path.join(dataRoot, 'other'))), false);
  });
});
