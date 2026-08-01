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
 * 07 号票 P1：任务落定触发 worktree 清理（票面"任务结束按策略清理"）。
 *
 * 两个落定挂点都要验：验收关单（accept，含内核自动关单走的同一个 doAccept）
 * 与撤单（cancel）。档位照台账当前值：submit 降级过 keep 的要尊重，不在关单时
 * 重评干净度。清理失败**不阻断**关单/撤单，但台账 cleanup_failed + 事件
 * task.worktree.cleanup_failed 两处都要可见。非编码任务零开销跳过。
 */

let env: TaskTestEnv;
let repoRoot: string;

beforeEach(async () => {
  env = await createTaskTestEnv();
  repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent-settle-repos-'));
});

afterEach(async () => {
  await env.close();
  removeTempDir(repoRoot);
});

function git(args: string[], cwd: string): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

/** 建一个有一个提交的普通仓库，并登记进 Workspace 注册表。 */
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

interface LedgerRow {
  task_id: string;
  repo_name: string;
  worktree_path: string;
  branch: string;
  base_commit: string;
  head_commit: string | null;
  state: string;
  cleanup_policy: string;
  cleanup_note: string | null;
  last_error: string | null;
}

async function ledger(taskId: string): Promise<LedgerRow[]> {
  const { rows } = await env.testDb.db.query<LedgerRow>(
    `SELECT task_id, repo_name, worktree_path, branch, base_commit, head_commit, state, cleanup_policy, cleanup_note, last_error
     FROM task_worktrees WHERE task_id = $1 ORDER BY repo_name`,
    [taskId],
  );
  return rows;
}

async function setPolicy(taskId: string, policy: 'keep' | 'archive' | 'delete'): Promise<void> {
  await env.testDb.db.query(`UPDATE task_worktrees SET cleanup_policy = $1 WHERE task_id = $2`, [
    policy,
    taskId,
  ]);
}

/** 派一个编码任务并接单，返回任务与台账行。 */
async function delegateAndAck(workerName: string) {
  const worker = await env.createAgent({ name: workerName });
  const task = await env.taskService.delegate({
    title: '给仓库加一个函数',
    spec: '在仓库里加 util 函数并提交。验收标准：分支上有提交。',
    assignee: worker.id,
    delegatedBy: 'human',
    repos: [{ name: 'core' }],
  });
  await env.taskService.ack({ taskId: task.id, agentId: worker.id, actor: `agent:${worker.id}` });
  const [row] = await ledger(task.id);
  return { worker, task, row: row! };
}

/** 在 worktree 里提交一笔，返回新的头 commit。 */
function commitInWorktree(wt: string, file: string, content: string): string {
  fs.writeFileSync(path.join(wt, file), content, 'utf8');
  git(['add', '.'], wt);
  git(['-c', 'user.email=t@example.com', '-c', 'user.name=t', 'commit', '-m', file], wt);
  return git(['rev-parse', 'HEAD'], wt);
}

/** 写与台账一致的 result.md 并提交，任务进 submitted。 */
async function submitClean(task: { id: string; dir: string }, row: LedgerRow, head: string, agentId: string) {
  fs.writeFileSync(
    taskDirLayout(task.dir).result,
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
      `- 仓库：${row.repo_name}；分支：${row.branch}；base：${row.base_commit}；head：${head}`,
      '',
    ].join('\n'),
    'utf8',
  );
  const result = await env.taskService.submit({
    taskId: task.id,
    agentId,
    actor: `agent:${agentId}`,
  });
  assert.equal(result.success, true);
}

const WORKTREE_SETTLE_EVENT_TYPES = [
  TASK_EVENT_TYPES.worktreeCleaned,
  TASK_EVENT_TYPES.worktreeCleanupFailed,
  TASK_EVENT_TYPES.worktreeHandoffUnhealthy,
];

