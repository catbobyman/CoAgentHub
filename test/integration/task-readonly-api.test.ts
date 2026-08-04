import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createTaskTestEnv, type TaskTestEnv } from '../helpers/task-env.js';
import { removeTempDir } from '../helpers/tmpdir.js';
import { createApiServer, type ApiServer } from '../../src/kernel/api/server.js';
import { TASK_DIR_ENTRIES } from '../../src/kernel/tasks/directory.js';
import { TEST_AUTH, authFetch } from '../helpers/api-auth.js';

/**
 * 任务检查器只读 REST 面（28 号票三档 3A）：
 *
 *   - GET /api/tasks/:id/worktrees                     台账 + active 现场干净度现算
 *   - GET /api/tasks/:id/worktrees/:repo/diff          差异清单 / 单文件 patch
 *   - GET /api/tasks/:id/files                         八项骨架投影
 *   - GET /api/tasks/:id/files/content?path=<rel>      限界文件读取
 *
 * 全部走真临时 git 仓库 + 真 WorktreeService（假掉 git 就等于不验差异现算），
 * 重点钉三件事：diff 含**未提交变更**（检查器答的是"此刻改了什么"）、
 * 现场不在时是可判别的 409 而不是 500、文件读取的路径逃逸一律 400。
 */

let env: TaskTestEnv;
let api: ApiServer;
let baseUrl: string;
let repoRoot: string;

beforeEach(async () => {
  env = await createTaskTestEnv();
  repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent-inspector-repos-'));
  api = createApiServer({
    eventLog: env.eventLog,
    version: 'test',
    auth: TEST_AUTH,
    taskService: env.taskService,
    worktreeService: env.worktreeService,
    projectService: env.projectService,
    spaceService: env.spaceService,
    teamService: env.teamService,
    lifecycle: env.lifecycle,
    agentStore: env.agentStore,
  });
  const address = await api.listen({ host: '127.0.0.1', port: 0 });
  baseUrl = `http://127.0.0.1:${address.port}`;
});

afterEach(async () => {
  await api?.close();
  await env?.close();
  removeTempDir(repoRoot);
});

function git(args: string[], cwd: string): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

/** 建一个带基线提交的真仓库：文本两份、待删一份、二进制一份。 */
function initRepo(name: string): { dir: string; baseCommit: string } {
  const dir = path.join(repoRoot, name);
  fs.mkdirSync(dir, { recursive: true });
  git(['init', '-b', 'main'], dir);
  fs.writeFileSync(path.join(dir, 'modify.txt'), 'line1\nline2\n', 'utf8');
  fs.writeFileSync(path.join(dir, 'delete.txt'), 'to be deleted\n', 'utf8');
  fs.writeFileSync(path.join(dir, 'bin.dat'), Buffer.from([0, 1, 2, 3, 0, 255]));
  git(['add', '.'], dir);
  git(['-c', 'user.email=t@example.com', '-c', 'user.name=t', 'commit', '-m', 'base'], dir);
  return { dir, baseCommit: git(['rev-parse', 'HEAD'], dir) };
}

async function createTask(title: string): Promise<{ id: string; dir: string }> {
  const task = await env.taskService.create({
    title,
    spec: `${title} 的验收标准：只读端点如实回答。`,
    delegatedBy: 'human',
    teamId: null,
    projectId: null,
    conversationId: null,
  });
  return { id: task.id, dir: task.dir };
}

async function call(pathname: string): Promise<{ status: number; body: any }> {
  const response = await authFetch(`${baseUrl}${pathname}`);
  const text = await response.text();
  return { status: response.status, body: text === '' ? undefined : JSON.parse(text) };
}

