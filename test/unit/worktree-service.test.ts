import { describe, it, before, after, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { removeTempDir } from '../helpers/tmpdir.js';
import { createTestDb, type TestDb } from '../helpers/db.js';
import { CoagentError } from '../../src/shared/errors.js';
import {
  WorktreeService,
  assertWithinWorktreesRoot,
  worktreeBranchName,
  worktreePathFor,
  type WorktreeServiceOptions,
} from '../../src/kernel/worktrees/service.js';

/**
 * WorktreeService：07 号票核心。全部用临时目录里的**真 git**——
 * 预检五种错误、probe、长度预算、创建/base 三态、幂等复用、清理三档、
 * 降级、prune 兜底、rm 不出数据根、Windows 占用重试。
 */

let testDb: TestDb;

before(async () => {
  testDb = await createTestDb();
});

after(async () => {
  await testDb.close();
});

let dataRoot: string;
let worktreesRoot: string;

beforeEach(() => {
  dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent-wt-'));
  worktreesRoot = path.join(dataRoot, 'worktrees');
  fs.mkdirSync(worktreesRoot, { recursive: true });
});

afterEach(() => {
  removeTempDir(dataRoot);
});

function service(overrides: Partial<WorktreeServiceOptions> = {}): WorktreeService {
  return new WorktreeService({
    worktreesRoot,
    db: testDb.db,
    removeAttempts: 3,
    removeRetryDelayMs: 20,
    sleep: () => Promise.resolve(),
    ...overrides,
  });
}

function git(args: string[], cwd: string): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

/** git worktree list --porcelain 在 Windows 上印正斜杠路径，比对前必须归一。 */
const normPath = (p: string): string => path.resolve(p).toLowerCase();
function worktreeListed(repo: string, worktreePath: string): boolean {
  const wanted = normPath(worktreePath);
  return git(['worktree', 'list', '--porcelain'], repo)
    .split('\n')
    .filter((line) => line.startsWith('worktree '))
    .map((line) => normPath(line.slice('worktree '.length).trim()))
    .includes(wanted);
}

/** 建一个有一个提交的普通仓库。 */
function initRepo(name: string): string {
  const dir = path.join(dataRoot, name);
  fs.mkdirSync(dir, { recursive: true });
  git(['init', '-b', 'main'], dir);
  fs.writeFileSync(path.join(dir, 'README.md'), `# ${name}\n`, 'utf8');
  git(['add', '.'], dir);
  git(['-c', 'user.email=t@example.com', '-c', 'user.name=t', 'commit', '-m', 'init'], dir);
  return dir;
}

let taskSeq = 0;
function nextTaskId(): string {
  taskSeq += 1;
  return `tsk_wt${String(taskSeq).padStart(3, '0')}`;
}

describe('git probe：先探再用（§十三.4）', () => {
  it('probe 失败报 precondition_failed，文案说清编码任务需要 git、非编码任务不受影响', async () => {
    const repo = initRepo('core');
    const svc = service({ command: 'definitely-not-a-git-binary-07' });
    await assert.rejects(
      svc.create({ taskId: nextTaskId(), repoName: 'core', repoPath: repo }),
      (error: unknown) => {
        assert.ok(error instanceof CoagentError);
        assert.equal(error.code, 'precondition_failed');
        assert.match(error.message, /编码任务需要 git/);
        assert.match(error.message, /非编码任务不受影响/);
        return true;
      },
    );
  });
});

describe('预检五种错误，逐种文案（§五结论 4）', () => {
  it('注册路径不存在 → precondition_failed', async () => {
    const missing = path.join(dataRoot, 'not-cloned');
    await assert.rejects(
      service().create({ taskId: nextTaskId(), repoName: 'core', repoPath: missing }),
      (error: unknown) => {
        assert.ok(error instanceof CoagentError);
        assert.equal(error.code, 'precondition_failed');
        assert.match(error.message, /注册仓库路径不存在/);
        return true;
      },
    );
  });

  it('不是 git 仓库 → precondition_failed', async () => {
    const plain = path.join(dataRoot, 'plain-dir');
    fs.mkdirSync(plain, { recursive: true });
    await assert.rejects(
      service().create({ taskId: nextTaskId(), repoName: 'core', repoPath: plain }),
      (error: unknown) => {
        assert.ok(error instanceof CoagentError);
        assert.equal(error.code, 'precondition_failed');
        assert.match(error.message, /不是一个 git 仓库/);
        return true;
      },
    );
  });

  it('merge 中途 → conflict，文案教 --continue/--abort', async () => {
    const repo = initRepo('core');
    // 真做一个冲突中的 merge，不靠手摆标记文件
    git(['checkout', '-b', 'side'], repo);
    fs.writeFileSync(path.join(repo, 'README.md'), 'side\n', 'utf8');
    git(['-c', 'user.email=t@example.com', '-c', 'user.name=t', 'commit', '-am', 'side'], repo);
    git(['checkout', 'main'], repo);
    fs.writeFileSync(path.join(repo, 'README.md'), 'main\n', 'utf8');
    git(['-c', 'user.email=t@example.com', '-c', 'user.name=t', 'commit', '-am', 'main'], repo);
    assert.throws(() => git(['merge', 'side'], repo));
    await assert.rejects(
      service().create({ taskId: nextTaskId(), repoName: 'core', repoPath: repo }),
      (error: unknown) => {
        assert.ok(error instanceof CoagentError);
        assert.equal(error.code, 'conflict');
        assert.match(error.message, /merge 中途/);
        return true;
      },
    );
  });

  it('rebase 中途 → conflict', async () => {
    const repo = initRepo('core');
    fs.mkdirSync(path.join(repo, '.git', 'rebase-merge'), { recursive: true });
    await assert.rejects(
      service().create({ taskId: nextTaskId(), repoName: 'core', repoPath: repo }),
      (error: unknown) => {
        assert.ok(error instanceof CoagentError);
        assert.equal(error.code, 'conflict');
        assert.match(error.message, /rebase 中途/);
        return true;
      },
    );
  });

  it('bare 仓库 → precondition_failed', async () => {
    const bare = path.join(dataRoot, 'bare.git');
    fs.mkdirSync(bare, { recursive: true });
    git(['init', '--bare', '-b', 'main'], bare);
    await assert.rejects(
      service().create({ taskId: nextTaskId(), repoName: 'core', repoPath: bare }),
      (error: unknown) => {
        assert.ok(error instanceof CoagentError);
        assert.equal(error.code, 'precondition_failed');
        assert.match(error.message, /裸仓库/);
        return true;
      },
    );
  });

  it('一个提交都没有 → precondition_failed', async () => {
    const empty = path.join(dataRoot, 'empty-repo');
    fs.mkdirSync(empty, { recursive: true });
    git(['init', '-b', 'main'], empty);
    await assert.rejects(
      service().create({ taskId: nextTaskId(), repoName: 'core', repoPath: empty }),
      (error: unknown) => {
        assert.ok(error instanceof CoagentError);
        assert.equal(error.code, 'precondition_failed');
        assert.match(error.message, /还没有任何提交/);
        return true;
      },
    );
  });
});

describe('Windows 路径长度预算（§六、§十三.6）', () => {
  it('估算超限时在建之前拦下，中文错，不起 git 进程', async () => {
    const repo = initRepo('core');
    const taskId = nextTaskId();
    const svc = service({ platform: 'win32', pathLengthLimit: 10, repoDepthAllowance: 150 });
    await assert.rejects(
      svc.create({ taskId, repoName: 'core', repoPath: repo }),
      (error: unknown) => {
        assert.ok(error instanceof CoagentError);
        assert.equal(error.code, 'precondition_failed');
        assert.match(error.message, /路径长度预算超支/);
        assert.match(error.message, /MAX_PATH/);
        return true;
      },
    );
    // 没有落台账、没有建目录
    assert.equal(fs.existsSync(path.join(worktreesRoot, taskId)), false);
  });
});

describe('创建：落点/分支/base（§六、裁决点 7）', () => {
  it('不指定 base → 无 origin/HEAD 退回当前 HEAD，实际用的 base 如实返回', async () => {
    const repo = initRepo('core');
    const taskId = nextTaskId();
    const result = await service().create({ taskId, repoName: 'core', repoPath: repo });
    assert.equal(result.reused, false);
    assert.equal(result.base, 'HEAD');
    assert.equal(result.baseCommit, git(['rev-parse', 'HEAD'], repo));
    const expected = path.join(worktreesRoot, taskId, 'core');
    assert.equal(result.record.worktreePath, expected);
    assert.equal(result.record.branch, `coagent/task/${taskId}`);
    assert.equal(result.record.state, 'active');
    assert.equal(result.record.cleanupPolicy, 'delete');
    assert.ok(fs.existsSync(path.join(expected, 'README.md')));
    // 分支真的建出来了，且指着 base
    assert.equal(
      git(['rev-parse', `refs/heads/coagent/task/${taskId}`], repo),
      result.baseCommit,
    );
  });

  it('显式 base → 用显式值，分支指着它', async () => {
    const repo = initRepo('core');
    const first = git(['rev-parse', 'HEAD'], repo);
    fs.writeFileSync(path.join(repo, 'second.txt'), '2\n', 'utf8');
    git(['add', '.'], repo);
    git(['-c', 'user.email=t@example.com', '-c', 'user.name=t', 'commit', '-m', 'second'], repo);
    const taskId = nextTaskId();
    const result = await service().create({ taskId, repoName: 'core', repoPath: repo, base: first });
    assert.equal(result.base, first);
    assert.equal(result.baseCommit, first);
    assert.equal(git(['rev-parse', `refs/heads/coagent/task/${taskId}`], repo), first);
    // worktree 里是 base 时刻的内容（second.txt 不存在）
    assert.equal(fs.existsSync(path.join(worktreesRoot, taskId, 'core', 'second.txt')), false);
  });

  it('显式 base 解析不到 → invalid_request，不静默换 base', async () => {
    const repo = initRepo('core');
    await assert.rejects(
      service().create({
        taskId: nextTaskId(),
        repoName: 'core',
        repoPath: repo,
        base: 'no-such-ref',
      }),
      (error: unknown) => {
        assert.ok(error instanceof CoagentError);
        assert.equal(error.code, 'invalid_request');
        assert.match(error.message, /解析不到一个提交/);
        return true;
      },
    );
  });

  it('有 origin/HEAD → 默认 base 取仓库默认分支', async () => {
    const origin = initRepo('origin-repo');
    const clone = path.join(dataRoot, 'clone');
    git(['clone', origin, clone], dataRoot);
    const taskId = nextTaskId();
    const result = await service().create({ taskId, repoName: 'core', repoPath: clone });
    assert.equal(result.base, 'origin/main');
    assert.equal(result.baseCommit, git(['rev-parse', 'origin/main'], clone));
  });

  it('不动用户的 HEAD/当前分支：源仓库原地不动', async () => {
    const repo = initRepo('core');
    const before = git(['rev-parse', 'HEAD'], repo);
    const beforeBranch = git(['branch', '--show-current'], repo);
    await service().create({ taskId: nextTaskId(), repoName: 'core', repoPath: repo });
    assert.equal(git(['rev-parse', 'HEAD'], repo), before);
    assert.equal(git(['branch', '--show-current'], repo), beforeBranch);
  });
});

describe('幂等复用与跨仓库（§八）', () => {
  it('二次调用同 (taskId, repoName)：同路径同分支，不新建，不重置分支', async () => {
    const repo = initRepo('core');
    const taskId = nextTaskId();
    const svc = service();
    const first = await svc.create({ taskId, repoName: 'core', repoPath: repo });
    // 在 worktree 里提交一笔，二次 create 绝不该把它重置掉
    const wt = first.record.worktreePath;
    fs.writeFileSync(path.join(wt, 'progress.txt'), 'wip\n', 'utf8');
    git(['add', '.'], wt);
    git(['-c', 'user.email=t@example.com', '-c', 'user.name=t', 'commit', '-m', 'wip'], wt);
    const headAfterCommit = git(['rev-parse', 'HEAD'], wt);

    const second = await svc.create({ taskId, repoName: 'core', repoPath: repo });
    assert.equal(second.reused, true);
    assert.equal(second.record.worktreePath, first.record.worktreePath);
    assert.equal(second.record.branch, first.record.branch);
    assert.equal(git(['rev-parse', `refs/heads/coagent/task/${taskId}`], repo), headAfterCommit);
    // 全仓库只有一条 coagent 分支
    const branches = git(['branch', '--list', 'coagent/task/*'], repo).split('\n').filter(Boolean);
    assert.equal(branches.length, 1);
  });

  it('台账有记录但现场不健康 → conflict，不假装复用', async () => {
    const repo = initRepo('core');
    const taskId = nextTaskId();
    const svc = service();
    const first = await svc.create({ taskId, repoName: 'core', repoPath: repo });
    // 外部把目录删了 → 不健康
    fs.rmSync(first.record.worktreePath, { recursive: true, force: true });
    await assert.rejects(svc.create({ taskId, repoName: 'core', repoPath: repo }), (error: unknown) => {
      assert.ok(error instanceof CoagentError);
      assert.equal(error.code, 'conflict');
      assert.match(error.message, /现场不健康/);
      return true;
    });
  });

  it('跨仓库任务：同 taskId 两个 repoName 并存', async () => {
    const core = initRepo('core');
    const web = initRepo('web');
    const taskId = nextTaskId();
    const svc = service();
    const a = await svc.create({ taskId, repoName: 'core', repoPath: core });
    const b = await svc.create({ taskId, repoName: 'web', repoPath: web });
    assert.notEqual(a.record.worktreePath, b.record.worktreePath);
    assert.ok(fs.existsSync(a.record.worktreePath));
    assert.ok(fs.existsSync(b.record.worktreePath));
    // 两条分支各在各家
    assert.equal(git(['branch', '--show-current'], a.record.worktreePath), `coagent/task/${taskId}`);
    assert.equal(git(['branch', '--show-current'], b.record.worktreePath), `coagent/task/${taskId}`);
  });

  it('taskId/repoName 含路径分隔符 → invalid_request（路径逃逸第一道）', async () => {
    const repo = initRepo('core');
    await assert.rejects(
      service().create({ taskId: '../evil', repoName: 'core', repoPath: repo }),
      (error: unknown) => {
        assert.ok(error instanceof CoagentError);
        assert.equal(error.code, 'invalid_request');
        return true;
      },
    );
    await assert.rejects(
      service().create({ taskId: nextTaskId(), repoName: 'a/b', repoPath: repo }),
      (error: unknown) => {
        assert.ok(error instanceof CoagentError);
        assert.equal(error.code, 'invalid_request');
        return true;
      },
    );
  });
});

describe('清理三档与降级（§十三.7、裁决点 5/6）', () => {
  it('delete 档：干净工作区真删，登记同步清，台账 removed + head 坐标', async () => {
    const repo = initRepo('core');
    const taskId = nextTaskId();
    const svc = service();
    const created = await svc.create({ taskId, repoName: 'core', repoPath: repo });
    const wt = created.record.worktreePath;
    // 提交一笔，head 应被记录下来
    fs.writeFileSync(path.join(wt, 'done.txt'), 'done\n', 'utf8');
    git(['add', '.'], wt);
    git(['-c', 'user.email=t@example.com', '-c', 'user.name=t', 'commit', '-m', 'done'], wt);
    const head = git(['rev-parse', 'HEAD'], wt);

    const result = await svc.cleanup({ taskId, repoName: 'core' });
    assert.equal(result.policy, 'delete');
    assert.equal(result.downgraded, false);
    assert.equal(result.removed, true);
    assert.equal(fs.existsSync(wt), false);
    // 源仓库的 worktree 登记里没有它了
    assert.equal(worktreeListed(repo, wt), false);
    assert.equal(result.record.state, 'removed');
    assert.equal(result.record.headCommit, head);
    // 分支留在源仓库里（交付物的存放处，合并是人的动作）
    assert.equal(git(['rev-parse', `refs/heads/coagent/task/${taskId}`], repo), head);
    // 幂等：再清一次不报错
    const again = await svc.cleanup({ taskId, repoName: 'core' });
    assert.equal(again.removed, true);
    assert.equal(again.record.state, 'removed');
  });

  it('keep 档：现场原地保留，台账 kept', async () => {
    const repo = initRepo('core');
    const taskId = nextTaskId();
    const svc = service();
    const created = await svc.create({ taskId, repoName: 'core', repoPath: repo });
    const result = await svc.cleanup({ taskId, repoName: 'core', policy: 'keep' });
    assert.equal(result.removed, false);
    assert.equal(result.record.state, 'kept');
    assert.ok(fs.existsSync(created.record.worktreePath));
  });

  it('archive 档：打包留在任务目录（无 .git 元数据），本体移除', async () => {
    const repo = initRepo('core');
    const taskId = nextTaskId();
    const taskDir = path.join(dataRoot, 'tasks', taskId);
    const svc = service();
    const created = await svc.create({ taskId, repoName: 'core', repoPath: repo });
    const wt = created.record.worktreePath;
    fs.writeFileSync(path.join(wt, 'note.md'), '留证\n', 'utf8');
    git(['add', '.'], wt);
    git(['-c', 'user.email=t@example.com', '-c', 'user.name=t', 'commit', '-m', 'note'], wt);

    const result = await svc.cleanup({ taskId, repoName: 'core', policy: 'archive', taskDir });
    assert.equal(result.policy, 'archive');
    assert.equal(result.removed, true);
    assert.ok(result.archivePath !== null);
    assert.ok(fs.existsSync(path.join(result.archivePath!, 'note.md')));
    assert.equal(fs.existsSync(path.join(result.archivePath!, '.git')), false);
    assert.equal(fs.existsSync(wt), false);
    assert.equal(result.record.state, 'archived');
    assert.match(result.record.cleanupNote ?? '', /已打包到/);
  });

  it('archive 档缺 taskDir → invalid_request', async () => {
    const repo = initRepo('core');
    const taskId = nextTaskId();
    const svc = service();
    await svc.create({ taskId, repoName: 'core', repoPath: repo });
    await assert.rejects(
      svc.cleanup({ taskId, repoName: 'core', policy: 'archive' }),
      (error: unknown) => {
        assert.ok(error instanceof CoagentError);
        assert.equal(error.code, 'invalid_request');
        assert.match(error.message, /taskDir/);
        return true;
      },
    );
  });

  it('脏工作区：delete 自动降级 keep，原因如实，提交后可再删', async () => {
    const repo = initRepo('core');
    const taskId = nextTaskId();
    const svc = service();
    const created = await svc.create({ taskId, repoName: 'core', repoPath: repo });
    const wt = created.record.worktreePath;
    fs.writeFileSync(path.join(wt, 'uncommitted.txt'), '还没提交\n', 'utf8');

    const dirty = await svc.cleanup({ taskId, repoName: 'core' });
    assert.equal(dirty.policy, 'keep');
    assert.equal(dirty.downgraded, true);
    assert.match(dirty.downgradeReason ?? '', /自动降级为 keep/);
    assert.match(dirty.downgradeReason ?? '', /未提交改动/);
    assert.equal(dirty.removed, false);
    assert.ok(fs.existsSync(wt));
    assert.equal(dirty.record.state, 'kept');
    assert.match(dirty.record.cleanupNote ?? '', /降级/);

    // 提交之后再清，真删
    git(['add', '.'], wt);
    git(['-c', 'user.email=t@example.com', '-c', 'user.name=t', 'commit', '-m', 'commit it'], wt);
    const clean = await svc.cleanup({ taskId, repoName: 'core' });
    assert.equal(clean.policy, 'delete');
    assert.equal(clean.downgraded, false);
    assert.equal(clean.removed, true);
    assert.equal(fs.existsSync(wt), false);
  });

  it('目录被外部删掉 → 补 prune 清悬挂登记，不算失败', async () => {
    const repo = initRepo('core');
    const taskId = nextTaskId();
    const svc = service();
    const created = await svc.create({ taskId, repoName: 'core', repoPath: repo });
    fs.rmSync(created.record.worktreePath, { recursive: true, force: true });
    // 此刻源仓库里还挂着指向已消失目录的登记
    assert.ok(worktreeListed(repo, created.record.worktreePath));

    const result = await svc.cleanup({ taskId, repoName: 'core' });
    assert.equal(result.removed, true);
    assert.equal(result.record.state, 'removed');
    assert.equal(worktreeListed(repo, created.record.worktreePath), false);
  });
});

describe('rm 永不出数据根（§六，不可绕过的检查）', () => {
  it('断言本身：根外、根本身都拒绝，根内放行', () => {
    const root = path.join(dataRoot, 'worktrees');
    assert.throws(() => assertWithinWorktreesRoot(root, path.join(dataRoot, 'elsewhere')), (error: unknown) => {
      assert.ok(error instanceof CoagentError);
      assert.equal(error.code, 'invalid_request');
      assert.match(error.message, /永不出数据根/);
      return true;
    });
    assert.throws(() => assertWithinWorktreesRoot(root, root));
    assert.throws(() => assertWithinWorktreesRoot(root, path.join(root, '..', 'escape')));
    const inside = assertWithinWorktreesRoot(root, path.join(root, 'tsk_x', 'core'));
    assert.ok(inside.startsWith(path.resolve(root)));
  });

  it('台账里的路径被篡改成根外 → cleanup 拒绝且什么都不删', async () => {
    const repo = initRepo('core');
    const taskId = nextTaskId();
    const svc = service();
    const created = await svc.create({ taskId, repoName: 'core', repoPath: repo });
    // 直接把台账里的 worktree_path 改成数据根外（模拟写坏的台账/恶意输入）
    const outside = path.join(dataRoot, 'user-stuff');
    fs.mkdirSync(outside, { recursive: true });
    fs.writeFileSync(path.join(outside, 'precious.txt'), '别删我\n', 'utf8');
    await testDb.db.query(`UPDATE task_worktrees SET worktree_path = $1 WHERE task_id = $2`, [
      outside,
      taskId,
    ]);
    await assert.rejects(svc.cleanup({ taskId, repoName: 'core' }), (error: unknown) => {
      assert.ok(error instanceof CoagentError);
      assert.equal(error.code, 'invalid_request');
      assert.match(error.message, /永不出数据根/);
      return true;
    });
    assert.ok(fs.existsSync(path.join(outside, 'precious.txt')));
    // 真实现场也还在（cleanup 在断言处就停了）
    assert.ok(fs.existsSync(created.record.worktreePath));
  });
});

describe('Windows 文件占用重试（§十三.7）', () => {
  it('占用中清理失败落 cleanup_failed 可见记录；解除占用后重清成功', { skip: process.platform !== 'win32' }, async () => {
    const repo = initRepo('core');
    const taskId = nextTaskId();
    const svc = service({ removeAttempts: 3, removeRetryDelayMs: 30 });
    const created = await svc.create({ taskId, repoName: 'core', repoPath: repo });
    const wt = created.record.worktreePath;
    // Windows 上 Node 打开文件默认带 delete 共享（libuv），锁不住；可靠的占用是
    // 让另一个进程以 FileShare.Read（不许删、许读）捏住文件——git worktree remove
    // 的删除会被挡，而 status --porcelain 的读不受影响。
    // worktree 里的每个文件都得捏住（含 .git 指针文件）：漏捏的会被 git 先删掉，
    // 现场变成"半删"状态，那就不是这条用例要验的形态了。
    const { spawn } = await import('node:child_process');
    const q = (p: string): string => `'${p.replace(/'/g, "''")}'`;
    const victims = [path.join(wt, 'README.md'), path.join(wt, '.git')].map(q).join(', ');
    const holder = spawn(
      'powershell.exe',
      [
        '-NoProfile',
        '-Command',
        `$fs = @(${victims}) | ForEach-Object { [System.IO.File]::Open($_, 'Open', 'Read', 'Read') }; Start-Sleep 60`,
      ],
      { stdio: 'ignore' },
    );
    // 等它真把文件捏住（Start-Sleep 只在那之后才开始）
    await new Promise((resolve) => setTimeout(resolve, 800));
    try {
      await assert.rejects(svc.cleanup({ taskId, repoName: 'core' }), (error: unknown) => {
        assert.ok(error instanceof CoagentError);
        assert.equal(error.code, 'internal');
        assert.match(error.message, /清理 worktree 失败/);
        assert.match(error.message, /cleanup_failed/);
        return true;
      });
      const row = await testDb.db.query<{ state: string; last_error: string | null }>(
        `SELECT state, last_error FROM task_worktrees WHERE task_id = $1`,
        [taskId],
      );
      assert.equal(row.rows[0]!.state, 'cleanup_failed');
      assert.ok(row.rows[0]!.last_error !== null && row.rows[0]!.last_error.length > 0);
    } finally {
      holder.kill();
      await new Promise<void>((resolve) => {
        if (holder.exitCode !== null) return resolve();
        holder.once('exit', () => resolve());
      });
    }
    const retry = await svc.cleanup({ taskId, repoName: 'core' });
    assert.equal(retry.removed, true);
    assert.equal(retry.record.state, 'removed');
    assert.equal(fs.existsSync(wt), false);
  });

  it('POSIX 对称版：只读权限导致清理失败落 cleanup_failed；恢复权限后重清成功', { skip: process.platform === 'win32' }, async () => {
    const repo = initRepo('core');
    const taskId = nextTaskId();
    const svc = service({ removeAttempts: 3, removeRetryDelayMs: 30 });
    const created = await svc.create({ taskId, repoName: 'core', repoPath: repo });
    const wt = created.record.worktreePath;
    // POSIX 没有 Windows 的强制文件锁，"占用"的对应形态是权限：把整棵 worktree
    // 树改成只读，git worktree remove 的删除会被 EACCES 挡住；恢复可写后重清。
    // 注意：以 root 跑测试时权限不拦删除，这条用例会失败——CI 不该用 root 跑。
    const chmodTree = (dir: string, mode: number): void => {
      if (!fs.existsSync(dir)) return;
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const p = path.join(dir, entry.name);
        if (entry.isDirectory()) chmodTree(p, mode);
        else fs.chmodSync(p, mode);
      }
      fs.chmodSync(dir, mode);
    };
    chmodTree(wt, 0o555);
    try {
      await assert.rejects(svc.cleanup({ taskId, repoName: 'core' }), (error: unknown) => {
        assert.ok(error instanceof CoagentError);
        assert.equal(error.code, 'internal');
        assert.match(error.message, /清理 worktree 失败/);
        assert.match(error.message, /cleanup_failed/);
        return true;
      });
      const row = await testDb.db.query<{ state: string; last_error: string | null }>(
        `SELECT state, last_error FROM task_worktrees WHERE task_id = $1`,
        [taskId],
      );
      assert.equal(row.rows[0]!.state, 'cleanup_failed');
      assert.ok(row.rows[0]!.last_error !== null && row.rows[0]!.last_error.length > 0);
    } finally {
      chmodTree(wt, 0o755);
    }
    const retry = await svc.cleanup({ taskId, repoName: 'core' });
    assert.equal(retry.removed, true);
    assert.equal(retry.record.state, 'removed');
    assert.equal(fs.existsSync(wt), false);
  });
});

describe('路径与分支命名辅助', () => {
  it('worktreePathFor / worktreeBranchName 的形状', () => {
    assert.equal(worktreeBranchName('tsk_001'), 'coagent/task/tsk_001');
    const p = worktreePathFor(worktreesRoot, 'tsk_001', 'core');
    assert.equal(p, path.join(path.resolve(worktreesRoot), 'tsk_001', 'core'));
    assert.throws(() => worktreeBranchName('a/b'));
    assert.throws(() => worktreePathFor(worktreesRoot, 'tsk_001', '..'));
  });
});
