import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createTaskTestEnv, type TaskTestEnv } from '../helpers/task-env.js';
import {
  EmergencyService,
  EMERGENCY_EVENT_TYPES,
} from '../../src/kernel/emergency/service.js';

let env: TaskTestEnv;

beforeEach(async () => {
  env = await createTaskTestEnv();
});

afterEach(async () => {
  await env?.close();
});

describe('EmergencyService fixed-point auditing', () => {
  it('reports a pause error even when the task state changed before the error escaped', async () => {
    const worker = await env.createAgent({ name: 'post-state-error-worker' });
    const target = await env.taskService.delegate({
      title: 'state changes before audit failure',
      spec: 'must be reported as partial failure',
      assignee: worker.id,
      delegatedBy: 'human',
    });
    const service = new EmergencyService({
      eventLog: env.eventLog,
      projects: env.projectService,
      teams: env.teamService,
      agents: {
        get: (ref) => env.agentStore.resolve(ref),
        list: (filter) => env.agentStore.list(filter),
        emergencyStopMany: async (ids) =>
          Promise.all(ids.map((id) => env.agentStore.require(id))),
      },
      tasks: {
        get: (taskId) => env.taskService.get(taskId),
        list: (filter) => env.taskService.list(filter),
        pause: async (input) => {
          await env.taskService.pause(input);
          throw new Error('simulated event append failure after state transition');
        },
      },
    });

    await assert.rejects(
      () => service.stop({ target: { type: 'task', ref: target.id }, actor: 'human' }),
      (error: any) =>
        error?.details?.summary?.pausedTaskIds?.includes(target.id) &&
        error?.details?.summary?.failures?.some(
          (failure: any) => failure.kind === 'task' && failure.id === target.id,
        ),
    );
    const [aggregate] = await env.eventLog.query({ types: [EMERGENCY_EVENT_TYPES.stopped] });
    assert.equal((aggregate!.payload.failures as any[]).length, 1);
  });

  it('re-stops an agent that was concurrently reawakened while its task was being paused', async () => {
    const worker = await env.createAgent({ name: 'reawakened-worker' });
    const workerRecord = await env.agentStore.require(worker.id);
    const target = await env.taskService.delegate({
      title: 'wake during pause',
      spec: 'closure must reach a stopped fixed point',
      assignee: worker.id,
      delegatedBy: 'human',
    });
    let state: 'active' | 'sleeping' = 'sleeping';
    let stops = 0;
    const service = new EmergencyService({
      eventLog: env.eventLog,
      projects: env.projectService,
      teams: env.teamService,
      agents: {
        get: async () => ({ ...workerRecord, state }),
        list: async () => (state === 'active' ? [{ ...workerRecord, state }] : []),
        emergencyStopMany: async (ids) => {
          if (ids.length === 0) return [];
          stops += 1;
          state = 'sleeping';
          return ids.map(() => ({ ...workerRecord, state }));
        },
      },
      tasks: {
        get: (taskId) => env.taskService.get(taskId),
        list: (filter) => env.taskService.list(filter),
        pause: async (input) => {
          const paused = await env.taskService.pause(input);
          if (stops === 1) state = 'active';
          return paused;
        },
      },
    });

    const result = await service.stop({
      target: { type: 'task', ref: target.id },
      actor: 'human',
    });

    assert.equal(stops, 2);
    assert.equal(state, 'sleeping');
    assert.deepEqual(result.stoppedAgentIds, [worker.id]);
  });

  it('audits partial results when a later scope refresh fails', async () => {
    const project = await env.projectService.createProject({
      name: 'refresh-failure-project',
      createdBy: 'human',
      activate: true,
    });
    const worker = await env.createAgent({ name: 'refresh-failure-worker' });
    const workerRecord = await env.agentStore.require(worker.id);
    const target = await env.taskService.delegate({
      title: 'scope refresh fails after action',
      spec: 'partial emergency result must remain auditable',
      assignee: worker.id,
      delegatedBy: 'human',
      projectId: project.id,
    });
    let resolutions = 0;
    const service = new EmergencyService({
      eventLog: env.eventLog,
      projects: {
        resolve: async (ref) => {
          resolutions += 1;
          if (resolutions === 3) throw new Error('simulated later scope refresh failure');
          return env.projectService.resolve(ref);
        },
      },
      teams: env.teamService,
      agents: {
        get: (ref) => env.agentStore.resolve(ref),
        list: () => Promise.resolve([]),
        emergencyStopMany: async (ids) =>
          ids.map(() => ({ ...workerRecord, state: 'sleeping' as const })),
      },
      tasks: env.taskService,
    });

    await assert.rejects(
      () =>
        service.stop({
          target: { type: 'project', ref: project.name },
          actor: 'human',
        }),
      (error: any) =>
        error?.details?.summary?.pausedTaskIds?.includes(target.id) &&
        error?.details?.summary?.failures?.some(
          (failure: any) =>
            failure.kind === 'scope' && /later scope refresh/.test(failure.message),
        ),
    );

    assert.equal((await env.taskService.get(target.id)).status, 'paused');
    const events = await env.eventLog.query({ types: [EMERGENCY_EVENT_TYPES.stopped] });
    assert.equal(events.length, 1);
    assert.equal((events[0]!.payload.failures as any[])[0]?.kind, 'scope');
  });
});
