import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createTaskTestEnv, type TaskTestEnv } from '../helpers/task-env.js';
import { removeTempDir } from '../helpers/tmpdir.js';
import { TASK_EVENT_TYPES } from '../../src/kernel/tasks/events.js';
import { taskDirLayout } from '../../src/kernel/tasks/directory.js';

/**
 * 07 号票票面第 4 条直证：**两个 Worker 在同一仓库的并行任务互不干扰，
 * 各自分支留有提交**（PGlite + 临时目录真 git + 假投递）。
 *
 * 直证的四个点：同仓库两任务各建各的 worktree（不同目录、不同分支）、
 * 各自提交一笔互不可见（结构性隔离，设计 §八）、源仓库原地不动、
 * 一个任务的落定清理不碰另一个任务的现场与分支。
 */

let env: TaskTestEnv;
let repoRoot: string;

beforeEach(async () => {
  env = await createTaskTestEnv();
  repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent-parallel-repos-'));
});

afterEach(async () => {
  await env.close();
  removeTempDir(repoRoot);
});

function git(args: string[], cwd: string): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

function initAndRegister(name: string): string {
  const dir = path.join(repoRoot, name);
  fs.mkdirSync(dir, { recursive: true });
  git(['init', '-b', 'main'], dir);
  fs.writeFileSync(path.join(dir, 'README.md'), `# ${name}\n`, 'utf8');
  git(['add', '.'], dir);
  git(['-c', 'user.email=t@example.com', '-c', 'user.name=t', 'commit', '-m', 'init'], dir);
  env.registerRepo(name, dir);
  return dir;
}

function commitInWorktree(wt: string, file: string, content: string): string {
  fs.writeFileSync(path.join(wt, file), content, 'utf8');
  git(['add', '.'], wt);
  git(['-c', 'user.email=t@example.com', '-c', 'user.name=t', 'commit', '-m', file], wt);
  return git(['rev-parse', 'HEAD'], wt);
}

