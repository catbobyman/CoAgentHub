import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createTaskTestEnv, type TaskTestEnv } from '../helpers/task-env.js';
import { SPACE_EVENT_TYPES } from '../../src/kernel/spaces/events.js';

let env: TaskTestEnv;

beforeEach(async () => {
  env = await createTaskTestEnv();
});

afterEach(async () => {
  await env?.close();
});

describe('task assignee space compensation', () => {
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
});
