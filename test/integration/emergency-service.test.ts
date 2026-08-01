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
  scratchDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent-emergency-'));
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

describe('EmergencyService 范围急停', () => {
  it('Agent actor 在解析范围和暂停任务之前就被 Supervisor 唯一闸门拒绝', async () => {
    const worker = await env.createAgent({ name: 'protected-worker' });
    const task = await env.taskService.delegate({
      title: '不可越权急停',
      spec: '保持运行',
      assignee: worker.id,
      delegatedBy: 'human',
    });

    await assert.rejects(
      () =>
        emergency.stop({
          target: { type: 'task', ref: task.id },
          actor: 'agent:agt_attacker',
        }),
      (error: any) => error?.code === 'invalid_request' && /没有打断权限/.test(error.message),
    );

    assert.equal((await env.taskService.get(task.id)).status, 'assigned');
    assert.equal(
      (await env.eventLog.query({ types: [EMERGENCY_EVENT_TYPES.stopped] })).length,
      0,
    );
  });

  it('task 范围按物理进程闭包暂停同一执行者的全部 active tasks，且不投递消息', async () => {
    const worker = await env.createAgent({ name: 'task-worker' });
    const target = await env.taskService.delegate({
      title: '目标任务',
      spec: '立即停下',
      assignee: worker.id,
      delegatedBy: 'human',
    });
    const processSibling = await env.taskService.delegate({
      title: '同进程上的别的任务',
      spec: '进程一停就不可能继续运行',
      assignee: worker.id,
      delegatedBy: 'human',
    });
    const deliveredBefore = env.delivered.length;

    const result = await emergency.stop({
      target: { type: 'task', ref: target.id },
      actor: 'human',
      reason: '发现危险操作',
    });

    assert.equal((await env.taskService.get(target.id)).status, 'paused');
    assert.equal((await env.taskService.get(processSibling.id)).status, 'paused');
    assert.equal((await supervisor.get(worker.id)).state, 'sleeping');
    assert.equal(env.delivered.length, deliveredBefore, '应急暂停不得投递消息并把 Agent 再次唤醒');
    assert.deepEqual(result.pausedTaskIds, [target.id, processSibling.id].sort());
    assert.deepEqual(result.stoppedAgentIds, [worker.id]);

    const events = await env.eventLog.query({ types: [EMERGENCY_EVENT_TYPES.stopped] });
    assert.equal(events.length, 1, '一次范围急停只追加一条聚合 emergency 事件');
    assert.equal(events[0]!.taskId, target.id);
    assert.deepEqual(events[0]!.payload.pausedTaskIds, [target.id, processSibling.id].sort());
  });

  it('project 范围接受名称别名，只暂停该项目的 active tasks 并去重停止执行者', async () => {
    const firstWorker = await env.createAgent({ name: 'project-worker-1' });
    const secondWorker = await env.createAgent({ name: 'project-worker-2' });
    const outsider = await env.createAgent({ name: 'outside-worker' });
    const project = await env.projectService.createProject({
      name: '结算重构',
      createdBy: 'human',
      activate: true,
    });
    const first = await env.taskService.delegate({
      title: '项目任务一',
      spec: '一',
      assignee: firstWorker.id,
      delegatedBy: 'human',
      projectId: project.id,
    });
    const second = await env.taskService.delegate({
      title: '项目任务二',
      spec: '二',
      assignee: secondWorker.id,
      delegatedBy: 'human',
      projectId: project.id,
    });
    const outside = await env.taskService.delegate({
      title: '项目外任务',
      spec: '三',
      assignee: outsider.id,
      delegatedBy: 'human',
    });
    const outsiderStateBefore = (await supervisor.get(outsider.id)).state;

    const result = await emergency.stop({
      target: { type: 'project', ref: project.name },
      actor: 'human:desktop',
    });

    assert.deepEqual(result.pausedTaskIds, [first.id, second.id]);
    assert.deepEqual(result.stoppedAgentIds, [firstWorker.id, secondWorker.id]);
    assert.equal((await env.taskService.get(outside.id)).status, 'assigned');
    assert.equal((await supervisor.get(outsider.id)).state, outsiderStateBefore);
    const events = await env.eventLog.query({ types: [EMERGENCY_EVENT_TYPES.stopped] });
    assert.equal(events.length, 1);
    assert.equal(events[0]!.projectId, project.id);
  });

  it('project 范围也停止没有活动任务的 active 项目 Agent', async () => {
    const project = await env.projectService.createProject({
      name: 'idle-project',
      createdBy: 'human',
      activate: true,
    });
    const idleWorker = await env.agentStore.create({
      name: 'idle-project-worker',
      vendor: 'claude-code',
      cwd: env.tasksRoot,
      role: 'worker',
      projectId: project.id,
      sessionId: 'session-idle-project-worker',
    });
    await env.agentStore.transitionState(idleWorker.id, ['sleeping'], 'active');

    const result = await emergency.stop({
      target: { type: 'project', ref: project.name },
      actor: 'human',
    });

    assert.deepEqual(result.pausedTaskIds, []);
    assert.deepEqual(result.stoppedAgentIds, [idleWorker.id]);
    assert.equal((await supervisor.get(idleWorker.id)).state, 'sleeping');
  });

  it('project 范围用 keyset 走完超过单页上限的全部 active tasks', async () => {
    const worker = await env.createAgent({ name: 'paged-worker' });
    const project = await env.projectService.createProject({
      name: '大项目',
      createdBy: 'human',
      activate: true,
    });
    // 这里把 201 条 assigned 当前态及其 task_thread 空间作为夹具一次性
    // 落库；被测行为仍从 EmergencyService 公共入口进入、从 TaskService
    // 公共查询面验证。若逐条 delegate，会额外建 201 份目录和派单消息，
    // 却不增加分页证据；但夹具仍必须遵守“每个任务都有线程空间”的数据不变式。
    await env.testDb.db.query(
      `INSERT INTO tasks
         (id, title, status, dir, delegated_by, assignee_agent_id, project_id,
          requires_human_acceptance)
       SELECT 'tsk_page_' || lpad(i::text, 3, '0'),
              '分页任务 ' || i::text,
              'assigned',
              $1 || '/tsk_page_' || lpad(i::text, 3, '0'),
              'human', $2, $3, true
         FROM generate_series(1, 201) AS source(i)`,
      [env.tasksRoot, worker.id, project.id],
    );
    await env.testDb.db.query(
      `INSERT INTO collaboration_spaces
         (id, title, kind, origin, status, created_by, subject_type, subject_id)
       SELECT 'spc_page_' || lpad(i::text, 3, '0'),
              '分页任务 ' || i::text,
              'task_thread', 'kernel', 'active', 'human', 'task',
              'tsk_page_' || lpad(i::text, 3, '0')
         FROM generate_series(1, 201) AS source(i)`,
    );
    await env.testDb.db.query(
      `INSERT INTO collaboration_space_members
         (space_id, member_type, member_id, added_by)
       SELECT 'spc_page_' || lpad(i::text, 3, '0'), member_type, member_id, 'human'
         FROM generate_series(1, 201) AS source(i)
         CROSS JOIN LATERAL (
           VALUES ('human', 'human'), ('agent', $1::text)
         ) AS members(member_type, member_id)`,
      [worker.id],
    );

    const result = await emergency.stop({
      target: { type: 'project', ref: project.id },
      actor: 'human',
    });

    assert.equal(result.counts.pausedTasks, 201, '不能只处理 list() 的第一页 200 条');
    assert.equal(
      (await env.taskService.list({ projectId: project.id, status: 'paused', limit: 1000 })).length,
      201,
    );
  });

  it('team 范围只暂停归属于该团队的 active tasks', async () => {
    await env.teamService.create({ name: 'research', actor: 'human' });
    const member = await env.agentStore.create({
      name: 'research-worker',
      vendor: 'claude-code',
      cwd: env.tasksRoot,
      role: 'worker',
      teamId: 'research',
      sessionId: 'session-research-worker',
    });
    const outsider = await env.createAgent({ name: 'standalone-worker' });
    const teamTask = await env.taskService.delegate({
      title: '团队任务',
      spec: '团队范围',
      assignee: member.id,
      delegatedBy: 'human',
      teamId: 'research',
    });
    const outsideTask = await env.taskService.delegate({
      title: '独立任务',
      spec: '范围外',
      assignee: outsider.id,
      delegatedBy: 'human',
    });

    const result = await emergency.stop({
      target: { type: 'team', ref: 'research' },
      actor: 'human',
    });

    assert.deepEqual(result.pausedTaskIds, [teamTask.id]);
    assert.deepEqual(result.stoppedAgentIds, [member.id]);
    assert.equal((await env.taskService.get(outsideTask.id)).status, 'assigned');
    const events = await env.eventLog.query({ types: [EMERGENCY_EVENT_TYPES.stopped] });
    assert.equal(events.length, 1);
    assert.equal(events[0]!.teamId, 'research');
  });

  it('team 范围也停止没有活动任务的 active 团队 Agent', async () => {
    await env.teamService.create({ name: 'idle-team', actor: 'human' });
    const idleLeader = await env.agentStore.create({
      name: 'idle-team-leader',
      vendor: 'claude-code',
      cwd: env.tasksRoot,
      role: 'leader',
      teamId: 'idle-team',
      sessionId: 'session-idle-team-leader',
    });
    await env.agentStore.transitionState(idleLeader.id, ['sleeping'], 'active');

    const result = await emergency.stop({
      target: { type: 'team', ref: 'idle-team' },
      actor: 'human',
    });

    assert.deepEqual(result.pausedTaskIds, []);
    assert.deepEqual(result.stoppedAgentIds, [idleLeader.id]);
    assert.equal((await supervisor.get(idleLeader.id)).state, 'sleeping');
  });

  it('agent 范围接受名称别名，暂停它名下的 active tasks，并始终停止目标 Agent', async () => {
    const target = await env.createAgent({ name: 'risky-worker' });
    const outsider = await env.createAgent({ name: 'safe-worker' });
    const targetTask = await env.taskService.delegate({
      title: '风险任务',
      spec: '停下',
      assignee: target.id,
      delegatedBy: 'human',
    });
    const outsideTask = await env.taskService.delegate({
      title: '正常任务',
      spec: '继续',
      assignee: outsider.id,
      delegatedBy: 'human',
    });

    const result = await emergency.stop({
      target: { type: 'agent', ref: target.name },
      actor: 'human',
    });

    assert.deepEqual(result.pausedTaskIds, [targetTask.id]);
    assert.deepEqual(result.stoppedAgentIds, [target.id]);
    assert.equal((await env.taskService.get(outsideTask.id)).status, 'assigned');
    const events = await env.eventLog.query({ types: [EMERGENCY_EVENT_TYPES.stopped] });
    assert.equal(events.length, 1);
    assert.equal(events[0]!.agentId, target.id);
  });

  it('all 暂停全部 active tasks，并停止包括无任务在内的全部 active Agents', async () => {
    const first = await env.createAgent({ name: 'all-worker-1' });
    const second = await env.createAgent({ name: 'all-worker-2' });
    const idle = await env.createAgent({ name: 'all-idle' });
    const disabled = await env.createAgent({ name: 'all-disabled' });
    for (const agent of [first, second, idle]) {
      await env.agentStore.transitionState(agent.id, ['sleeping'], 'active');
    }
    await env.agentStore.transitionState(disabled.id, ['sleeping'], 'disabled');
    const firstTask = await env.taskService.delegate({
      title: '全部任务一',
      spec: '一',
      assignee: first.id,
      delegatedBy: 'human',
    });
    const secondTask = await env.taskService.delegate({
      title: '全部任务二',
      spec: '二',
      assignee: second.id,
      delegatedBy: 'human',
    });
    await env.taskService.ack({
      taskId: secondTask.id,
      agentId: second.id,
      actor: `agent:${second.id}`,
    });

    const result = await emergency.stop({ target: { type: 'all' }, actor: 'kernel' });

    assert.deepEqual(result.pausedTaskIds, [firstTask.id, secondTask.id]);
    assert.deepEqual(
      [...result.stoppedAgentIds].sort(),
      [first.id, second.id, idle.id].sort(),
    );
    assert.equal((await supervisor.get(disabled.id)).state, 'disabled');
    assert.equal(result.counts.pausedTasks, 2);
    assert.equal(result.counts.stoppedAgents, 3);
  });
});