describe('GET /api/tasks/:id/worktrees（台账 + 干净度现算）', () => {
  it('active 现算 clean 三态；非 active 为 null；任务不存在 404', async () => {
    const repo = initRepo('core');
    const task = await createTask('台账端点');
    const created = await env.worktreeService.create({
      taskId: task.id,
      repoName: 'core',
      repoPath: repo.dir,
    });

    // 刚开出的现场是干净的：clean=true，cleanDetail 无话可说
    const fresh = await call(`/api/tasks/${task.id}/worktrees`);
    assert.equal(fresh.status, 200);
    assert.equal(fresh.body.taskId, task.id);
    assert.equal(fresh.body.worktrees.length, 1);
    const row = fresh.body.worktrees[0];
    assert.equal(row.repoName, 'core');
    assert.equal(row.state, 'active');
    assert.equal(row.branch, `coagent/task/${task.id}`);
    assert.equal(row.baseCommit, repo.baseCommit);
    assert.equal(row.worktreePath, created.record.worktreePath);
    assert.equal(row.clean, true);
    assert.equal(row.cleanDetail, null);

    // 弄脏：clean=false，cleanDetail 说清是什么脏
    fs.writeFileSync(path.join(created.record.worktreePath, 'scratch.txt'), 'wip\n', 'utf8');
    const dirty = await call(`/api/tasks/${task.id}/worktrees`);
    assert.equal(dirty.body.worktrees[0].clean, false);
    assert.match(String(dirty.body.worktrees[0].cleanDetail), /未提交改动/);

    // 收成 kept：非 active 不再现算，clean/cleanDetail 都是 null，台账留痕原样透出
    await env.worktreeService.cleanup({ taskId: task.id, repoName: 'core', policy: 'keep' });
    const kept = await call(`/api/tasks/${task.id}/worktrees`);
    assert.equal(kept.body.worktrees[0].state, 'kept');
    assert.equal(kept.body.worktrees[0].clean, null);
    assert.equal(kept.body.worktrees[0].cleanDetail, null);

    // 没开过现场的任务：空清单，不是错误
    const bare = await createTask('没有现场');
    const empty = await call(`/api/tasks/${bare.id}/worktrees`);
    assert.equal(empty.status, 200);
    assert.deepEqual(empty.body.worktrees, []);

    // 任务不存在：404
    const missing = await call('/api/tasks/tsk_nope/worktrees');
    assert.equal(missing.status, 404);
  });
});

