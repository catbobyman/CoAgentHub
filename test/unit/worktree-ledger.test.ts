import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createTestDb, type TestDb } from '../helpers/db.js';
import { MIGRATIONS } from '../../src/kernel/db/migrations.js';
import { CoagentError } from '../../src/shared/errors.js';
import { TaskWorktreeStore } from '../../src/kernel/worktrees/store.js';

/**
 * worktree 台账：迁移 010_task_worktrees 的升级验证 + TaskWorktreeStore 的 CRUD。
 * 写法照 test/helpers/db.ts 的 PGlite 路线（与事件日志等既有 DB 测试同一套）。
 */

let testDb: TestDb;
let store: TaskWorktreeStore;

before(async () => {
  testDb = await createTestDb();
  store = new TaskWorktreeStore(testDb.db);
});

after(async () => {
  await testDb.close();
});

describe('迁移 010_task_worktrees', () => {
  it('按序号追加且严格递增', () => {
    const versions = MIGRATIONS.map((m) => m.version);
    // 断言"它在册"而不是"它排最后"：钉死末位的话，此后每加一条迁移都要来改这一行，
    // 而这条断言真正要守的是**序号严格递增**（乱序 = 新库与老库的迁移历史不同）。
    assert.ok(versions.includes('010_task_worktrees'));
    const numbers = versions.map((v) => Number(v.slice(0, 3)));
    for (let i = 1; i < numbers.length; i++) {
      assert.ok(numbers[i]! > numbers[i - 1]!, `${versions[i]} 应严格大于 ${versions[i - 1]}`);
    }
  });

  it('升级后表存在，列齐（task_id/repo_name/.../state/cleanup_policy/时间戳）', async () => {
    const { rows } = await testDb.db.query<{ column_name: string }>(
      `SELECT column_name FROM information_schema.columns WHERE table_name = 'task_worktrees'`,
    );
    const columns = new Set(rows.map((r) => r.column_name));
    for (const expected of [
      'task_id',
      'repo_name',
      'repo_path',
      'worktree_path',
      'branch',
      'base_commit',
      'head_commit',
      'state',
      'cleanup_policy',
      'cleanup_note',
      'last_error',
      'created_at',
      'updated_at',
    ]) {
      assert.ok(columns.has(expected), `缺列 ${expected}`);
    }
    // tasks 表没有被加 repo 列（跨仓库一对多，设计 §十三.5）
    const tasks = await testDb.db.query<{ column_name: string }>(
      `SELECT column_name FROM information_schema.columns WHERE table_name = 'tasks'`,
    );
    assert.equal(tasks.rows.some((r) => r.column_name === 'repo_name'), false);
    assert.equal(tasks.rows.some((r) => r.column_name.startsWith('repo')), false);
  });
});

describe('TaskWorktreeStore CRUD', () => {
  const base = {
    taskId: 'tsk_ledger001',
    repoName: 'core',
    repoPath: '/repos/core',
    worktreePath: '/data/worktrees/tsk_ledger001/core',
    branch: 'coagent/task/tsk_ledger001',
    baseCommit: 'a'.repeat(40),
    cleanupPolicy: 'delete' as const,
  };

  it('create → get 回读，默认 active / head 为空', async () => {
    const created = await store.create(base);
    assert.equal(created.state, 'active');
    assert.equal(created.headCommit, null);
    assert.equal(created.cleanupPolicy, 'delete');
    assert.ok(created.createdAt.length > 0);

    const fetched = await store.get(base.taskId, base.repoName);
    assert.ok(fetched !== null);
    assert.equal(fetched.worktreePath, base.worktreePath);
    assert.equal(fetched.baseCommit, base.baseCommit);
  });

  it('同 (task_id, repo_name) 重复 create → conflict 中文错，不裸抛 DB 原生错', async () => {
    await assert.rejects(store.create(base), (error: unknown) => {
      assert.ok(error instanceof CoagentError, '应包装成 CoagentError，而不是 PG 原生错');
      assert.equal(error.code, 'conflict');
      assert.match(error.message, /已存在/);
      assert.match(error.message, /core/);
      assert.match(error.message, /tsk_ledger001/);
      return true;
    });
  });

  it('同 taskId 第二行（跨仓库）→ listByTask 两行', async () => {
    await store.create({ ...base, repoName: 'web', worktreePath: '/data/worktrees/tsk_ledger001/web' });
    const rows = await store.listByTask(base.taskId);
    assert.deepEqual(
      rows.map((r) => r.repoName),
      ['core', 'web'],
    );
  });

  it('get 查不到 → null', async () => {
    assert.equal(await store.get('tsk_nope', 'core'), null);
  });

  it('update 推进状态与各字段', async () => {
    const updated = await store.update(base.taskId, 'core', {
      state: 'kept',
      headCommit: 'b'.repeat(40),
      cleanupNote: '工作区脏，delete 自动降级为 keep',
    });
    assert.equal(updated.state, 'kept');
    assert.equal(updated.headCommit, 'b'.repeat(40));
    assert.equal(updated.cleanupNote, '工作区脏，delete 自动降级为 keep');
    assert.ok(updated.updatedAt >= updated.createdAt);

    const failed = await store.update(base.taskId, 'core', {
      state: 'cleanup_failed',
      lastError: 'EBUSY: 文件被占用',
    });
    assert.equal(failed.state, 'cleanup_failed');
    assert.equal(failed.lastError, 'EBUSY: 文件被占用');
    // 没给的字段不动
    assert.equal(failed.cleanupNote, '工作区脏，delete 自动降级为 keep');
  });

  it('update 不存在的行 → not_found', async () => {
    await assert.rejects(
      store.update('tsk_nope', 'core', { state: 'removed' }),
      (error: unknown) => {
        assert.ok(error instanceof CoagentError);
        assert.equal(error.code, 'not_found');
        return true;
      },
    );
  });
});
