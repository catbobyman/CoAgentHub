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
import { CoagentError } from '../../src/shared/errors.js';

/**
 * 07 号票接线：delegate 建 worktree 全链（PGlite + 临时目录真 git + 假投递）。
 *
 * 覆盖：建 worktree 进补偿栈（任务目录之后、派单消息之前）、补偿回滚含
 * worktree 撤销、双联投影 worktree.md、派单消息带路径与 base、result.md
 * 「代码落点」校验、submit 脏→事件+降级、跨仓库多 worktree、回炉幂等复用。
 */

let env: TaskTestEnv;
let repoRoot: string;

beforeEach(async () => {
  env = await createTaskTestEnv();
  repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent-wiring-repos-'));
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

async function delegateCoding(
  worker: { id: string; name: string },
  repos: Array<{ name: string; base?: string }>,
) {
  return env.taskService.delegate({
    title: '给仓库加一个函数',
    spec: '在仓库里加 util 函数并提交。验收标准：分支上有提交。',
    assignee: worker.id,
    delegatedBy: 'human',
    repos,
  });
}

/** 正确的 result.md：状态行 + 与台账一致的「代码落点」段。 */
function writeResult(taskDir: string, rows: Array<{ repoName: string; branch: string; baseCommit: string; head: string }>, status = 'SUCCESS'): void {
  fs.writeFileSync(
    taskDirLayout(taskDir).result,
    [
      '# 结果',
      '',
      `状态：${status}`,
      '',
      '## 摘要',
      '',
      '做完了。',
      '',
      '## 代码落点',
      '',
      ...rows.map(
        (row) => `- 仓库：${row.repoName}；分支：${row.branch}；base：${row.baseCommit}；head：${row.head}`,
      ),
      '',
    ].join('\n'),
    'utf8',
  );
}

interface LedgerRow {
  task_id: string;
  repo_name: string;
  worktree_path: string;
  branch: string;
  base_commit: string;
  state: string;
  cleanup_policy: string;
  cleanup_note: string | null;
}

async function ledger(taskId: string): Promise<LedgerRow[]> {
  const { rows } = await env.testDb.db.query<LedgerRow>(
    `SELECT task_id, repo_name, worktree_path, branch, base_commit, state, cleanup_policy, cleanup_note
     FROM task_worktrees WHERE task_id = $1 ORDER BY repo_name`,
    [taskId],
  );
  return rows;
}

describe('delegate 建 worktree 全链（§十三.2：任务目录之后、派单消息之前）', () => {
  it('建出现场、台账、投影、事件、派单消息五件套，互相对得上', async () => {
    const worker = await env.createAgent({ name: 'coder1' });
    const repo = initAndRegister('core');
    const baseCommit = git(['rev-parse', 'HEAD'], repo);

    const task = await delegateCoding(worker, [{ name: 'core' }]);

    // 1) 现场：<worktrees根>/<taskId>/<repoName>/，分支指着 base
    const wtPath = path.join(env.worktreesRoot, task.id, 'core');
    assert.ok(fs.existsSync(path.join(wtPath, 'README.md')), 'worktree 里应有仓库内容');
    assert.equal(git(['branch', '--show-current'], wtPath), `coagent/task/${task.id}`);
    assert.equal(git(['rev-parse', `refs/heads/coagent/task/${task.id}`], repo), baseCommit);
    // 源仓库原地不动（不动用户的 HEAD/当前分支）
    assert.equal(git(['branch', '--show-current'], repo), 'main');

    // 2) 台账是真相源
    const rows = await ledger(task.id);
    assert.equal(rows.length, 1);
    assert.equal(rows[0]!.repo_name, 'core');
    assert.equal(rows[0]!.worktree_path, wtPath);
    assert.equal(rows[0]!.branch, `coagent/task/${task.id}`);
    assert.equal(rows[0]!.base_commit, baseCommit);
    assert.equal(rows[0]!.state, 'active');
    assert.equal(rows[0]!.cleanup_policy, 'delete');

    // 3) 双联投影：worktree.md 内核所有、五要素齐全
    const projection = fs.readFileSync(taskDirLayout(task.dir).worktree, 'utf8');
    assert.match(projection, /内核所有/);
    assert.match(projection, /只读投影/);
    assert.ok(projection.includes('core'), '仓库名');
    assert.ok(projection.includes(repo.replace(/\\/g, '/')) || projection.includes(repo), '仓库路径');
    assert.ok(projection.includes(wtPath), 'worktree 绝对路径');
    assert.ok(projection.includes(`coagent/task/${task.id}`), '分支');
    assert.ok(projection.includes(baseCommit), 'base commit');

    // 4) 事件：task.worktree.created 带实际用的 base（不许静默）
    const [created] = await env.eventLog.query({
      taskId: task.id,
      types: [TASK_EVENT_TYPES.worktreeCreated],
    });
    assert.ok(created, '应有 worktree.created 事件');
    const payload = created.payload as { worktrees: Array<Record<string, unknown>> };
    assert.equal(payload.worktrees.length, 1);
    assert.equal(payload.worktrees[0]!.worktreePath, wtPath);
    assert.equal(payload.worktrees[0]!.baseCommit, baseCommit);
    assert.equal(payload.worktrees[0]!.reused, false);

    // 5) 派单消息：worktree 绝对路径 + 实际 base + CLAUDE.md 点名（约定非执法）
    const dispatch = env.delivered.find((d) => d.agentId === worker.id);
    assert.ok(dispatch, 'Worker 应收到派单消息');
    assert.ok(dispatch.message.text.includes(wtPath), '派单消息应带 worktree 绝对路径');
    assert.ok(dispatch.message.text.includes(baseCommit), '派单消息应带实际 base');
    assert.match(dispatch.message.text, /CLAUDE\.md \/ AGENTS\.md/);
    assert.match(dispatch.message.text, /worktree\.md/);
    assert.match(dispatch.message.text, /代码落点/);

    // delegated 事件 payload 也带 worktree 坐标（时间流投影用）
    const [delegated] = await env.eventLog.query({
      taskId: task.id,
      types: [TASK_EVENT_TYPES.delegated],
    });
    assert.ok(delegated, '应有 delegated 事件');
    const delegatedPayload = delegated.payload as { worktrees?: Array<Record<string, unknown>> };
    assert.equal(delegatedPayload.worktrees?.[0]?.worktreePath, wtPath);
  });

  it('未注册的仓库名：当场炸，错误里带已注册名单，什么都不建', async () => {
    const worker = await env.createAgent({ name: 'coder2' });
    initAndRegister('core');
    await assert.rejects(
      delegateCoding(worker, [{ name: 'no-such-repo' }]),
      (error: unknown) => {
        assert.ok(error instanceof CoagentError);
        assert.equal(error.code, 'not_found');
        assert.match(error.message, /core/);
        return true;
      },
    );
    assert.deepEqual(await env.taskService.list(), []);
    assert.deepEqual(fs.readdirSync(env.worktreesRoot), []);
  });

  it('重复的仓库名：invalid_request，什么都还没建时就拦下', async () => {
    const worker = await env.createAgent({ name: 'coder3' });
    initAndRegister('core');
    await assert.rejects(
      delegateCoding(worker, [{ name: 'core' }, { name: 'core' }]),
      (error: unknown) => {
        assert.ok(error instanceof CoagentError);
        assert.equal(error.code, 'invalid_request');
        assert.match(error.message, /出现了两次/);
        return true;
      },
    );
    assert.deepEqual(await env.taskService.list(), []);
    assert.deepEqual(fs.readdirSync(env.worktreesRoot), []);
  });

  it('非编码任务（不带 repos）：不建 worktree，worktree.md 写明没有编码现场', async () => {
    const worker = await env.createAgent({ name: 'writer1' });
    const task = await env.taskService.delegate({
      title: '写一份调研报告',
      spec: '调研 X，给三条结论。',
      assignee: worker.id,
      delegatedBy: 'human',
    });
    assert.deepEqual(fs.readdirSync(env.worktreesRoot), []);
    const projection = fs.readFileSync(taskDirLayout(task.dir).worktree, 'utf8');
    assert.match(projection, /没有编码现场/);
    const events = await env.eventLog.query({
      taskId: task.id,
      types: [TASK_EVENT_TYPES.worktreeCreated],
    });
    assert.equal(events.length, 0, '非编码任务不应有 worktree.created 事件');
  });
});

describe('补偿回滚含 worktree 撤销（补偿式不是事务，撤销失败绝不吞）', () => {
  it('投递失败：worktree 被 cleanup 撤掉，台账记 removed，delegate_failed 如实记 rolledBack', async () => {
    const worker = await env.createAgent({ name: 'coder4' });
    const repo = initAndRegister('core');
    env.failNextSendTo = worker.id;

    await assert.rejects(delegateCoding(worker, [{ name: 'core' }]), (error: unknown) => {
      assert.ok(error instanceof CoagentError);
      assert.match(error.message, /假投递/);
      return true;
    });

    // 任务记录与目录都撤了
    assert.deepEqual(await env.taskService.list(), []);
    assert.deepEqual(fs.readdirSync(env.tasksRoot), []);
    // worktree 目录撤了，源仓库的 worktree 登记也清了
    assert.deepEqual(fs.readdirSync(env.worktreesRoot), []);
    assert.equal(
      git(['worktree', 'list', '--porcelain'], repo).split('\n').filter((l) => l.startsWith('worktree ')).length,
      1,
      '源仓库应只剩主工作树登记',
    );
    // 台账留痕：removed（台账无 FK，任务行没了它还在——它是历史）
    const all = await env.testDb.db.query<{ state: string }>(`SELECT state FROM task_worktrees`);
    assert.equal(all.rows.length, 1);
    assert.equal(all.rows[0]!.state, 'removed');
    // delegate_failed 事件：rolledBack = true（撤销全部成功）
    const [failure] = await env.eventLog.query({ types: [TASK_EVENT_TYPES.delegateFailed] });
    assert.ok(failure);
    assert.equal(failure.payload.rolledBack, true);
  });
});

describe('跨仓库多 worktree（§七：一任务多 worktree，不加 tasks 表列）', () => {
  it('两个仓库各一份现场，投影与台账都是两行，分支各在各家', async () => {
    const worker = await env.createAgent({ name: 'coder5' });
    const core = initAndRegister('core');
    const web = initAndRegister('web');

    const task = await delegateCoding(worker, [{ name: 'core' }, { name: 'web' }]);

    const wtCore = path.join(env.worktreesRoot, task.id, 'core');
    const wtWeb = path.join(env.worktreesRoot, task.id, 'web');
    assert.ok(fs.existsSync(wtCore));
    assert.ok(fs.existsSync(wtWeb));
    assert.equal(git(['branch', '--show-current'], wtCore), `coagent/task/${task.id}`);
    assert.equal(git(['branch', '--show-current'], wtWeb), `coagent/task/${task.id}`);

    const rows = await ledger(task.id);
    assert.equal(rows.length, 2);
    assert.deepEqual(rows.map((r) => r.repo_name), ['core', 'web']);

    const projection = fs.readFileSync(taskDirLayout(task.dir).worktree, 'utf8');
    assert.ok(projection.includes(wtCore));
    assert.ok(projection.includes(wtWeb));

    const dispatch = env.delivered.find((d) => d.agentId === worker.id);
    assert.ok(dispatch!.message.text.includes(wtCore));
    assert.ok(dispatch!.message.text.includes(wtWeb));
    // 两个仓库各自的 base 都如实给出
    assert.ok(dispatch!.message.text.includes(git(['rev-parse', 'HEAD'], core)));
    assert.ok(dispatch!.message.text.includes(git(['rev-parse', 'HEAD'], web)));
  });
});

describe('result.md「代码落点」校验（§七：验收方验的是分支，不是模型自述）', () => {
  it('缺这段 → invalid_request，错误里给出该写的准确内容', async () => {
    const worker = await env.createAgent({ name: 'coder6' });
    initAndRegister('core');
    const task = await delegateCoding(worker, [{ name: 'core' }]);
    await env.taskService.ack({ taskId: task.id, agentId: worker.id, actor: `agent:${worker.id}` });
    fs.writeFileSync(taskDirLayout(task.dir).result, '状态：SUCCESS\n\n做完了。\n', 'utf8');

    await assert.rejects(
      env.taskService.submit({ taskId: task.id, agentId: worker.id, actor: `agent:${worker.id}` }),
      (error: unknown) => {
        assert.ok(error instanceof CoagentError);
        assert.equal(error.code, 'invalid_request');
        assert.match(error.message, /代码落点/);
        assert.match(error.message, /coagent\/task\//, '错误里应给出该填的分支');
        return true;
      },
    );
    // 提交被拒，任务仍在进行中
    assert.equal((await env.taskService.get(task.id)).status, 'in_progress');
  });

  it('分支/base 与台账不符、head 不是完整 commit id → 逐种 invalid_request', async () => {
    const worker = await env.createAgent({ name: 'coder7' });
    initAndRegister('core');
    const task = await delegateCoding(worker, [{ name: 'core' }]);
    await env.taskService.ack({ taskId: task.id, agentId: worker.id, actor: `agent:${worker.id}` });
    const [row] = await ledger(task.id);
    const head = 'a'.repeat(40);

    const attempt = (rows: Array<{ repoName: string; branch: string; baseCommit: string; head: string }>) => {
      writeResult(task.dir, rows);
      return env.taskService.submit({ taskId: task.id, agentId: worker.id, actor: `agent:${worker.id}` });
    };

    await assert.rejects(
      attempt([{ repoName: 'core', branch: 'main', baseCommit: row!.base_commit, head }]),
      (error: unknown) => {
        assert.ok(error instanceof CoagentError);
        assert.match(error.message, /分支写的是/);
        return true;
      },
    );
    await assert.rejects(
      attempt([{ repoName: 'core', branch: row!.branch, baseCommit: 'b'.repeat(40), head }]),
      (error: unknown) => {
        assert.ok(error instanceof CoagentError);
        assert.match(error.message, /base 写的是/);
        return true;
      },
    );
    await assert.rejects(
      attempt([{ repoName: 'core', branch: row!.branch, baseCommit: row!.base_commit, head: 'abc123' }]),
      (error: unknown) => {
        assert.ok(error instanceof CoagentError);
        assert.match(error.message, /不是完整 commit id/);
        return true;
      },
    );
    await assert.rejects(
      attempt([
        { repoName: 'core', branch: row!.branch, baseCommit: row!.base_commit, head },
        { repoName: 'phantom', branch: row!.branch, baseCommit: row!.base_commit, head },
      ]),
      (error: unknown) => {
        assert.ok(error instanceof CoagentError);
        assert.match(error.message, /台账不认识/);
        return true;
      },
    );

    // 写对了就放行
    writeResult(task.dir, [{ repoName: 'core', branch: row!.branch, baseCommit: row!.base_commit, head }]);
    const result = await env.taskService.submit({
      taskId: task.id,
      agentId: worker.id,
      actor: `agent:${worker.id}`,
    });
    assert.equal(result.success, true);
  });

  it('非编码任务没有这段也能提交（校验只对编码任务生效）', async () => {
    const worker = await env.createAgent({ name: 'writer2' });
    const task = await env.taskService.delegate({
      title: '写报告',
      spec: '写。',
      assignee: worker.id,
      delegatedBy: 'human',
    });
    await env.taskService.ack({ taskId: task.id, agentId: worker.id, actor: `agent:${worker.id}` });
    fs.writeFileSync(taskDirLayout(task.dir).result, '状态：SUCCESS\n\n写完了。\n', 'utf8');
    const result = await env.taskService.submit({
      taskId: task.id,
      agentId: worker.id,
      actor: `agent:${worker.id}`,
    });
    assert.equal(result.success, true);
  });
});

describe('submit 干净度（§七、裁决点 6：不阻断，写事件，清理档自动降级 keep）', () => {
  it('脏工作区：提交照过，台账降级 keep + 原因，事件与 resultSubmitted 都如实记', async () => {
    const worker = await env.createAgent({ name: 'coder8' });
    initAndRegister('core');
    const task = await delegateCoding(worker, [{ name: 'core' }]);
    await env.taskService.ack({ taskId: task.id, agentId: worker.id, actor: `agent:${worker.id}` });
    const [row] = await ledger(task.id);

    // 制造脏现场：未提交改动 + 未跟踪文件
    const wt = row!.worktree_path;
    fs.writeFileSync(path.join(wt, 'uncommitted.txt'), '忘了提交\n', 'utf8');

    writeResult(task.dir, [
      { repoName: 'core', branch: row!.branch, baseCommit: row!.base_commit, head: git(['rev-parse', 'HEAD'], wt) },
    ]);
    const result = await env.taskService.submit({
      taskId: task.id,
      agentId: worker.id,
      actor: `agent:${worker.id}`,
    });
    assert.equal(result.success, true, '脏不阻断提交');

    // 台账：清理档降级 keep + 原因
    const [after] = await ledger(task.id);
    assert.equal(after!.cleanup_policy, 'keep');
    assert.match(after!.cleanup_note ?? '', /自动降级为 keep/);
    assert.match(after!.cleanup_note ?? '', /未提交改动/);

    // 事件：task.worktree.downgraded（"为什么留着"的如实记录）
    const [downgraded] = await env.eventLog.query({
      taskId: task.id,
      types: [TASK_EVENT_TYPES.worktreeDowngraded],
    });
    assert.ok(downgraded, '脏现场应有降级事件');
    assert.equal(downgraded.payload.previousPolicy, 'delete');
    assert.equal(downgraded.payload.downgradedTo, 'keep');

    // resultSubmitted 的验收视图也带干净度
    const [submitted] = await env.eventLog.query({
      taskId: task.id,
      types: [TASK_EVENT_TYPES.resultSubmitted],
    });
    assert.ok(submitted, '应有 resultSubmitted 事件');
    const cleanliness = (submitted.payload.worktreeCleanliness ?? []) as Array<{
      repoName: string;
      clean: boolean;
      detail: string;
    }>;
    assert.equal(cleanliness.length, 1);
    assert.equal(cleanliness[0]!.repoName, 'core');
    assert.equal(cleanliness[0]!.clean, false);
    assert.match(cleanliness[0]!.detail, /未提交改动/);
  });

  it('干净工作区：提交照过，清理档不动，没有降级事件', async () => {
    const worker = await env.createAgent({ name: 'coder9' });
    initAndRegister('core');
    const task = await delegateCoding(worker, [{ name: 'core' }]);
    await env.taskService.ack({ taskId: task.id, agentId: worker.id, actor: `agent:${worker.id}` });
    const [row] = await ledger(task.id);
    const wt = row!.worktree_path;
    // 提交一笔再 submit：工作区干净
    fs.writeFileSync(path.join(wt, 'util.ts'), 'export const x = 1;\n', 'utf8');
    git(['add', '.'], wt);
    git(['-c', 'user.email=t@example.com', '-c', 'user.name=t', 'commit', '-m', 'util'], wt);

    writeResult(task.dir, [
      { repoName: 'core', branch: row!.branch, baseCommit: row!.base_commit, head: git(['rev-parse', 'HEAD'], wt) },
    ]);
    const result = await env.taskService.submit({
      taskId: task.id,
      agentId: worker.id,
      actor: `agent:${worker.id}`,
    });
    assert.equal(result.success, true);

    const [after] = await ledger(task.id);
    assert.equal(after!.cleanup_policy, 'delete', '干净现场不降级');
    const downgraded = await env.eventLog.query({
      taskId: task.id,
      types: [TASK_EVENT_TYPES.worktreeDowngraded],
    });
    assert.equal(downgraded.length, 0);

    const [submitted] = await env.eventLog.query({
      taskId: task.id,
      types: [TASK_EVENT_TYPES.resultSubmitted],
    });
    assert.ok(submitted, '应有 resultSubmitted 事件');
    const cleanliness = submitted.payload.worktreeCleanliness as Array<{ repoName: string; clean: boolean }>;
    assert.deepEqual(
      cleanliness.map((c) => ({ repoName: c.repoName, clean: c.clean })),
      [{ repoName: 'core', clean: true }],
    );
  });
});

describe('重派/回炉幂等复用（§八：同 (taskId, repo) 不新建第二份现场）', () => {
  it('回炉重派后：台账仍一行、现场原样、Worker 的提交还在分支上', async () => {
    const worker = await env.createAgent({ name: 'coder10' });
    initAndRegister('core');
    const task = await delegateCoding(worker, [{ name: 'core' }]);
    await env.taskService.ack({ taskId: task.id, agentId: worker.id, actor: `agent:${worker.id}` });
    const [row] = await ledger(task.id);
    const wt = row!.worktree_path;

    // Worker 干了一笔并提交
    fs.writeFileSync(path.join(wt, 'v1.ts'), 'export const v = 1;\n', 'utf8');
    git(['add', '.'], wt);
    git(['-c', 'user.email=t@example.com', '-c', 'user.name=t', 'commit', '-m', 'v1'], wt);
    const headAfterV1 = git(['rev-parse', 'HEAD'], wt);

    writeResult(task.dir, [
      { repoName: 'core', branch: row!.branch, baseCommit: row!.base_commit, head: headAfterV1 },
    ]);
    await env.taskService.submit({ taskId: task.id, agentId: worker.id, actor: `agent:${worker.id}` });

    // 回炉：revision → assigned，内核重派
    await env.taskService.requestRevision({
      taskId: task.id,
      actor: 'human',
      reason: '还差一个测试，补上。',
    });
    const after = await env.taskService.get(task.id);
    assert.equal(after.status, 'assigned');

    // 幂等复用：不新建——台账仍一行、目录同一个、分支头没被动过
    const rows = await ledger(task.id);
    assert.equal(rows.length, 1);
    assert.equal(rows[0]!.worktree_path, wt);
    assert.ok(fs.existsSync(path.join(wt, 'v1.ts')), '回炉不该毁掉既有现场');
    assert.equal(git(['rev-parse', `refs/heads/coagent/task/${task.id}`], initAndRegisterRepoPath()), headAfterV1);
  });

  it('改派给新 Worker：现场移交不新建，派单消息再带一遍编码现场', async () => {
    const workerA = await env.createAgent({ name: 'coderA' });
    const workerB = await env.createAgent({ name: 'coderB' });
    const repo = initAndRegister('core');
    const task = await delegateCoding(workerA, [{ name: 'core' }]);
    const [row] = await ledger(task.id);

    await env.taskService.reassign({
      taskId: task.id,
      actor: 'human',
      assignee: workerB.id,
    });

    const rows = await ledger(task.id);
    assert.equal(rows.length, 1, '改派不新建第二份现场');
    assert.equal(rows[0]!.worktree_path, row!.worktree_path);
    assert.ok(fs.existsSync(row!.worktree_path));

    // 新 Worker 的派单消息里仍有 worktree 路径与分支（它从没见过原派单）
    const toB = env.delivered.filter((d) => d.agentId === workerB.id);
    const handoff = toB[toB.length - 1]!;
    assert.ok(handoff.message.text.includes(row!.worktree_path));
    assert.ok(handoff.message.text.includes(`coagent/task/${task.id}`));
    assert.ok(handoff.message.text.includes(row!.base_commit));
    assert.ok(git(['branch', '--list', 'coagent/task/*'], repo).split('\n').filter(Boolean).length === 1);
  });

  it('移交前健康复核：现场已坏的，改派照走但写 handoff_unhealthy 事件（P2-5 最小如实版本）', async () => {
    const workerA = await env.createAgent({ name: 'coderC' });
    const workerB = await env.createAgent({ name: 'coderD' });
    initAndRegister('core');
    const task = await delegateCoding(workerA, [{ name: 'core' }]);
    const [row] = await ledger(task.id);
    // 弄坏现场：目录没了（外部破坏/半删态）
    fs.rmSync(row!.worktree_path, { recursive: true, force: true });

    await env.taskService.reassign({
      taskId: task.id,
      actor: 'human',
      assignee: workerB.id,
    });

    // 警告不阻断改派
    assert.equal((await env.taskService.get(task.id)).assigneeAgentId, workerB.id);
    const [warn] = await env.eventLog.query({
      taskId: task.id,
      types: [TASK_EVENT_TYPES.worktreeHandoffUnhealthy],
    });
    assert.ok(warn, '现场不健康的移交应有 handoff_unhealthy 事件');
    assert.equal(warn.payload.repoName, 'core');
    assert.equal(warn.payload.worktreePath, row!.worktree_path);
    assert.match((warn.payload.problems as string[]).join('；'), /目录不存在/);
  });

  it('移交前健康复核：现场健康的改派没有警告事件', async () => {
    const workerA = await env.createAgent({ name: 'coderE' });
    const workerB = await env.createAgent({ name: 'coderF' });
    initAndRegister('core');
    const task = await delegateCoding(workerA, [{ name: 'core' }]);

    await env.taskService.reassign({
      taskId: task.id,
      actor: 'human',
      assignee: workerB.id,
    });

    const warnings = await env.eventLog.query({
      taskId: task.id,
      types: [TASK_EVENT_TYPES.worktreeHandoffUnhealthy],
    });
    assert.deepEqual(warnings, []);
  });
});

/** 取已登记仓库 core 的路径（断言分支头用）。 */
function initAndRegisterRepoPath(): string {
  return path.join(repoRoot, 'core');
}