describe('验收关单触发清理（doAccept 落定挂点）', () => {
  it('delete 档：现场与源仓库登记都清掉，任务分支保留（它是交付物），台账 removed，事件齐全', async () => {
    const repo = initAndRegister('core');
    const { worker, task, row } = await delegateAndAck('coder1');
    const head = commitInWorktree(row.worktree_path, 'util.ts', 'export const x = 1;\n');
    await submitClean(task, row, head, worker.id);

    await env.taskService.accept({ taskId: task.id, actor: 'human' });
    assert.equal((await env.taskService.get(task.id)).status, 'completed');

    // 现场没了，源仓库的 worktree 登记也清了
    assert.ok(!fs.existsSync(row.worktree_path), 'worktree 目录应已移除');
    assert.equal(
      git(['worktree', 'list', '--porcelain'], repo).split('\n').filter((l) => l.startsWith('worktree ')).length,
      1,
      '源仓库应只剩主工作树登记',
    );
    // 分支是交付物，清理不删（v1 合并回主干是人的动作，裁决点 9）
    assert.equal(git(['rev-parse', `refs/heads/${row.branch}`], repo), head);

    // 台账：removed + 头 commit 留痕
    const [after] = await ledger(task.id);
    assert.equal(after!.state, 'removed');
    assert.equal(after!.head_commit, head);

    // 事件：task.worktree.cleaned，trigger=accept，实际档位如实
    const [cleaned] = await env.eventLog.query({
      taskId: task.id,
      types: [TASK_EVENT_TYPES.worktreeCleaned],
    });
    assert.ok(cleaned, '关单应有 worktree.cleaned 事件');
    assert.equal(cleaned.payload.trigger, 'accept');
    assert.equal(cleaned.payload.repoName, 'core');
    assert.equal(cleaned.payload.policy, 'delete');
    assert.equal(cleaned.payload.removed, true);
    assert.equal(cleaned.payload.downgraded, false);
    assert.equal(cleaned.payload.headCommit, head);
  });

  it('keep 档（台账当前值）：关单后现场原样保留，台账 kept，事件 removed=false', async () => {
    initAndRegister('core');
    const { worker, task, row } = await delegateAndAck('coder2');
    const head = commitInWorktree(row.worktree_path, 'util.ts', 'export const x = 1;\n');
    await setPolicy(task.id, 'keep');
    await submitClean(task, row, head, worker.id);

    await env.taskService.accept({ taskId: task.id, actor: 'human' });

    assert.ok(fs.existsSync(path.join(row.worktree_path, 'util.ts')), 'keep 档现场应保留');
    const [after] = await ledger(task.id);
    assert.equal(after!.state, 'kept');
    const [cleaned] = await env.eventLog.query({
      taskId: task.id,
      types: [TASK_EVENT_TYPES.worktreeCleaned],
    });
    assert.ok(cleaned);
    assert.equal(cleaned.payload.policy, 'keep');
    assert.equal(cleaned.payload.removed, false);
  });

  it('submit 脏降级 keep 后关单：尊重台账当前档位，不在 accept 重评干净度，现场保留', async () => {
    initAndRegister('core');
    const { worker, task, row } = await delegateAndAck('coder3');
    const head = commitInWorktree(row.worktree_path, 'util.ts', 'export const x = 1;\n');
    // 提交后再留一笔未提交改动 → submit 时脏 → 自动降级 keep（wiring 测试已验降级本身）
    fs.writeFileSync(path.join(row.worktree_path, 'uncommitted.txt'), '忘了提交\n', 'utf8');
    await submitClean(task, row, head, worker.id);
    const [downgraded] = await ledger(task.id);
    assert.equal(downgraded!.cleanup_policy, 'keep', 'submit 应已把脏现场降级 keep');

    await env.taskService.accept({ taskId: task.id, actor: 'human' });

    // accept 不重评：照台账的 keep 档保留现场，未提交改动不丢
    assert.ok(fs.existsSync(path.join(row.worktree_path, 'uncommitted.txt')), '降级 keep 的现场应原样保留');
    const [after] = await ledger(task.id);
    assert.equal(after!.state, 'kept');
    const [cleaned] = await env.eventLog.query({
      taskId: task.id,
      types: [TASK_EVENT_TYPES.worktreeCleaned],
    });
    assert.ok(cleaned);
    assert.equal(cleaned.payload.policy, 'keep');
    assert.equal(cleaned.payload.removed, false);
  });

  it('archive 档：打包进任务目录 deliverables/worktree-archive/<repo>/（不含 .git），本体移除，台账 archived', async () => {
    initAndRegister('core');
    const { worker, task, row } = await delegateAndAck('coder4');
    const head = commitInWorktree(row.worktree_path, 'util.ts', 'export const x = 1;\n');
    await setPolicy(task.id, 'archive');
    await submitClean(task, row, head, worker.id);

    await env.taskService.accept({ taskId: task.id, actor: 'human' });

    const archiveDir = path.join(task.dir, 'deliverables', 'worktree-archive', 'core');
    assert.ok(fs.existsSync(path.join(archiveDir, 'README.md')), '归档应含仓库文件');
    assert.ok(fs.existsSync(path.join(archiveDir, 'util.ts')), '归档应含已提交的任务产出');
    assert.ok(!fs.existsSync(path.join(archiveDir, '.git')), '归档不含 .git 元数据');
    assert.ok(!fs.existsSync(row.worktree_path), 'worktree 本体应已移除');

    const [after] = await ledger(task.id);
    assert.equal(after!.state, 'archived');
    const [cleaned] = await env.eventLog.query({
      taskId: task.id,
      types: [TASK_EVENT_TYPES.worktreeCleaned],
    });
    assert.ok(cleaned);
    assert.equal(cleaned.payload.policy, 'archive');
    assert.equal(cleaned.payload.removed, true);
    assert.equal(cleaned.payload.archivePath, archiveDir);
  });
});