describe('票面 4：同仓库两任务并行隔离（各建 worktree、各提交一笔、互不可见、清理互不影响）', () => {
  it('tsk_A 与 tsk_B 同 repo：现场/分支/提交各自独立，accept A 与 cancel B 互不碰对方', async () => {
    const repo = initAndRegister('core');
    const baseCommit = git(['rev-parse', 'HEAD'], repo);
    const workerA = await env.createAgent({ name: 'coderA' });
    const workerB = await env.createAgent({ name: 'coderB' });

    const delegate = (worker: { id: string }, title: string) =>
      env.taskService.delegate({
        title,
        spec: '在仓库里加自己的文件并提交。验收标准：分支上有提交。',
        assignee: worker.id,
        delegatedBy: 'human',
        repos: [{ name: 'core' }],
      });
    const taskA = await delegate(workerA, 'A 的活');
    const taskB = await delegate(workerB, 'B 的活');
    assert.notEqual(taskA.id, taskB.id);
    await env.taskService.ack({ taskId: taskA.id, agentId: workerA.id, actor: `agent:${workerA.id}` });
    await env.taskService.ack({ taskId: taskB.id, agentId: workerB.id, actor: `agent:${workerB.id}` });

    // 各建各的 worktree：目录不同、分支不同、都从同一个 base 开出
    const wtA = path.join(env.worktreesRoot, taskA.id, 'core');
    const wtB = path.join(env.worktreesRoot, taskB.id, 'core');
    const branchA = `coagent/task/${taskA.id}`;
    const branchB = `coagent/task/${taskB.id}`;
    assert.ok(fs.existsSync(wtA));
    assert.ok(fs.existsSync(wtB));
    assert.equal(git(['branch', '--show-current'], wtA), branchA);
    assert.equal(git(['branch', '--show-current'], wtB), branchB);
    assert.equal(git(['rev-parse', branchA], repo), baseCommit);
    assert.equal(git(['rev-parse', branchB], repo), baseCommit);

    // 各自分支各提交一笔
    const headA = commitInWorktree(wtA, 'feature-a.ts', 'export const a = 1;\n');
    const headB = commitInWorktree(wtB, 'feature-b.ts', 'export const b = 1;\n');
    assert.notEqual(headA, headB);

    // 互不可见：B 的现场里没有 A 的文件，反之亦然（结构性隔离）
    assert.ok(!fs.existsSync(path.join(wtB, 'feature-a.ts')), 'B 的现场不该看见 A 的产出');
    assert.ok(!fs.existsSync(path.join(wtA, 'feature-b.ts')), 'A 的现场不该看见 B 的产出');
    // 提交各挂在各自分支上：包含 A 头提交的分支只有 A 的，B 的同理
    const branchesWithA = git(['branch', '--format', '%(refname:short)', '--contains', headA], repo).split('\n');
    const branchesWithB = git(['branch', '--format', '%(refname:short)', '--contains', headB], repo).split('\n');
    assert.deepEqual(branchesWithA, [branchA]);
    assert.deepEqual(branchesWithB, [branchB]);
    // 源仓库原地不动：main 没被指走，主工作副本里没有两个任务的文件
    assert.equal(git(['branch', '--show-current'], repo), 'main');
    assert.equal(git(['rev-parse', 'main'], repo), baseCommit);
    assert.ok(!fs.existsSync(path.join(repo, 'feature-a.ts')));
    assert.ok(!fs.existsSync(path.join(repo, 'feature-b.ts')));

    // 清理互不影响（一）：A 走完 submit → accept 关单清理，B 的一切原样
    fs.writeFileSync(
      taskDirLayout(taskA.dir).result,
      [
        '# 结果',
        '',
        '状态：SUCCESS',
        '',
        '## 摘要',
        '',
        '做完了。',
        '',
        '## 代码落点',
        '',
        `- 仓库：core；分支：${branchA}；base：${baseCommit}；head：${headA}`,
        '',
      ].join('\n'),
      'utf8',
    );
    const submitA = await env.taskService.submit({
      taskId: taskA.id,
      agentId: workerA.id,
      actor: `agent:${workerA.id}`,
    });
    assert.equal(submitA.success, true);
    await env.taskService.accept({ taskId: taskA.id, actor: 'human' });

    assert.ok(!fs.existsSync(wtA), 'A 的现场应已清理');
    assert.equal(git(['rev-parse', branchA], repo), headA, 'A 的分支是交付物，清理不删');
    assert.ok(fs.existsSync(path.join(wtB, 'feature-b.ts')), 'B 的现场不受 A 清理影响');
    assert.equal(git(['rev-parse', 'HEAD'], wtB), headB, 'B 的分支头没被动过');
    const ledgerB = await env.testDb.db.query<{ state: string }>(
      `SELECT state FROM task_worktrees WHERE task_id = $1`,
      [taskB.id],
    );
    assert.equal(ledgerB.rows[0]!.state, 'active', 'B 的台账不受 A 清理影响');

    // 清理互不影响（二）：cancel B，A 已清完的现场与保留的分支都不再被碰
    await env.taskService.cancel({ taskId: taskB.id, actor: 'human', reason: '方向调整' });
    assert.ok(!fs.existsSync(wtB), 'B 的现场应已清理');
    assert.equal(git(['rev-parse', branchB], repo), headB, 'B 的分支同样保留');
    assert.equal(git(['rev-parse', branchA], repo), headA, 'A 的分支不受 B 清理影响');
    assert.deepEqual(fs.readdirSync(env.worktreesRoot), [], '两个现场都清完，worktrees 根应空');

    // 两条分支都留在源仓库里，等人合并（v1 合并是人的动作，裁决点 9）
    const coagentBranches = git(['branch', '--list', 'coagent/task/*', '--format', '%(refname:short)'], repo)
      .split('\n')
      .sort();
    assert.deepEqual(coagentBranches, [branchA, branchB].sort());

    // 事件面：两次落定各有一条 worktree.cleaned，trigger 如实
    const cleaned = await env.eventLog.query({ types: [TASK_EVENT_TYPES.worktreeCleaned] });
    const triggers = cleaned
      .map((event) => `${event.taskId}:${(event.payload as { trigger: string }).trigger}`)
      .sort();
    assert.deepEqual(triggers, [`${taskA.id}:accept`, `${taskB.id}:cancel`].sort());
  });
});