describe('GET /api/tasks/:id/worktrees/:repo/diff（工作树对基线，含未提交变更）', () => {
  it('清单覆盖 A/M/D 与未提交变更；二进制行数为 null；单文件 patch 可取', async () => {
    const repo = initRepo('core');
    const task = await createTask('差异端点');
    const { record } = await env.worktreeService.create({
      taskId: task.id,
      repoName: 'core',
      repoPath: repo.dir,
    });
    const wt = record.worktreePath;

    // 制造四种变化，全部**不提交**（新文件仅入 index）——这正是"Agent 干到一半"的现场
    fs.writeFileSync(path.join(wt, 'modify.txt'), 'line1\nline2 changed\nline3\n', 'utf8');
    fs.rmSync(path.join(wt, 'delete.txt'));
    fs.writeFileSync(path.join(wt, 'added.txt'), 'brand new\n', 'utf8');
    git(['add', 'added.txt'], wt);
    fs.writeFileSync(path.join(wt, 'bin.dat'), Buffer.from([9, 9, 0, 255, 0, 1, 2]));

    const summary = await call(`/api/tasks/${task.id}/worktrees/core/diff`);
    assert.equal(summary.status, 200);
    assert.equal(summary.body.taskId, task.id);
    assert.equal(summary.body.repoName, 'core');
    assert.equal(summary.body.base, repo.baseCommit);
    const byPath = new Map<string, any>(
      summary.body.files.map((file: any) => [file.path, file]),
    );
    assert.deepEqual(
      [...byPath.keys()].sort(),
      ['added.txt', 'bin.dat', 'delete.txt', 'modify.txt'],
    );
    assert.equal(byPath.get('added.txt').status, 'A');
    assert.equal(byPath.get('added.txt').additions, 1);
    assert.equal(byPath.get('added.txt').deletions, 0);
    assert.equal(byPath.get('modify.txt').status, 'M');
    assert.equal(byPath.get('modify.txt').additions, 2);
    assert.equal(byPath.get('modify.txt').deletions, 1);
    assert.equal(byPath.get('delete.txt').status, 'D');
    assert.equal(byPath.get('delete.txt').deletions, 1);
    // 二进制：numstat 给不出行数 → null，且不计入合计
    assert.equal(byPath.get('bin.dat').additions, null);
    assert.equal(byPath.get('bin.dat').deletions, null);
    assert.equal(summary.body.totalAdditions, 3);
    assert.equal(summary.body.totalDeletions, 2);

    // 单文件 patch
    const patch = await call(`/api/tasks/${task.id}/worktrees/core/diff?file=modify.txt`);
    assert.equal(patch.status, 200);
    assert.equal(patch.body.file, 'modify.txt');
    assert.equal(patch.body.base, repo.baseCommit);
    assert.equal(patch.body.truncated, false);
    assert.match(patch.body.patch, /^diff --git/);
    assert.match(patch.body.patch, /\+line2 changed/);
    assert.match(patch.body.patch, /-line2/);

    // file 以 - 开头：参数注入直接 400
    const injection = await call(
      `/api/tasks/${task.id}/worktrees/core/diff?file=${encodeURIComponent('--output=/tmp/x')}`,
    );
    assert.equal(injection.status, 400);
    assert.equal(injection.body.error.code, 'invalid_request');

    // 未知查询参数：strict 拒绝，不静默忽略
    const unknownParam = await call(`/api/tasks/${task.id}/worktrees/core/diff?files=x`);
    assert.equal(unknownParam.status, 400);

    // 台账里没有这个仓库：404
    const unknownRepo = await call(`/api/tasks/${task.id}/worktrees/nope/diff`);
    assert.equal(unknownRepo.status, 404);
    assert.equal(unknownRepo.body.error.code, 'not_found');
  });

  it('现场已收（state 非 active）：409 且 details 可判别', async () => {
    const repo = initRepo('core');
    const task = await createTask('现场已收');
    await env.worktreeService.create({ taskId: task.id, repoName: 'core', repoPath: repo.dir });
    // 干净现场按默认 delete 档清掉 → removed
    const cleaned = await env.worktreeService.cleanup({ taskId: task.id, repoName: 'core' });
    assert.equal(cleaned.record.state, 'removed');

    const gone = await call(`/api/tasks/${task.id}/worktrees/core/diff`);
    assert.equal(gone.status, 409);
    assert.equal(gone.body.error.code, 'conflict');
    assert.equal(gone.body.error.details.reason, 'worktree_unavailable');
    assert.equal(gone.body.error.details.state, 'removed');

    // 台账端点仍然答得上：removed 行原样在，clean 不再现算
    const ledger = await call(`/api/tasks/${task.id}/worktrees`);
    assert.equal(ledger.body.worktrees[0].state, 'removed');
    assert.equal(ledger.body.worktrees[0].clean, null);
  });
});

