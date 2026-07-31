import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  createTaskTestEnv,
  type TaskTestEnv,
} from '../helpers/task-env.js';
import { TASK_EVENT_TYPES } from '../../src/kernel/tasks/events.js';
import type { AppendEventInput, KernelEvent } from '../../src/kernel/events/types.js';
import { CoagentError } from '../../src/shared/errors.js';
import { createTaskDirectory } from '../../src/kernel/tasks/directory.js';

describe('任务物化失败补偿（Ticket 19）', () => {
  let env: TaskTestEnv;

  beforeEach(async () => {
    env = await createTaskTestEnv();
  });

  afterEach(async () => {
    await env.close();
  });

  it('createTaskDirectory 物化与清理同时失败时如实报告仍保留半成品目录', () => {
    const dir = path.join(env.tasksRoot, 'partial-directory-retained');
    const primary = new Error('注入：plan.md 无法写入');
    const cleanup = new Error('注入：半成品目录无法清理');
    const originalWriteFileSync = fs.writeFileSync;
    const originalRmSync = fs.rmSync;
    fs.writeFileSync = ((file: unknown, ...args: unknown[]) => {
      if (typeof file === 'string' && path.basename(file) === 'plan.md') throw primary;
      return Reflect.apply(originalWriteFileSync, fs, [file, ...args]);
    }) as typeof fs.writeFileSync;
    fs.rmSync = ((target: unknown, ...args: unknown[]) => {
      if (target === dir) throw cleanup;
      return Reflect.apply(originalRmSync, fs, [target, ...args]);
    }) as typeof fs.rmSync;

    try {
      assert.throws(
        () =>
          createTaskDirectory(dir, {
            title: '物化失败目录',
            spec: '清理失败必须向调用方暴露残留现场。',
            delegatedBy: 'human',
          }),
        (error: unknown) => {
          assert.ok(error instanceof CoagentError);
          assert.equal(error.code, 'internal');
          assert.match(error.message, /plan\.md 无法写入/);
          assert.match(error.message, /半成品目录无法清理/);
          assert.match(error.message, /半成品目录仍保留/);
          assert.equal(error.details?.dir, dir);
          assert.equal(error.details?.primaryError, primary.message);
          assert.equal(error.details?.cleanupError, cleanup.message);
          assert.equal(error.details?.partialDirectoryRetained, true);
          assert.equal(error.details?.rolledBack, false);
          return true;
        },
      );
      assert.ok(fs.existsSync(dir), '清理失败后目录确实仍在，错误不得谎报已回滚');
    } finally {
      fs.writeFileSync = originalWriteFileSync;
      fs.rmSync = originalRmSync;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('create 构造目录中途失败时保留原错误，且不留下任务记录或半成品目录', async () => {
    const injected = new Error('注入：plan.md 无法写入');
    const originalWriteFileSync = fs.writeFileSync;
    fs.writeFileSync = ((file: unknown, ...args: unknown[]) => {
      if (typeof file === 'string' && path.basename(file) === 'plan.md') {
        throw injected;
      }
      return Reflect.apply(originalWriteFileSync, fs, [file, ...args]);
    }) as typeof fs.writeFileSync;

    try {
      await assert.rejects(
        env.taskService.create({
          title: '不能留下半成品',
          spec: '即使写盘失败也不能留下孤儿目录。',
          delegatedBy: 'human',
        }),
        (error: unknown) => {
          assert.equal(error, injected, '补偿不能用清理异常覆盖原始失败');
          return true;
        },
      );
    } finally {
      fs.writeFileSync = originalWriteFileSync;
    }

    assert.deepEqual(await env.taskService.list(), []);
    assert.deepEqual(
      fs.readdirSync(env.tasksRoot),
      [],
      'createTaskDirectory 失败前尚未登记外层 undo，也必须自行清理半成品目录',
    );
  });

  it('delegate 构造目录中途失败时也不留下任务、空间或半成品目录', async () => {
    const worker = await env.createAgent({ name: 'materialize-worker' });
    const injected = new Error('注入：delegate 的 plan.md 无法写入');
    const originalWriteFileSync = fs.writeFileSync;
    fs.writeFileSync = ((file: unknown, ...args: unknown[]) => {
      if (typeof file === 'string' && path.basename(file) === 'plan.md') {
        throw injected;
      }
      return Reflect.apply(originalWriteFileSync, fs, [file, ...args]);
    }) as typeof fs.writeFileSync;

    try {
      await assert.rejects(
        env.taskService.delegate({
          title: '派单也不能留下半成品',
          spec: '写盘失败后任务现场应完全消失。',
          assignee: worker.id,
          delegatedBy: 'human',
        }),
        (error: unknown) => {
          assert.equal(error, injected);
          return true;
        },
      );
    } finally {
      fs.writeFileSync = originalWriteFileSync;
    }

    assert.deepEqual(await env.taskService.list(), []);
    assert.deepEqual(fs.readdirSync(env.tasksRoot), []);
    const spaces = await env.spaceService.list({ kind: 'task_thread', limit: 20 });
    assert.deepEqual(spaces, []);
  });

  it('delegate 的清理失败时不会谎报全部回滚', async () => {
    const worker = await env.createAgent({ name: 'delegate-cleanup-worker' });
    const primary = new Error('注入：delegate created 事件失败');
    const cleanup = new Error('注入：delegate 空间清理失败');
    const originalAppend = env.eventLog.append.bind(env.eventLog);
    const originalHardDelete = env.spaceService.hardDeleteSpaceForRollback.bind(env.spaceService);
    let failed = false;
    env.eventLog.append = (async (input: AppendEventInput): Promise<KernelEvent> => {
      if (!failed && input.type === TASK_EVENT_TYPES.created) {
        failed = true;
        throw primary;
      }
      return originalAppend(input);
    }) as typeof env.eventLog.append;
    env.spaceService.hardDeleteSpaceForRollback = async () => {
      throw cleanup;
    };

    try {
      await assert.rejects(
        env.taskService.delegate({
          title: '派单清理失败要可见',
          spec: '不能把孤儿空间当成已回滚。',
          assignee: worker.id,
          delegatedBy: 'human',
        }),
        (error: unknown) => {
          assert.ok(error instanceof CoagentError);
          assert.equal(error.code, 'internal');
          assert.match(error.message, /delegate created 事件失败/);
          assert.match(error.message, /delegate 空间清理失败/);
          return true;
        },
      );
    } finally {
      env.eventLog.append = originalAppend;
      env.spaceService.hardDeleteSpaceForRollback = originalHardDelete;
    }

    const [failure] = await env.eventLog.query({ types: [TASK_EVENT_TYPES.delegateFailed] });
    assert.ok(failure);
    assert.equal(failure.payload.rolledBack, false);
    assert.deepEqual(failure.payload.cleanupErrors, [cleanup.message]);
    assert.deepEqual(await env.taskService.list(), []);
  });

  it('create 在目录建成后的事件写入失败时补偿目录，并保留事件原错误', async () => {
    const injected = new Error('注入：created 事件无法写入');
    const originalAppend = env.eventLog.append.bind(env.eventLog);
    let failed = false;
    env.eventLog.append = (async (input: AppendEventInput): Promise<KernelEvent> => {
      if (!failed && input.type === TASK_EVENT_TYPES.created) {
        failed = true;
        throw injected;
      }
      return originalAppend(input);
    }) as typeof env.eventLog.append;

    try {
      await assert.rejects(
        env.taskService.create({
          title: '事件失败也要回收目录',
          spec: '任务 created 事件失败后不得留下 spec.md。',
          delegatedBy: 'human',
        }),
        (error: unknown) => {
          assert.equal(error, injected);
          return true;
        },
      );
    } finally {
      env.eventLog.append = originalAppend;
    }

    assert.deepEqual(await env.taskService.list(), []);
    assert.deepEqual(fs.readdirSync(env.tasksRoot), []);
  });

  it('create 的清理也失败时如实记录 rolledBack=false 并同时暴露两个原因', async () => {
    const primary = new Error('注入：created 事件无法写入');
    const cleanup = new Error('注入：任务线程空间无法清理');
    const originalAppend = env.eventLog.append.bind(env.eventLog);
    const originalHardDelete = env.spaceService.hardDeleteSpaceForRollback.bind(env.spaceService);
    let failed = false;
    env.eventLog.append = (async (input: AppendEventInput): Promise<KernelEvent> => {
      if (!failed && input.type === TASK_EVENT_TYPES.created) {
        failed = true;
        throw primary;
      }
      return originalAppend(input);
    }) as typeof env.eventLog.append;
    env.spaceService.hardDeleteSpaceForRollback = async () => {
      throw cleanup;
    };

    try {
      await assert.rejects(
        env.taskService.create({
          title: '清理失败不能说已全部回滚',
          spec: '失败审计必须告诉调用方还留下了什么。',
          delegatedBy: 'human',
        }),
        (error: unknown) => {
          assert.ok(error instanceof CoagentError);
          assert.equal(error.code, 'internal');
          assert.match(error.message, /created 事件无法写入/);
          assert.match(error.message, /任务线程空间无法清理/);
          return true;
        },
      );
    } finally {
      env.eventLog.append = originalAppend;
      env.spaceService.hardDeleteSpaceForRollback = originalHardDelete;
    }

    const [failure] = await env.eventLog.query({ types: [TASK_EVENT_TYPES.createFailed] });
    assert.ok(failure);
    assert.equal(failure.payload.rolledBack, false);
    assert.deepEqual(failure.payload.cleanupErrors, [cleanup.message]);
    assert.deepEqual(await env.taskService.list(), [], '后续补偿仍必须继续执行');
    assert.equal(
      (await env.spaceService.list({ kind: 'task_thread', limit: 20 })).length,
      1,
      '没清掉的空间证明 rolledBack=false 不是悲观误报',
    );
  });

  it('目录缺失时 get、线程重放与 readSpec 都不会凭空物化 ghost 目录', async () => {
    const task = await env.taskService.create({
      title: '只读路径不能修复磁盘',
      spec: '目录被外部移除后，读取只能返回记录或明确失败。',
      delegatedBy: 'human',
    });
    fs.rmSync(task.dir, { recursive: true, force: true });

    assert.equal((await env.taskService.get(task.id)).id, task.id);
    assert.ok(!fs.existsSync(task.dir), 'get 只能读 DB，不能重建目录');

    const replayed = await env.taskService.readThread({ taskId: task.id });
    assert.ok(replayed.some((event) => event.type === TASK_EVENT_TYPES.created));
    assert.ok(!fs.existsSync(task.dir), '线程重放只能读事件，不能重建目录');

    assert.throws(
      () => env.taskService.readSpec(task),
      (error: unknown) => error instanceof CoagentError && error.code === 'not_found',
    );
    assert.ok(!fs.existsSync(task.dir), 'readSpec 失败不能静默物化 ghost 目录');
  });
});