describe('撤单触发清理（cancel 落定挂点）', () => {
  it('delete 档：撤单照清，事件 trigger=cancel，任务照撤', async () => {
    const repo = initAndRegister('core');
    const { task, row } = await delegateAndAck('coder5');

    await env.taskService.cancel({ taskId: task.id, actor: 'human', reason: '需求作废' });
    assert.equal((await env.taskService.get(task.id)).status, 'cancelled');

    assert.ok(!fs.existsSync(row.worktree_path), 'worktree 目录应已移除');
    assert.equal(
      git(['worktree', 'list', '--porcelain'], repo).split('\n').filter((l) => l.startsWith('worktree ')).length,
      1,
    );
    const [after] = await ledger(task.id);
    assert.equal(after!.state, 'removed');
    const [cleaned] = await env.eventLog.query({
      taskId: task.id,
      types: [TASK_EVENT_TYPES.worktreeCleaned],
    });
    assert.ok(cleaned, '撤单应有 worktree.cleaned 事件');
    assert.equal(cleaned.payload.trigger, 'cancel');
    assert.equal(cleaned.payload.removed, true);
  });

  it('清理失败不阻断撤单：任务照撤，台账 cleanup_failed + 事件 worktree.cleanup_failed 两处可见', async () => {
    const repo = initAndRegister('core');
    const { task, row } = await delegateAndAck('coder6');
    // 造一个确定性失败：源仓库的 .git 没了——登记/收尸命令全部失败，
    // cleanup 重试耗尽后落 cleanup_failed 并抛错
    fs.rmSync(path.join(repo, '.git'), { recursive: true, force: true });

    await env.taskService.cancel({ taskId: task.id, actor: 'human', reason: '需求作废' });
    // 撤单本身成功——清理失败不许把已取消的任务搞挂
    assert.equal((await env.taskService.get(task.id)).status, 'cancelled');

    const [after] = await ledger(task.id);
    assert.equal(after!.state, 'cleanup_failed');
    assert.ok(after!.last_error, '台账应记最后一次错误');

    const [failed] = await env.eventLog.query({
      taskId: task.id,
      types: [TASK_EVENT_TYPES.worktreeCleanupFailed],
    });
    assert.ok(failed, '事件面应有 worktree.cleanup_failed');
    assert.equal(failed.payload.trigger, 'cancel');
    assert.equal(failed.payload.repoName, 'core');
    assert.ok(typeof failed.payload.error === 'string' && failed.payload.error.length > 0);
  });
});

describe('非编码任务零开销跳过（台账无行）', () => {
  it('撤单与关单都不产生任何 worktree 落定事件', async () => {
    const worker = await env.createAgent({ name: 'writer1' });
    const cancelled = await env.taskService.delegate({
      title: '写一份调研报告',
      spec: '调研 X，给三条结论。',
      assignee: worker.id,
      delegatedBy: 'human',
    });
    await env.taskService.cancel({ taskId: cancelled.id, actor: 'human', reason: '不做了' });

    const accepted = await env.taskService.delegate({
      title: '写一份总结',
      spec: '写。',
      assignee: worker.id,
      delegatedBy: 'human',
    });
    await env.taskService.ack({ taskId: accepted.id, agentId: worker.id, actor: `agent:${worker.id}` });
    fs.writeFileSync(taskDirLayout(accepted.dir).result, '状态：SUCCESS\n\n写完了。\n', 'utf8');
    await env.taskService.submit({ taskId: accepted.id, agentId: worker.id, actor: `agent:${worker.id}` });
    await env.taskService.accept({ taskId: accepted.id, actor: 'human' });

    const events = await env.eventLog.query({ types: WORKTREE_SETTLE_EVENT_TYPES });
    assert.deepEqual(events, [], '非编码任务不应有任何 worktree 落定事件');
  });
});