describe('GET /api/tasks/:id/files 与 /files/content（骨架投影与限界读取）', () => {
  it('八项协议顺序投影；childNames 只列一层内的文件', async () => {
    const task = await createTask('骨架投影');
    fs.writeFileSync(path.join(task.dir, 'progress', '01-note.md'), '# 进展\n', 'utf8');
    fs.mkdirSync(path.join(task.dir, 'deliverables', 'subdir'), { recursive: true });
    fs.writeFileSync(path.join(task.dir, 'deliverables', 'report.md'), '# 报告\n', 'utf8');
    fs.writeFileSync(path.join(task.dir, 'deliverables', 'subdir', 'inner.md'), 'x\n', 'utf8');

    const files = await call(`/api/tasks/${task.id}/files`);
    assert.equal(files.status, 200);
    assert.equal(files.body.taskId, task.id);
    // 顺序就是协议顺序，一项不多一项不少
    assert.deepEqual(
      files.body.entries.map((entry: any) => entry.name),
      [...TASK_DIR_ENTRIES],
    );
    const byName = new Map<string, any>(files.body.entries.map((e: any) => [e.name, e]));
    const spec = byName.get('spec.md');
    assert.equal(spec.kind, 'file');
    assert.equal(spec.present, true);
    assert.ok(spec.size > 0);
    assert.equal(spec.childNames, null);
    const progress = byName.get('progress');
    assert.equal(progress.kind, 'dir');
    assert.equal(progress.present, true);
    assert.equal(progress.size, null);
    assert.deepEqual(progress.childNames, ['01-note.md']);
    // 目录只列一层内的**文件**：subdir 不在 childNames 里
    assert.deepEqual(byName.get('deliverables').childNames, ['report.md']);
    assert.deepEqual(byName.get('input').childNames, []);

    // 骨架被外力删掉一项：present=false 如实报，不是 500
    fs.rmSync(path.join(task.dir, 'plan.md'));
    const afterRm = await call(`/api/tasks/${task.id}/files`);
    const plan = afterRm.body.entries.find((entry: any) => entry.name === 'plan.md');
    assert.equal(plan.present, false);
    assert.equal(plan.size, null);
  });

  it('content 正读 + 超限截断；目录 400；不存在 404', async () => {
    const task = await createTask('内容读取');
    const spec = await call(
      `/api/tasks/${task.id}/files/content?path=${encodeURIComponent('spec.md')}`,
    );
    assert.equal(spec.status, 200);
    assert.equal(spec.body.taskId, task.id);
    assert.equal(spec.body.path, 'spec.md');
    assert.equal(spec.body.truncated, false);
    assert.match(spec.body.content, /只读端点如实回答/);
    assert.equal(spec.body.size, fs.statSync(path.join(task.dir, 'spec.md')).size);

    // 嵌套路径也读得到
    fs.writeFileSync(path.join(task.dir, 'progress', 'log.md'), '第一步完成\n', 'utf8');
    const nested = await call(
      `/api/tasks/${task.id}/files/content?path=${encodeURIComponent('progress/log.md')}`,
    );
    assert.equal(nested.status, 200);
    assert.match(nested.body.content, /第一步完成/);

    // 超 256KB：截断并如实标注
    fs.writeFileSync(path.join(task.dir, 'workspace', 'big.txt'), 'a'.repeat(300 * 1024), 'utf8');
    const big = await call(
      `/api/tasks/${task.id}/files/content?path=${encodeURIComponent('workspace/big.txt')}`,
    );
    assert.equal(big.status, 200);
    assert.equal(big.body.truncated, true);
    assert.equal(big.body.size, 300 * 1024);
    assert.equal(big.body.content.length, 256 * 1024);

    // 目标是目录：400
    const dir = await call(
      `/api/tasks/${task.id}/files/content?path=${encodeURIComponent('progress')}`,
    );
    assert.equal(dir.status, 400);
    assert.equal(dir.body.error.code, 'invalid_request');

    // 不存在：404
    const missing = await call(
      `/api/tasks/${task.id}/files/content?path=${encodeURIComponent('nope.md')}`,
    );
    assert.equal(missing.status, 404);

    // path 缺失：strict 校验 400
    const noParam = await call(`/api/tasks/${task.id}/files/content`);
    assert.equal(noParam.status, 400);
  });

  it('路径逃逸一律 400：../、绝对路径、盘符、反斜杠变体', async () => {
    const task = await createTask('逃逸拦截');
    // 逃逸目标真实存在（任务根外一层就是 tasksRoot），存在与否都必须是 400 而不是内容
    const escapes = [
      '../',
      '../../etc/passwd',
      `../${path.basename(task.dir)}/spec.md`, // 绕一圈回来也不行：.. 本身就是越界动作
      '/etc/passwd',
      'C:/Windows/win.ini',
      'C:\\Windows\\win.ini',
      '..\\..\\secrets.txt',
      'progress\\..\\..\\spec.md',
    ];
    for (const attempt of escapes) {
      const response = await call(
        `/api/tasks/${task.id}/files/content?path=${encodeURIComponent(attempt)}`,
      );
      assert.equal(response.status, 400, `逃逸写法应 400：${attempt}`);
      assert.equal(response.body.error.code, 'invalid_request', `逃逸写法应报 invalid_request：${attempt}`);
    }

    // 归一后仍在目录内的 ./ 写法不误伤
    const dotSlash = await call(
      `/api/tasks/${task.id}/files/content?path=${encodeURIComponent('./spec.md')}`,
    );
    assert.equal(dotSlash.status, 200);
  });
});
