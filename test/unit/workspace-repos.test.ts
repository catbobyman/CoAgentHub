import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { removeTempDir } from '../helpers/tmpdir.js';
import { CoagentError } from '../../src/shared/errors.js';
import { loadWorkspaceRepoRegistry } from '../../src/kernel/repos/store.js';

/**
 * Workspace 级仓库注册表 ~/.coagenthub/repos.yaml 的装载与校验（07 号票，设计 §五）。
 *
 * 纪律与团队 repos.yaml 同款：严格 schema、绝对路径强制、重名报错、带行号的中文
 * 错误、文件不存在 = 空注册表不抛错、路径不存在如实标 exists 而不算校验失败。
 */

let root: string;
let reposFile: string;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent-ws-repos-'));
  reposFile = path.join(root, 'repos.yaml');
});

afterEach(() => {
  removeTempDir(root);
});

/** 写 YAML 时用正斜杠绝对路径:三个平台都认,也避开 YAML 裸标量里的反斜杠。 */
const slash = (p: string): string => p.replace(/\\/g, '/');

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

describe('Workspace 注册表：读得进来的', () => {
  it('文件不存在 = 空注册表，不抛错', () => {
    const registry = loadWorkspaceRepoRegistry(reposFile);
    assert.deepEqual(registry.repos, []);
    assert.equal(registry.file, reposFile);
    assert.equal(registry.findByName('core'), null);
  });

  it('空文件与只有注释的文件同样 = 空注册表', () => {
    fs.writeFileSync(reposFile, '# 还没有注册任何仓库\n', 'utf8');
    assert.deepEqual(loadWorkspaceRepoRegistry(reposFile).repos, []);
  });

  it('正常注册：名称/路径/描述齐全，exists 如实标注', () => {
    const here = path.join(root, 'here');
    fs.mkdirSync(here, { recursive: true });
    const gone = path.join(root, 'definitely', 'not', 'cloned');
    fs.writeFileSync(
      reposFile,
      [
        'repos:',
        '  - name: core',
        `    path: ${slash(here)}`,
        '    description: 主仓库',
        '  - name: docs',
        `    path: ${slash(gone)}`,
      ].join('\n'),
      'utf8',
    );

    const registry = loadWorkspaceRepoRegistry(reposFile);
    assert.deepEqual(
      registry.repos.map((r) => [r.name, r.path, r.description, r.exists]),
      [
        ['core', slash(here), '主仓库', true],
        // 路径不存在**不算校验失败**（拷到新机器时还没克隆），但要如实标出来
        ['docs', slash(gone), null, false],
      ],
    );
    // findByName 给团队域的 name-only 解析用：要带路径与行号
    assert.deepEqual(registry.findByName('docs'), { path: slash(gone), line: 5 });
    assert.equal(registry.findByName('nope'), null);
  });

  it('手改文件即生效：改完下一次读就是新值（没有缓存这一层）', () => {
    const dir = path.join(root, 'a');
    fs.writeFileSync(reposFile, `repos:\n  - name: core\n    path: ${slash(dir)}\n`, 'utf8');
    assert.equal(loadWorkspaceRepoRegistry(reposFile).repos[0]!.name, 'core');

    fs.writeFileSync(reposFile, `repos:\n  - name: platform\n    path: ${slash(dir)}\n`, 'utf8');
    assert.equal(loadWorkspaceRepoRegistry(reposFile).repos[0]!.name, 'platform');
  });
});

describe('Workspace 注册表：必须报错的（"写错了要知道"）', () => {
  it('仓库名重复 → 报错，带文件名与行号', () => {
    fs.writeFileSync(
      reposFile,
      [
        'repos:',
        '  - name: core',
        `    path: ${slash(path.join(root, 'a'))}`,
        '  - name: core',
        `    path: ${slash(path.join(root, 'b'))}`,
      ].join('\n'),
      'utf8',
    );
    expectFailure(() => loadWorkspaceRepoRegistry(reposFile), /重复/, /core/, /第 4 行/);
  });

  it('相对路径 → 拒绝并说清为什么没有基准点', () => {
    fs.writeFileSync(reposFile, 'repos:\n  - name: core\n    path: ./somewhere\n', 'utf8');
    expectFailure(() => loadWorkspaceRepoRegistry(reposFile), /相对路径/, /绝对路径/);
  });

  it('缺 path → schema 拒绝（注册表的全部理由就是 name → 路径）', () => {
    fs.writeFileSync(reposFile, 'repos:\n  - name: core\n', 'utf8');
    expectFailure(() => loadWorkspaceRepoRegistry(reposFile), /path/);
  });

  it('name 不是合法路径段（中文）→ 装载期就报错，带行号（判据与 worktrees 同一份）', () => {
    fs.writeFileSync(
      reposFile,
      `repos:\n  - name: 主仓库\n    path: ${slash(path.join(root, 'a'))}\n`,
      'utf8',
    );
    expectFailure(() => loadWorkspaceRepoRegistry(reposFile), /第 2 行/, /主仓库/, /路径段/);
  });

  it('name 含空格 / 分隔符 → 同样装载期报错（不等 delegate 才炸）', () => {
    fs.writeFileSync(
      reposFile,
      `repos:\n  - name: my repo\n    path: ${slash(path.join(root, 'a'))}\n`,
      'utf8',
    );
    expectFailure(() => loadWorkspaceRepoRegistry(reposFile), /第 2 行/, /路径段/);

    fs.writeFileSync(
      reposFile,
      `repos:\n  - name: ../escape\n    path: ${slash(path.join(root, 'a'))}\n`,
      'utf8',
    );
    expectFailure(() => loadWorkspaceRepoRegistry(reposFile), /路径段/);
  });

  it('未知字段 → 报错并猜"你是想写 X 吗"', () => {
    fs.writeFileSync(
      reposFile,
      `repos:\n  - name: core\n    pat: ${slash(path.join(root, 'a'))}\n`,
      'utf8',
    );
    expectFailure(() => loadWorkspaceRepoRegistry(reposFile), /pat/, /path/, /可用的字段/);
  });

  it('顶层未知字段同样报错，不静默忽略', () => {
    fs.writeFileSync(reposFile, 'repo:\n  - name: core\n', 'utf8');
    expectFailure(() => loadWorkspaceRepoRegistry(reposFile), /repo/, /repos/);
  });

  it('YAML 超子集：Tab 缩进 → 带行号报错', () => {
    fs.writeFileSync(reposFile, 'repos:\n\t- name: core\n', 'utf8');
    expectFailure(() => loadWorkspaceRepoRegistry(reposFile), /第 2 行/, /Tab/);
  });

  it('YAML 超子集：锚点 → 报错并说不支持', () => {
    fs.writeFileSync(reposFile, 'repos:\n  - &a\n    name: core\n', 'utf8');
    expectFailure(() => loadWorkspaceRepoRegistry(reposFile), /锚点/);
  });

  it('reposFile 占位的是个目录 → 报错而不是当成空注册表', () => {
    fs.mkdirSync(reposFile, { recursive: true });
    expectFailure(() => loadWorkspaceRepoRegistry(reposFile), /不是一个普通文件/);
  });
});
