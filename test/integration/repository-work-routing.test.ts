import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { createTaskTestEnv, type TaskTestEnv } from '../helpers/task-env.js';
import { removeTempDir } from '../helpers/tmpdir.js';
import { CONVERSATION_EVENT_TYPES } from '../../src/kernel/tasks/events.js';

let env: TaskTestEnv;
let repoRoot: string;
let invocationCwd: string;

function registerTeam(name: string, repoName = 'orders'): void {
  env.writeTeam(name, {
    'team.yaml': [
      'members:',
      '  - name: dev',
      '    role: worker',
      '    vendor: claude-code',
    ].join('\n'),
    'prompts/dev.md': '# dev\n',
    'repos.yaml': [
      'repos:',
      `  - name: ${repoName}`,
      `    path: ${repoRoot.replace(/\\/g, '/')}`,
    ].join('\n'),
  });
}

beforeEach(async () => {
  env = await createTaskTestEnv();
  repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent-work-route-'));
  invocationCwd = path.join(repoRoot, 'src', 'handlers');
  fs.mkdirSync(invocationCwd, { recursive: true });
});

afterEach(async () => {
  await env.close();
  removeTempDir(repoRoot);
});

describe('coagent do 的仓库团队路由（SPEC §13）', () => {
  it('有 Manager 时把唯一命中的团队作为硬约束，并在结构化理由里展示依据', async () => {
    const manager = await env.createAgent({ name: 'manager', role: 'manager' });
    registerTeam('backend');

    const started = await env.taskService.startWork({
      request: '给订单服务加限流',
      cwd: invocationCwd,
    });

    assert.equal(started.routing.mode, 'manager');
    assert.equal(started.routing.agentId, manager.id);
    assert.match(started.routing.reason, /backend/);
    assert.match(started.routing.reason, /orders/);
    assert.match(started.routing.reason, /repos\.yaml|仓库注册表/);
    const toManager = env.delivered.find((delivery) => delivery.agentId === manager.id);
    assert.ok(toManager, 'Manager 应收到带团队硬约束的澄清消息');
    assert.match(toManager.message.text, /teamId: "backend"/);
    const [constraint] = await env.eventLog.query({
      conversationId: started.conversation.id,
      types: [CONVERSATION_EVENT_TYPES.teamConstrained],
    });
    assert.equal(constraint?.teamId, 'backend');
    assert.deepEqual(constraint?.payload, { teamId: 'backend', source: 'repository' });
  });

  it('无 Manager 的直派只在命中团队内选人，并把推断团队落到任务上', async () => {
    registerTeam('backend');
    const teamWorker = await env.agentStore.create({
      name: 'backend-dev',
      vendor: 'claude-code',
      role: 'worker',
      cwd: repoRoot,
      teamId: 'backend',
      sessionId: 'session-backend-dev',
    });
    await env.createAgent({ name: 'unrelated', role: 'worker' });

    const started = await env.taskService.startWork({
      request: '修复订单服务',
      cwd: invocationCwd,
      direct: true,
    });

    assert.equal(started.routing.mode, 'direct');
    assert.equal(started.routing.agentId, teamWorker.id);
    assert.equal(started.task?.teamId, 'backend');
    assert.match(started.routing.reason, /backend/);
    assert.match(started.routing.reason, /仓库/);
  });

  it('仓库命中后团队无人可派时，错误的人类说明与结构化细节仍保留路由依据', async () => {
    registerTeam('backend');
    await env.createAgent({ name: 'unrelated', role: 'worker' });

    await assert.rejects(
      env.taskService.startWork({
        request: '修复订单服务',
        cwd: invocationCwd,
        direct: true,
      }),
      (error: unknown) => {
        const routed = error as {
          code?: unknown;
          message?: unknown;
          details?: Record<string, unknown>;
        };
        assert.equal(routed.code, 'precondition_failed');
        assert.match(String(routed.message), /backend/);
        assert.match(String(routed.message), /orders/);
        assert.match(String(routed.message), /没有任何 Worker/);
        assert.equal(routed.details?.teamId, 'backend', '原 routeWorker 细节必须保留');
        assert.equal(routed.details?.workerCount, 0);
        assert.match(String(routed.details?.repositoryRoutingReason), /orders/);
        return true;
      },
    );
    assert.deepEqual(await env.taskService.listConversations(), []);
    assert.deepEqual(env.delivered, []);
  });

  it('显式 --agent 优先于仓库推断，不把独立 Agent 的任务伪装成命中团队任务', async () => {
    registerTeam('backend');
    const independent = await env.createAgent({ name: 'independent', role: 'worker' });

    const started = await env.taskService.startWork({
      request: '临时检查',
      cwd: invocationCwd,
      assignee: independent.name,
      direct: true,
    });

    assert.equal(started.routing.agentId, independent.id);
    assert.equal(started.task?.teamId, null);
    assert.match(started.routing.reason, /显式指定/);
  });

  it('没有命中时沿用唯一 Worker 回退，并把未命中和未读配置写进理由', async () => {
    const worker = await env.createAgent({ name: 'solo', role: 'worker' });
    fs.mkdirSync(path.join(env.teamsRoot, 'broken'), { recursive: true });
    fs.writeFileSync(path.join(env.teamsRoot, 'broken', 'team.yaml'), 'membres: []\n', 'utf8');

    const started = await env.taskService.startWork({
      request: '做一件独立工作',
      cwd: invocationCwd,
      direct: true,
    });

    assert.equal(started.routing.agentId, worker.id);
    assert.match(started.routing.reason, /未命中/);
    assert.match(started.routing.reason, /broken/);
    assert.equal(started.task?.teamId, null);
  });

  it('跨团队并列命中在任何副作用前冲突；显式 --team 可确定地覆盖', async () => {
    await env.createAgent({ name: 'manager', role: 'manager' });
    registerTeam('alpha', 'shared-a');
    registerTeam('beta', 'shared-b');

    await assert.rejects(
      env.taskService.startWork({ request: '不能猜团队', cwd: invocationCwd }),
      (error: unknown) => {
        assert.equal((error as { code?: unknown }).code, 'conflict');
        assert.match((error as Error).message, /alpha/);
        assert.match((error as Error).message, /beta/);
        return true;
      },
    );
    assert.deepEqual(await env.taskService.listConversations(), []);
    assert.deepEqual(env.delivered, []);

    const explicit = await env.taskService.startWork({
      request: '明确交给 alpha',
      cwd: invocationCwd,
      teamId: 'alpha',
    });
    assert.equal(explicit.routing.mode, 'manager');
    assert.match(explicit.routing.reason, /--team alpha/);
    assert.match(explicit.routing.reason, /优先/);
  });
});
