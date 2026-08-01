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
import { createApiServer, type ApiServer } from '../../src/kernel/api/server.js';
import { TEST_AUTH, authFetch } from '../helpers/api-auth.js';
import { FakeVendorPoolGate } from '../helpers/quota-gate.js';

let env: TaskTestEnv;
let supervisor: AgentSupervisor;
let api: ApiServer;
let baseUrl: string;
let scratchDir: string;

beforeEach(async () => {
  env = await createTaskTestEnv();
  scratchDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent-emergency-api-'));
  supervisor = new AgentSupervisor({
    pools: new FakeVendorPoolGate(),
    db: env.testDb.db,
    eventLog: env.eventLog,
    registry: createAdapterRegistry({ scratchDir }),
    settings: { maxResumeRetries: 0, resumeBackoffMs: 1 },
  });
  const emergencyService = new EmergencyService({
    eventLog: env.eventLog,
    tasks: env.taskService,
    projects: env.projectService,
    teams: env.teamService,
    agents: supervisor,
  });
  api = createApiServer({
    eventLog: env.eventLog,
    version: 'test',
    auth: TEST_AUTH,
    emergencyService,
  });
  const address = await api.listen({ host: '127.0.0.1', port: 0 });
  baseUrl = `http://127.0.0.1:${address.port}`;
});

afterEach(async () => {
  await api?.close();
  await supervisor?.stopAll().catch(() => undefined);
  await env?.close();
  removeTempDir(scratchDir);
});

async function post(body: unknown): Promise<{ status: number; body: any }> {
  const response = await authFetch(`${baseUrl}/api/emergency-stop`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  return { status: response.status, body: await response.json() };
}

describe('POST /api/emergency-stop', () => {
  it('没有本地 kernel 凭据时先返回 401，不进入急停服务', async () => {
    const response = await fetch(`${baseUrl}/api/emergency-stop`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ all: true }),
    });
    assert.equal(response.status, 401);
    assert.equal(
      (await env.eventLog.query({ types: [EMERGENCY_EVENT_TYPES.stopped] })).length,
      0,
    );
  });

  it('target 形态经同一范围服务暂停任务并返回结构化 summary', async () => {
    const worker = await env.createAgent({ name: 'api-worker' });
    const task = await env.taskService.delegate({
      title: 'API 急停',
      spec: '停下',
      assignee: worker.id,
      delegatedBy: 'human',
    });

    const response = await post({ target: `task:${task.id}`, reason: '人工急停' });

    assert.equal(response.status, 200, JSON.stringify(response.body));
    assert.deepEqual(response.body.pausedTaskIds, [task.id]);
    assert.deepEqual(response.body.stoppedAgentIds, [worker.id]);
    assert.equal(response.body.actor, 'human');
    assert.equal((await env.taskService.get(task.id)).status, 'paused');
  });

  it('严格执行 all xor target，并拒绝 conversation/space 与未知字段', async () => {
    const cases: Array<{ name: string; body: unknown }> = [
      { name: '两者都缺', body: {} },
      { name: '两者都给', body: { all: true, target: 'task:tsk_x' } },
      { name: 'all=false 不是有效确认', body: { all: false } },
      { name: 'conversation 不属于急停范围', body: { target: 'conversation:cnv_x' } },
      { name: 'space 不属于急停范围', body: { target: 'space:spc_x' } },
      { name: '未知字段不静默忽略', body: { all: true, force: true } },
    ];

    for (const sample of cases) {
      const response = await post(sample.body);
      assert.equal(response.status, 400, `${sample.name}: ${JSON.stringify(response.body)}`);
      assert.equal(response.body.error.code, 'invalid_request', sample.name);
    }
  });
});
