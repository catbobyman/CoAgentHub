import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createTaskTestEnv, type TaskTestEnv } from '../helpers/task-env.js';
import { removeTempDir } from '../helpers/tmpdir.js';
import { createAdapterRegistry } from '../../src/kernel/adapters/registry.js';
import { AgentSupervisor } from '../../src/kernel/agents/supervisor.js';
import {
  EmergencyService,
  EMERGENCY_EVENT_TYPES,
} from '../../src/kernel/emergency/service.js';
import { FakeVendorPoolGate } from '../helpers/quota-gate.js';

let env: TaskTestEnv;
let supervisor: AgentSupervisor;
let emergency: EmergencyService;
let scratchDir: string;

beforeEach(async () => {
  env = await createTaskTestEnv();
  scratchDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent-emergency-safety-'));
  supervisor = new AgentSupervisor({
    pools: new FakeVendorPoolGate(),
    db: env.testDb.db,
    eventLog: env.eventLog,
    registry: createAdapterRegistry({ scratchDir }),
    settings: { maxResumeRetries: 0, resumeBackoffMs: 1 },
  });
  emergency = new EmergencyService({
    eventLog: env.eventLog,
    tasks: env.taskService,
    projects: env.projectService,
    teams: env.teamService,
    agents: supervisor,
  });
});

afterEach(async () => {
  await supervisor?.stopAll().catch(() => undefined);
  await env?.close();
  removeTempDir(scratchDir);
});

describe('EmergencyService escalation and failure safety', () => {
  it('escalates a paused task and closes over active sibling tasks', async () => {
    const worker = await env.createAgent({ name: 'paused-emergency-worker' });
    const target = await env.taskService.delegate({
      title: 'already paused target',
      spec: 'must still stop its process',
      assignee: worker.id,
      delegatedBy: 'human',
    });
    const sibling = await env.taskService.delegate({
      title: 'active sibling',
      spec: 'shares the same process',
      assignee: worker.id,
      delegatedBy: 'human',
    });
    await env.taskService.pause({
      taskId: target.id,
      actor: 'human',
      note: 'cooperative pause was insufficient',
      notifyAssignee: false,
    });

    const result = await emergency.stop({
      target: { type: 'task', ref: target.id },
      actor: 'human',
      reason: 'escalate to a hard stop',
    });

    assert.equal((await env.taskService.get(target.id)).status, 'paused');
    assert.equal((await env.taskService.get(sibling.id)).status, 'paused');
    assert.deepEqual(result.pausedTaskIds, [sibling.id]);
    assert.deepEqual(result.stoppedAgentIds, [worker.id]);
  });

  it('hard-stops agents before pausing and records an aggregate event on partial failure', async () => {
    const worker = await env.createAgent({ name: 'partial-failure-worker' });
    const target = await env.taskService.delegate({
      title: 'pause will fail',
      spec: 'the process must still be stopped first',
      assignee: worker.id,
      delegatedBy: 'human',
    });
    const order: string[] = [];
    const partial = new EmergencyService({
      eventLog: env.eventLog,
      projects: env.projectService,
      teams: env.teamService,
      agents: {
        get: (ref) => supervisor.get(ref),
        list: (filter) => supervisor.list(filter),
        emergencyStopMany: async (ids, options) => {
          if (ids.length > 0) order.push('stop');
          return supervisor.emergencyStopMany(ids, options);
        },
      },
      tasks: {
        get: (taskId) => env.taskService.get(taskId),
        list: (filter) => env.taskService.list(filter),
        pause: async () => {
          order.push('pause');
          throw new Error('simulated pause storage failure');
        },
      },
    });

    await assert.rejects(
      () => partial.stop({ target: { type: 'task', ref: target.id }, actor: 'human' }),
      (error: any) =>
        error?.code === 'internal' &&
        error?.details?.summary?.failures?.some(
          (failure: any) => failure.kind === 'task' && failure.id === target.id,
        ),
    );

    assert.deepEqual(order, ['stop', 'pause']);
    const events = await env.eventLog.query({ types: [EMERGENCY_EVENT_TYPES.stopped] });
    assert.equal(events.length, 1);
    assert.equal((events[0]!.payload.failures as any[]).length, 1);
  });

  it('does not pause an assignee task when its process could not be force-stopped', async () => {
    const worker = await env.createAgent({ name: 'unstoppable-worker' });
    const target = await env.taskService.delegate({
      title: 'must remain visibly active',
      spec: 'do not claim this stopped when the process is still running',
      assignee: worker.id,
      delegatedBy: 'human',
    });
    const partial = new EmergencyService({
      eventLog: env.eventLog,
      projects: env.projectService,
      teams: env.teamService,
      agents: {
        get: (ref) => supervisor.get(ref),
        list: (filter) => supervisor.list(filter),
        emergencyStopMany: async (ids) => {
          if (ids.length === 0) return [];
          throw new Error('simulated force-stop failure');
        },
      },
      tasks: env.taskService,
    });

    await assert.rejects(
      () => partial.stop({ target: { type: 'task', ref: target.id }, actor: 'human' }),
      (error: any) =>
        error?.details?.summary?.failures?.some(
          (failure: any) => failure.kind === 'agent' && failure.id === worker.id,
        ),
    );

    assert.equal(
      (await env.taskService.get(target.id)).status,
      'assigned',
      'task state must not claim paused while the assignee process may still be running',
    );
  });

  it('recomputes process closure after reassignment during emergency pause', async () => {
    const first = await env.createAgent({ name: 'race-worker-a' });
    const second = await env.createAgent({ name: 'race-worker-b' });
    const target = await env.taskService.delegate({
      title: 'racing target',
      spec: 'moves while emergency stop is resolving',
      assignee: first.id,
      delegatedBy: 'human',
    });
    const secondSibling = await env.taskService.delegate({
      title: 'second worker sibling',
      spec: 'must join the fixed-point closure',
      assignee: second.id,
      delegatedBy: 'human',
    });
    let reassigned = false;
    const racing = new EmergencyService({
      eventLog: env.eventLog,
      projects: env.projectService,
      teams: env.teamService,
      agents: supervisor,
      tasks: {
        get: (taskId) => env.taskService.get(taskId),
        list: (filter) => env.taskService.list(filter),
        pause: async (input) => {
          if (!reassigned && input.taskId === target.id) {
            reassigned = true;
            await env.taskService.reassign({
              taskId: target.id,
              assignee: second.id,
              actor: 'human',
              note: 'simulated concurrent reassignment',
            });
          }
          return env.taskService.pause(input);
        },
      },
    });

    const result = await racing.stop({
      target: { type: 'task', ref: target.id },
      actor: 'human',
    });

    assert.deepEqual(result.stoppedAgentIds, [first.id, second.id]);
    assert.deepEqual(result.pausedTaskIds, [target.id, secondSibling.id].sort());
    assert.equal((await env.taskService.get(secondSibling.id)).status, 'paused');
  });
});
