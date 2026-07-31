import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { renderTaskEventLine } from '../../src/cli/task-render.js';
import { TASK_EVENT_TYPES } from '../../src/kernel/tasks/events.js';
import type { KernelEvent } from '../../src/kernel/events/types.js';

function event(type: string, payload: Record<string, unknown>): KernelEvent {
  return {
    seq: 1,
    id: 'evt_test',
    ts: '2026-07-31T12:34:56.000Z',
    type,
    actor: 'human',
    teamId: null,
    projectId: null,
    taskId: 'tsk_test',
    conversationId: null,
    agentId: null,
    payload,
    idempotencyKey: null,
  };
}

describe('task audit event rendering', () => {
  it('shows a cooperative pause notification failure', () => {
    const line = renderTaskEventLine(
      event(TASK_EVENT_TYPES.paused, {
        assigneeAgentId: 'agt_old',
        notified: false,
        note: '调整需求',
      }),
    );
    assert.match(line ?? '', /已暂停/);
    assert.match(line ?? '', /未收到通知/);
    assert.match(line ?? '', /调整需求/);
  });

  it('shows both assignees and old-worker notification status after reassignment', () => {
    const line = renderTaskEventLine(
      event(TASK_EVENT_TYPES.reassigned, {
        previousAssigneeAgentId: 'agt_old',
        nextAssigneeAgentId: 'agt_new',
        previousAssigneeNotified: false,
        note: '换人接手',
      }),
    );
    assert.match(line ?? '', /agt_old/);
    assert.match(line ?? '', /agt_new/);
    assert.match(line ?? '', /未收到通知/);
  });
});
