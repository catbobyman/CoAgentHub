import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createTaskTestEnv, type TaskTestEnv } from '../helpers/task-env.js';
import { SPACE_EVENT_TYPES } from '../../src/kernel/spaces/events.js';
import { CoagentError } from '../../src/shared/errors.js';

let env: TaskTestEnv;

beforeEach(async () => {
  env = await createTaskTestEnv();
});

afterEach(async () => {
  await env?.close();
});

describe('task assignee space compensation', () => {
  it('keeps assigned authority when attach fails and removing the newly added member also fails', async () => {
    const worker = await env.createAgent({ name: 'attach-double-failure-worker' });
    const task = await env.taskService.create({
      title: 'attach double failure',
      spec: 'task authority must follow the member that could not be removed',
      delegatedBy: 'human',
    });
    const primary = new Error('simulated memberAdded event failure');
    const compensation = new Error('simulated newly-added member removal failure');
    const originalAppend = env.eventLog.append.bind(env.eventLog);
    const originalQuery = env.testDb.db.query.bind(env.testDb.db);
    let eventInjected = false;
    env.eventLog.append = async (input) => {
      if (!eventInjected && input.type === SPACE_EVENT_TYPES.memberAdded) {
        eventInjected = true;
        throw primary;
      }
      return originalAppend(input);
    };
    env.testDb.db.query = (async <R>(sql: string, params?: readonly unknown[]) => {
      if (/DELETE FROM collaboration_space_members/.test(sql)) throw compensation;
      return originalQuery<R>(sql, params);
    }) as typeof env.testDb.db.query;

    try {
      await assert.rejects(
        env.taskService.assign({ taskId: task.id, assignee: worker.id, actor: 'human' }),
        (error: unknown) => {
          assert.ok(error instanceof CoagentError);
          assert.equal(error.code, 'internal');
          assert.match(error.message, /memberAdded event failure/);
          assert.match(error.message, /newly-added member removal failure/);
          return true;
        },
      );
    } finally {
      env.eventLog.append = originalAppend;
      env.testDb.db.query = originalQuery;
    }

    const authoritative = await env.taskService.get(task.id);
    assert.equal(authoritative.status, 'assigned');
    assert.equal(authoritative.assigneeAgentId, worker.id);
    const detail = await env.spaceService.detail(`task:${task.id}`);
    assert.ok(
      detail.members.some((member) => member.type === 'agent' && member.id === worker.id),
    );
    assert.equal(
      env.delivered.filter((delivery) => delivery.agentId === worker.id).length,
      0,
      'attach did not finish, so no dispatch may be claimed',
    );
  });

  it('restores the previous space status when the status event cannot be appended', async () => {
    const worker = await env.createAgent({ name: 'space-status-worker' });
    const task = await env.taskService.delegate({
      title: 'space status rollback',
      spec: 'space row and status event must move together',
      assignee: worker.id,
      delegatedBy: 'human',
    });
    const originalAppend = env.eventLog.append.bind(env.eventLog);
    let injected = false;
    env.eventLog.append = async (input) => {
      if (!injected && input.type === SPACE_EVENT_TYPES.statusChanged) {
        injected = true;
        throw new Error('simulated space status event failure');
      }
      return originalAppend(input);
    };

    try {
      await assert.rejects(
        env.spaceService.syncSubjectStatus({
          subjectType: 'task',
          subjectId: task.id,
          desired: 'frozen',
        }),
        /simulated space status event failure/,
      );
    } finally {
      env.eventLog.append = originalAppend;
    }

    assert.equal(
      (await env.spaceService.resolve(`task:${task.id}`)).status,
      'active',
      'event failure must not leave an unobservable frozen row behind',
    );
  });

  it('keeps the next assignee when the old member vanished and undoing the newly added member fails', async () => {
    const previous = await env.createAgent({ name: 'vanished-previous-worker' });
    const next = await env.createAgent({ name: 'retained-next-worker' });
    const task = await env.taskService.delegate({
      title: 'early replacement compensation failure',
      spec: 'the task row must follow the only assignee still present in the thread',
      assignee: previous.id,
      delegatedBy: 'human',
    });
    const cleanup = new Error('simulated next-member undo failure');
    const originalQuery = env.testDb.db.query.bind(env.testDb.db);
    let previousRemovalIntercepted = false;
    env.testDb.db.query = (async <R>(sql: string, params?: readonly unknown[]) => {
      if (/DELETE FROM collaboration_space_members/.test(sql)) {
        const agentId = params?.[2];
        if (agentId === previous.id && !previousRemovalIntercepted) {
          previousRemovalIntercepted = true;
          await originalQuery<R>(sql, params);
          return { rows: [] };
        }
        if (agentId === next.id) throw cleanup;
      }
      return originalQuery<R>(sql, params);
    }) as typeof env.testDb.db.query;

    try {
      await assert.rejects(
        env.taskService.reassign({ taskId: task.id, assignee: next.id, actor: 'human' }),
        (error: unknown) => {
          assert.ok(error instanceof CoagentError);
          assert.equal(error.code, 'internal');
          assert.match(error.message, /旧执行者.*并发移除|vanished/);
          assert.match(error.message, /next-member undo failure/);
          return true;
        },
      );
    } finally {
      env.testDb.db.query = originalQuery;
    }

    const authoritative = await env.taskService.get(task.id);
    assert.equal(authoritative.status, 'assigned');
    assert.equal(authoritative.assigneeAgentId, next.id);
    const detail = await env.spaceService.detail(`task:${task.id}`);
    assert.deepEqual(
      detail.members
        .filter((member) => member.type === 'agent')
        .map((member) => member.id),
      [next.id],
    );
    assert.equal(
      env.delivered.filter((delivery) => delivery.agentId === next.id).length,
      0,
      'replacement never committed, so the retained next member must not receive a success dispatch',
    );
  });

  it('restores the old member when its removal races but undoing the new member succeeds', async () => {
    const previous = await env.createAgent({ name: 'raced-previous-worker' });
    const next = await env.createAgent({ name: 'undone-next-worker' });
    const task = await env.taskService.delegate({
      title: 'early replacement race rollback',
      spec: 'a rejected reassign must restore both the task row and its old thread member',
      assignee: previous.id,
      delegatedBy: 'human',
    });
    const before = await env.taskService.get(task.id);
    const originalQuery = env.testDb.db.query.bind(env.testDb.db);
    let previousRemovalIntercepted = false;
    env.testDb.db.query = (async <R>(sql: string, params?: readonly unknown[]) => {
      if (
        /DELETE FROM collaboration_space_members/.test(sql) &&
        params?.[2] === previous.id &&
        !previousRemovalIntercepted
      ) {
        previousRemovalIntercepted = true;
        await originalQuery<R>(sql, params);
        return { rows: [] };
      }
      return originalQuery<R>(sql, params);
    }) as typeof env.testDb.db.query;

    try {
      await assert.rejects(
        env.taskService.reassign({ taskId: task.id, assignee: next.id, actor: 'human' }),
        (error: unknown) => {
          assert.ok(error instanceof CoagentError);
          assert.equal(error.code, 'conflict');
          assert.match(error.message, /旧执行者.*并发移除/);
          return true;
        },
      );
    } finally {
      env.testDb.db.query = originalQuery;
    }

    assert.deepEqual(await env.taskService.get(task.id), before);
    const detail = await env.spaceService.detail(`task:${task.id}`);
    assert.deepEqual(
      detail.members
        .filter((member) => member.type === 'agent')
        .map((member) => member.id),
      [previous.id],
    );
  });

  it('restores the old authority when both deletes committed before the new-member undo reported failure', async () => {
    const previous = await env.createAgent({ name: 'both-absent-previous-worker' });
    const next = await env.createAgent({ name: 'both-absent-next-worker' });
    const task = await env.taskService.delegate({
      title: 'early replacement both absent',
      spec: 'a failed reassign may only roll the task back after restoring its old thread member',
      assignee: previous.id,
      delegatedBy: 'human',
    });
    const before = await env.taskService.get(task.id);
    const cleanup = new Error('simulated next-member delete acknowledgement failure');
    const originalQuery = env.testDb.db.query.bind(env.testDb.db);
    let previousRemovalIntercepted = false;
    let nextRemovalIntercepted = false;
    env.testDb.db.query = (async <R>(sql: string, params?: readonly unknown[]) => {
      if (/DELETE FROM collaboration_space_members/.test(sql)) {
        const agentId = params?.[2];
        if (agentId === previous.id && !previousRemovalIntercepted) {
          previousRemovalIntercepted = true;
          await originalQuery<R>(sql, params);
          return { rows: [] };
        }
        if (agentId === next.id && !nextRemovalIntercepted) {
          nextRemovalIntercepted = true;
          await originalQuery<R>(sql, params);
          throw cleanup;
        }
      }
      return originalQuery<R>(sql, params);
    }) as typeof env.testDb.db.query;

    try {
      await assert.rejects(
        env.taskService.reassign({ taskId: task.id, assignee: next.id, actor: 'human' }),
        (error: unknown) => {
          assert.ok(error instanceof CoagentError);
          assert.equal(error.code, 'internal');
          assert.match(error.message, /delete acknowledgement failure/);
          assert.equal(error.details?.previousMemberState, 'present');
          assert.equal(error.details?.nextMemberState, 'absent');
          assert.equal(error.details?.retainedAssigneeAgentId, undefined);
          return true;
        },
      );
    } finally {
      env.testDb.db.query = originalQuery;
    }

    assert.deepEqual(await env.taskService.get(task.id), before);
    const detail = await env.spaceService.detail(`task:${task.id}`);
    assert.deepEqual(
      detail.members
        .filter((member) => member.type === 'agent')
        .map((member) => member.id),
      [previous.id],
    );
  });

  it('does not call a both-present replacement rollback safe when the extra next member cannot be removed', async () => {
    const previous = await env.createAgent({ name: 'both-present-previous-worker' });
    const next = await env.createAgent({ name: 'both-present-next-worker' });
    const task = await env.taskService.delegate({
      title: 'early replacement both present',
      spec: 'both-present is an explicit degraded state, not a completed rollback',
      assignee: previous.id,
      delegatedBy: 'human',
    });
    const cleanup = new Error('simulated next member cannot be removed');
    const originalQuery = env.testDb.db.query.bind(env.testDb.db);
    let previousRemovalIntercepted = false;
    env.testDb.db.query = (async <R>(sql: string, params?: readonly unknown[]) => {
      if (/DELETE FROM collaboration_space_members/.test(sql)) {
        const agentId = params?.[2];
        if (agentId === previous.id && !previousRemovalIntercepted) {
          previousRemovalIntercepted = true;
          return { rows: [] };
        }
        if (agentId === next.id) throw cleanup;
      }
      return originalQuery<R>(sql, params);
    }) as typeof env.testDb.db.query;

    try {
      await assert.rejects(
        env.taskService.reassign({ taskId: task.id, assignee: next.id, actor: 'human' }),
        (error: unknown) => {
          assert.ok(error instanceof CoagentError);
          assert.equal(error.code, 'internal');
          assert.equal(error.details?.previousMemberState, 'present');
          assert.equal(error.details?.nextMemberState, 'present');
          assert.equal(error.details?.retainedAssigneeAgentId, next.id);
          assert.equal(error.details?.authorityState, 'next_retained_with_extra_previous');
          return true;
        },
      );
    } finally {
      env.testDb.db.query = originalQuery;
    }

    assert.equal((await env.taskService.get(task.id)).assigneeAgentId, next.id);
    const detail = await env.spaceService.detail(`task:${task.id}`);
    assert.deepEqual(
      detail.members
        .filter((member) => member.type === 'agent')
        .map((member) => member.id)
        .sort(),
      [next.id, previous.id].sort(),
    );
  });

  it('keeps the current next authority materialized when old membership becomes unknown and next is absent', async () => {
    const previous = await env.createAgent({ name: 'unknown-previous-worker' });
    const next = await env.createAgent({ name: 'unknown-next-worker' });
    const task = await env.taskService.delegate({
      title: 'early replacement unknown old',
      spec: 'unknown old state cannot authorize rolling the task snapshot back',
      assignee: previous.id,
      delegatedBy: 'human',
    });
    const cleanup = new Error('simulated next delete acknowledgement failure');
    const verify = new Error('simulated old member verification failure');
    const originalQuery = env.testDb.db.query.bind(env.testDb.db);
    let previousRemovalIntercepted = false;
    let nextRemovalIntercepted = false;
    let previousFindCount = 0;
    env.testDb.db.query = (async <R>(sql: string, params?: readonly unknown[]) => {
      if (/SELECT member_type, member_id, added_by, added_at/.test(sql) && params?.[2] === previous.id) {
        previousFindCount += 1;
        if (previousFindCount > 1) throw verify;
      }
      if (/DELETE FROM collaboration_space_members/.test(sql)) {
        const agentId = params?.[2];
        if (agentId === previous.id && !previousRemovalIntercepted) {
          previousRemovalIntercepted = true;
          await originalQuery<R>(sql, params);
          return { rows: [] };
        }
        if (agentId === next.id && !nextRemovalIntercepted) {
          nextRemovalIntercepted = true;
          await originalQuery<R>(sql, params);
          throw cleanup;
        }
      }
      return originalQuery<R>(sql, params);
    }) as typeof env.testDb.db.query;

    try {
      await assert.rejects(
        env.taskService.reassign({ taskId: task.id, assignee: next.id, actor: 'human' }),
        (error: unknown) => {
          assert.ok(error instanceof CoagentError);
          assert.equal(error.details?.previousMemberState, 'unknown');
          assert.equal(error.details?.nextMemberState, 'present');
          assert.equal(error.details?.retainedAssigneeAgentId, next.id);
          assert.equal(error.details?.authorityState, 'next_retained');
          return true;
        },
      );
    } finally {
      env.testDb.db.query = originalQuery;
    }

    assert.equal((await env.taskService.get(task.id)).assigneeAgentId, next.id);
    const detail = await env.spaceService.detail(`task:${task.id}`);
    assert.deepEqual(
      detail.members
        .filter((member) => member.type === 'agent')
        .map((member) => member.id),
      [next.id],
    );
  });

  it('restores the assignee when rollback-detach fails after removing the member', async () => {
    const worker = await env.createAgent({ name: 'space-detach-worker' });
    const task = await env.taskService.delegate({
      title: 'detach rollback',
      spec: 'member removal and its event must move together',
      assignee: worker.id,
      delegatedBy: 'human',
    });
    const originalAppend = env.eventLog.append.bind(env.eventLog);
    let injected = false;
    env.eventLog.append = async (input) => {
      if (!injected && input.type === SPACE_EVENT_TYPES.memberRemoved) {
        injected = true;
        throw new Error('simulated detach event failure');
      }
      return originalAppend(input);
    };

    try {
      await assert.rejects(
        env.spaceService.detachTaskAssigneeForRollback({
          taskId: task.id,
          agentId: worker.id,
          reason: 'simulated outer rollback',
        }),
        /simulated detach event failure/,
      );
    } finally {
      env.eventLog.append = originalAppend;
    }

    const detail = await env.spaceService.detail(`task:${task.id}`);
    assert.ok(
      detail.members.some((member) => member.type === 'agent' && member.id === worker.id),
      'event failure must restore the member removed immediately before it',
    );
  });

  it('keeps the next assignee when event failure compensation cannot restore the old member', async () => {
    const previous = await env.createAgent({ name: 'late-failure-previous-worker' });
    const next = await env.createAgent({ name: 'late-failure-retained-worker' });
    const task = await env.taskService.delegate({
      title: 'late replacement compensation failure',
      spec: 'task authority must follow the only assignee left in the thread',
      assignee: previous.id,
      delegatedBy: 'human',
    });
    const primary = new Error('simulated replacement event failure');
    const compensation = new Error('simulated old-member restore failure');
    const originalAppend = env.eventLog.append.bind(env.eventLog);
    const originalQuery = env.testDb.db.query.bind(env.testDb.db);
    let eventInjected = false;
    env.eventLog.append = async (input) => {
      if (!eventInjected && input.type === SPACE_EVENT_TYPES.memberRemoved) {
        eventInjected = true;
        throw primary;
      }
      return originalAppend(input);
    };
    env.testDb.db.query = (async <R>(sql: string, params?: readonly unknown[]) => {
      if (
        /INSERT INTO collaboration_space_members/.test(sql) &&
        params?.[2] === previous.id
      ) {
        throw compensation;
      }
      return originalQuery<R>(sql, params);
    }) as typeof env.testDb.db.query;

    try {
      await assert.rejects(
        env.taskService.reassign({ taskId: task.id, assignee: next.id, actor: 'human' }),
        (error: unknown) => {
          assert.ok(error instanceof CoagentError);
          assert.equal(error.code, 'internal');
          assert.equal(error.details?.previousMemberState, 'absent');
          assert.equal(error.details?.nextMemberState, 'present');
          assert.equal(error.details?.retainedAssigneeAgentId, next.id);
          return true;
        },
      );
    } finally {
      env.eventLog.append = originalAppend;
      env.testDb.db.query = originalQuery;
    }

    const authoritative = await env.taskService.get(task.id);
    assert.equal(authoritative.status, 'assigned');
    assert.equal(authoritative.assigneeAgentId, next.id);
    const detail = await env.spaceService.detail(`task:${task.id}`);
    assert.deepEqual(
      detail.members
        .filter((member) => member.type === 'agent')
        .map((member) => member.id),
      [next.id],
    );
  });

  it('rolls back to the old assignee when compensation proves only the old member remains', async () => {
    const previous = await env.createAgent({ name: 'verified-previous-worker' });
    const next = await env.createAgent({ name: 'verified-removed-worker' });
    const task = await env.taskService.delegate({
      title: 'verified late replacement rollback',
      spec: 'a verified old-only thread permits the task snapshot to roll back',
      assignee: previous.id,
      delegatedBy: 'human',
    });
    const before = await env.taskService.get(task.id);
    const primary = new Error('simulated replacement audit failure');
    const compensation = new Error('simulated post-delete acknowledgement failure');
    const originalAppend = env.eventLog.append.bind(env.eventLog);
    const originalQuery = env.testDb.db.query.bind(env.testDb.db);
    let eventInjected = false;
    let removalFailedAfterCommit = false;
    env.eventLog.append = async (input) => {
      if (!eventInjected && input.type === SPACE_EVENT_TYPES.memberRemoved) {
        eventInjected = true;
        throw primary;
      }
      return originalAppend(input);
    };
    env.testDb.db.query = (async <R>(sql: string, params?: readonly unknown[]) => {
      if (
        /DELETE FROM collaboration_space_members/.test(sql) &&
        params?.[2] === next.id &&
        !removalFailedAfterCommit
      ) {
        removalFailedAfterCommit = true;
        await originalQuery<R>(sql, params);
        throw compensation;
      }
      return originalQuery<R>(sql, params);
    }) as typeof env.testDb.db.query;

    try {
      await assert.rejects(
        env.taskService.reassign({ taskId: task.id, assignee: next.id, actor: 'human' }),
        (error: unknown) => {
          assert.ok(error instanceof CoagentError);
          assert.equal(error.code, 'internal');
          assert.equal(error.details?.previousMemberState, 'present');
          assert.equal(error.details?.nextMemberState, 'absent');
          assert.equal(error.details?.retainedAssigneeAgentId, undefined);
          return true;
        },
      );
    } finally {
      env.eventLog.append = originalAppend;
      env.testDb.db.query = originalQuery;
    }

    assert.deepEqual(await env.taskService.get(task.id), before);
    const detail = await env.spaceService.detail(`task:${task.id}`);
    assert.deepEqual(
      detail.members
        .filter((member) => member.type === 'agent')
        .map((member) => member.id),
      [previous.id],
    );
  });

  it('restores the old member when replacement fails after membership mutation', async () => {
    const previous = await env.createAgent({ name: 'space-previous-worker' });
    const next = await env.createAgent({ name: 'space-next-worker' });
    const task = await env.taskService.delegate({
      title: 'membership rollback',
      spec: 'task and space must stay consistent',
      assignee: previous.id,
      delegatedBy: 'human',
    });
    const originalAppend = env.eventLog.append.bind(env.eventLog);
    let injected = false;
    env.eventLog.append = async (input) => {
      if (!injected && input.type === SPACE_EVENT_TYPES.memberRemoved) {
        injected = true;
        throw new Error('simulated space event failure');
      }
      return originalAppend(input);
    };

    await assert.rejects(
      () =>
        env.taskService.reassign({
          taskId: task.id,
          assignee: next.id,
          actor: 'human',
        }),
      /simulated space event failure/,
    );
    env.eventLog.append = originalAppend;

    const restoredTask = await env.taskService.get(task.id);
    assert.equal(restoredTask.assigneeAgentId, previous.id);
    const detail = await env.spaceService.detail(`task:${task.id}`);
    const agentIds = detail.members
      .filter((member) => member.type === 'agent')
      .map((member) => member.id)
      .sort();
    assert.deepEqual(agentIds, [previous.id]);
  });

  it('keeps next authority unreconciled when old membership is unknown, next is absent, and the fallback re-add of next fails', async () => {
    // 补偿矩阵 (previous=unknown, next=absent)：旧成员复核抛错、新成员确认不在时，
    // spaces/service.ts 的“新成员兜底恢复”分支会尽力把 next 补回；这里让兜底也失败，
    // 直接锁定该分支留下的 unreconciled 权威与收敛异常记录。
    const previous = await env.createAgent({ name: 'unknown-old-absent-new-previous-worker' });
    const next = await env.createAgent({ name: 'unknown-old-absent-new-next-worker' });
    const task = await env.taskService.delegate({
      title: 'early replacement unknown old absent new',
      spec: 'unknown old state must keep next authority even when the fallback restore fails',
      assignee: previous.id,
      delegatedBy: 'human',
    });
    const cleanup = new Error('simulated next delete acknowledgement failure');
    const verify = new Error('simulated old member verification failure');
    const restore = new Error('simulated next fallback restore failure');
    const originalQuery = env.testDb.db.query.bind(env.testDb.db);
    let previousRemovalIntercepted = false;
    let nextRemovalIntercepted = false;
    let previousFindCount = 0;
    let nextInsertCount = 0;
    env.testDb.db.query = (async <R>(sql: string, params?: readonly unknown[]) => {
      if (/SELECT member_type, member_id, added_by, added_at/.test(sql) && params?.[2] === previous.id) {
        previousFindCount += 1;
        if (previousFindCount > 1) throw verify;
      }
      if (/INSERT INTO collaboration_space_members/.test(sql) && params?.[2] === next.id) {
        nextInsertCount += 1;
        if (nextInsertCount > 1) throw restore;
      }
      if (/DELETE FROM collaboration_space_members/.test(sql)) {
        const agentId = params?.[2];
        if (agentId === previous.id && !previousRemovalIntercepted) {
          previousRemovalIntercepted = true;
          await originalQuery<R>(sql, params);
          return { rows: [] };
        }
        if (agentId === next.id && !nextRemovalIntercepted) {
          nextRemovalIntercepted = true;
          await originalQuery<R>(sql, params);
          throw cleanup;
        }
      }
      return originalQuery<R>(sql, params);
    }) as typeof env.testDb.db.query;

    try {
      await assert.rejects(
        env.taskService.reassign({ taskId: task.id, assignee: next.id, actor: 'human' }),
        (error: unknown) => {
          assert.ok(error instanceof CoagentError);
          assert.equal(error.code, 'internal');
          assert.equal(error.details?.previousMemberState, 'unknown');
          assert.equal(error.details?.nextMemberState, 'absent');
          assert.equal(error.details?.retainedAssigneeAgentId, next.id);
          assert.equal(error.details?.authorityState, 'unreconciled');
          assert.match(
            (error.details?.convergenceErrors as string[] | undefined)?.join('；') ?? '',
            /新成员兜底恢复：simulated next fallback restore failure/,
          );
          return true;
        },
      );
    } finally {
      env.testDb.db.query = originalQuery;
    }

    assert.equal((await env.taskService.get(task.id)).assigneeAgentId, next.id);
    const detail = await env.spaceService.detail(`task:${task.id}`);
    const agentIds = detail.members
      .filter((member) => member.type === 'agent')
      .map((member) => member.id);
    assert.ok(
      !agentIds.includes(previous.id) && !agentIds.includes(next.id),
      '兜底恢复失败后线程里不得残留任何一方成员',
    );
  });

  it('reports unreconciled authority with both verification errors when old and next membership are both unknown', async () => {
    // 补偿矩阵 (previous=unknown, next=unknown)：两次复核都抛错时，任何收敛分支都
    // 没有依据启动；必须明写 unreconciled，并把两个复核异常都留在错误详情里。
    const previous = await env.createAgent({ name: 'unknown-unknown-previous-worker' });
    const next = await env.createAgent({ name: 'unknown-unknown-next-worker' });
    const task = await env.taskService.delegate({
      title: 'early replacement unknown unknown',
      spec: 'unverifiable membership must never be dressed up as a safe rollback',
      assignee: previous.id,
      delegatedBy: 'human',
    });
    const cleanup = new Error('simulated next delete acknowledgement failure');
    const previousVerify = new Error('simulated old member verification failure');
    const nextVerify = new Error('simulated new member verification failure');
    const originalQuery = env.testDb.db.query.bind(env.testDb.db);
    let previousRemovalIntercepted = false;
    let nextRemovalIntercepted = false;
    let previousFindCount = 0;
    env.testDb.db.query = (async <R>(sql: string, params?: readonly unknown[]) => {
      if (/SELECT member_type, member_id, added_by, added_at/.test(sql)) {
        if (params?.[2] === previous.id) {
          previousFindCount += 1;
          if (previousFindCount > 1) throw previousVerify;
        }
        if (params?.[2] === next.id) throw nextVerify;
      }
      if (/DELETE FROM collaboration_space_members/.test(sql)) {
        const agentId = params?.[2];
        if (agentId === previous.id && !previousRemovalIntercepted) {
          previousRemovalIntercepted = true;
          await originalQuery<R>(sql, params);
          return { rows: [] };
        }
        if (agentId === next.id && !nextRemovalIntercepted) {
          nextRemovalIntercepted = true;
          await originalQuery<R>(sql, params);
          throw cleanup;
        }
      }
      return originalQuery<R>(sql, params);
    }) as typeof env.testDb.db.query;

    try {
      await assert.rejects(
        env.taskService.reassign({ taskId: task.id, assignee: next.id, actor: 'human' }),
        (error: unknown) => {
          assert.ok(error instanceof CoagentError);
          assert.equal(error.code, 'internal');
          assert.equal(error.details?.previousMemberState, 'unknown');
          assert.equal(error.details?.nextMemberState, 'unknown');
          assert.equal(error.details?.retainedAssigneeAgentId, next.id);
          assert.equal(error.details?.authorityState, 'unreconciled');
          const verificationErrors =
            (error.details?.verificationErrors as string[] | undefined)?.join('；') ?? '';
          assert.match(verificationErrors, /旧成员复核/);
          assert.match(verificationErrors, /新成员复核/);
          return true;
        },
      );
    } finally {
      env.testDb.db.query = originalQuery;
    }

    assert.equal((await env.taskService.get(task.id)).assigneeAgentId, next.id);
    const detail = await env.spaceService.detail(`task:${task.id}`);
    const agentIds = detail.members
      .filter((member) => member.type === 'agent')
      .map((member) => member.id);
    assert.ok(
      !agentIds.includes(previous.id) && !agentIds.includes(next.id),
      '两次删除实际都已提交，线程里不得残留任何一方成员',
    );
  });
});
