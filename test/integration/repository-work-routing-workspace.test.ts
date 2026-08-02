import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { createTaskTestEnv, type TaskTestEnv } from '../helpers/task-env.js';
import { removeTempDir } from '../helpers/tmpdir.js';
import { TaskService } from '../../src/kernel/tasks/service.js';
import { TeamAssetService, type TeamAgentPort } from '../../src/kernel/teams/service.js';
import { WorktreeService } from '../../src/kernel/worktrees/service.js';
import { RepoRegistryService } from '../../src/kernel/repos/service.js';
import { loadWorkspaceRepoRegistry } from '../../src/kernel/repos/store.js';
import type { AgentDispatcher } from '../../src/kernel/tasks/types.js';
import { FakeVendorPoolGate } from '../helpers/quota-gate.js';
import { ProjectDagObserver } from '../../src/kernel/observers/plan-observer.js';
import { ProjectStore } from '../../src/kernel/projects/store.js';
import { TaskStore } from '../../src/kernel/tasks/store.js';

/**
 * `coagent do` 的 repo 路由四档文案（07 号票，设计 07 §九；ticket-19 的既有通道）。
 *
 * task-env 的 teamService 刻意不装配注册表（那是它的既有形态），本文件在 env 的
 * 真件（DB / eventLog / agentStore / spaceService）上重搭一份**装配了
 * Workspace 注册表**的 TeamAssetService + TaskService，验证四档里需要注册表
 * 才能区分的两档：「已注册但无团队管辖」与「不在任何注册仓库内」。
 */

let env: TaskTestEnv;
let taskService: TaskService;
let dataRoot: string;
let reposFile: string;
let repoRoot: string;
let invocationCwd: string;

const slash = (p: string): string => p.replace(/\\/g, '/');

function writeRegistry(entries: ReadonlyArray<{ name: string; path: string }>): void {
  fs.writeFileSync(
    reposFile,
    ['repos:', ...entries.flatMap((repo) => [
      `  - name: ${repo.name}`,
      `    path: ${slash(repo.path)}`,
    ])].join('\n'),
    'utf8',
  );
}

function registerTeam(name: string, reposYaml: string): void {
  env.writeTeam(name, {
    'team.yaml': [
      'members:',
      '  - name: dev',
      '    role: worker',
      '    vendor: claude-code',
    ].join('\n'),
    'prompts/dev.md': '# dev\n',
    'repos.yaml': reposYaml,
  });
}

beforeEach(async () => {
  env = await createTaskTestEnv();
  dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent-do-ws-'));
  reposFile = path.join(dataRoot, 'repos.yaml');
  repoRoot = path.join(dataRoot, 'orders');
  invocationCwd = path.join(repoRoot, 'src', 'handlers');
  fs.mkdirSync(invocationCwd, { recursive: true });

  // 与 task-env 同款的真件接线，只多一条 workspaceRepos 缝
  const teamAgents: TeamAgentPort = {
    async create(input) {
      return env.agentStore.create({
        ...input,
        cwd: input.cwd ?? repoRoot,
        sessionId: `session-${input.name}`,
      });
    },
    async list(filter) {
      return env.agentStore.list(filter);
    },
    async liveLeaders(teamId) {
      return env.agentStore.liveLeadersOf(teamId);
    },
  };
  const teamService = new TeamAssetService({
    teamsRoot: env.teamsRoot,
    eventLog: env.eventLog,
    agents: teamAgents,
    workspaceRepos: () => loadWorkspaceRepoRegistry(reposFile),
  });
  const dispatcher: AgentDispatcher = {
    async get(idOrName) {
      return env.agentStore.resolve(idOrName);
    },
    async list(filter) {
      return env.agentStore.list(filter);
    },
    async send(idOrName, message) {
      const agent = await env.agentStore.resolve(idOrName);
      env.delivered.push({ agentId: agent.id, message });
      return agent;
    },
  };
  taskService = new TaskService({
    db: env.testDb.db,
    eventLog: env.eventLog,
    tasksRoot: env.tasksRoot,
    agents: dispatcher,
    spaces: env.spaceService,
    teams: teamService,
    // 真件装配：本测试不派带 repos 的单（不触发 git），但 worktrees/repos 是必填
    // 装配——缺了要响，测试也不许绕过这条纪律
    worktrees: new WorktreeService({
      worktreesRoot: path.join(dataRoot, 'worktrees'),
      db: env.testDb.db,
    }),
    repos: new RepoRegistryService({ reposFile, teamsRoot: env.teamsRoot }),
    // 11 号票必填依赖：本文件不验冻结，给永不冻结的替身（冻结消费侧见
    // quota-dispatch-gate.test.ts）
    quota: new FakeVendorPoolGate(),
    // 09 号票必填依赖：真观察者（本文件的项目都不是 strict，它只会静静地记账）
    dag: new ProjectDagObserver({
      events: env.eventLog,
      projects: new ProjectStore(env.testDb.db),
      tasks: new TaskStore(env.testDb.db),
    }),
  });
});

afterEach(async () => {
  await env.close();
  removeTempDir(dataRoot);
});

describe('do 路由四档文案（装配 Workspace 注册表）', () => {
  it('name-only 管辖条目经注册表解析后命中团队，并落到任务上', async () => {
    registerTeam('backend', 'repos:\n  - name: orders\n');
    writeRegistry([{ name: 'orders', path: repoRoot }]);
    const teamWorker = await env.agentStore.create({
      name: 'backend-dev',
      vendor: 'claude-code',
      role: 'worker',
      cwd: repoRoot,
      teamId: 'backend',
      sessionId: 'session-backend-dev',
    });

    const started = await taskService.startWork({
      request: '修复订单服务',
      cwd: invocationCwd,
      direct: true,
    });

    assert.equal(started.routing.mode, 'direct');
    assert.equal(started.routing.agentId, teamWorker.id);
    assert.equal(started.task?.teamId, 'backend');
    assert.match(started.routing.reason, /backend/);
    assert.match(started.routing.reason, /orders/);
  });

  it('第三档：已注册但无团队管辖——明说并给两条出路，然后按默认路径走（直派）', async () => {
    writeRegistry([{ name: 'orders', path: repoRoot }]);
    const worker = await env.createAgent({ name: 'solo', role: 'worker' });

    const started = await taskService.startWork({
      request: '做一件独立工作',
      cwd: invocationCwd,
      direct: true,
    });

    assert.equal(started.routing.agentId, worker.id);
    assert.equal(started.task?.teamId, null);
    assert.match(started.routing.reason, /已注册的仓库「orders」/);
    assert.match(started.routing.reason, /没有团队声明管辖/);
    assert.match(started.routing.reason, /--team/);
    assert.match(started.routing.reason, /repos\.yaml/);
    assert.match(started.routing.reason, /按默认路径/);
  });

  it('第三档（Manager 路径）：中间态理由同样进 routing.reason', async () => {
    writeRegistry([{ name: 'orders', path: repoRoot }]);
    const manager = await env.createAgent({ name: 'manager', role: 'manager' });

    const started = await taskService.startWork({
      request: '给订单服务加限流',
      cwd: invocationCwd,
    });

    assert.equal(started.routing.mode, 'manager');
    assert.equal(started.routing.agentId, manager.id);
    assert.match(started.routing.reason, /没有团队声明管辖/);
    assert.match(started.routing.reason, /--team/);
  });

  it('第三档 JSON 档：中间态之后选人失败，details.repositoryRoutingReason 保留中间态文案', async () => {
    writeRegistry([{ name: 'orders', path: repoRoot }]);

    await assert.rejects(
      taskService.startWork({ request: '修复订单服务', cwd: invocationCwd, direct: true }),
      (error: unknown) => {
        const routed = error as {
          code?: unknown;
          message?: unknown;
          details?: Record<string, unknown>;
        };
        assert.equal(routed.code, 'precondition_failed');
        assert.match(String(routed.message), /没有团队声明管辖/);
        assert.match(String(routed.details?.repositoryRoutingReason), /已注册的仓库「orders」/);
        assert.match(String(routed.details?.repositoryRoutingReason), /--team/);
        return true;
      },
    );
    assert.deepEqual(await taskService.listConversations(), []);
    assert.deepEqual(env.delivered, []);
  });

  it('第四档：不在任何注册仓库内——明示，而不是含糊的"未命中"', async () => {
    const elsewhere = path.join(dataRoot, 'elsewhere');
    fs.mkdirSync(elsewhere, { recursive: true });
    writeRegistry([{ name: 'orders', path: repoRoot }]);
    const worker = await env.createAgent({ name: 'solo', role: 'worker' });

    const started = await taskService.startWork({
      request: '做一件独立工作',
      cwd: elsewhere,
      direct: true,
    });

    assert.equal(started.routing.agentId, worker.id);
    assert.equal(started.task?.teamId, null);
    assert.match(started.routing.reason, /不在任何已注册的仓库内/);
    assert.match(started.routing.reason, /按默认路径/);
  });

  it('多团队 name-only 管辖同一注册仓库 → 仍 conflict，显式 --team 可覆盖', async () => {
    registerTeam('alpha', 'repos:\n  - name: orders\n');
    registerTeam('beta', 'repos:\n  - name: orders\n');
    writeRegistry([{ name: 'orders', path: repoRoot }]);
    await env.createAgent({ name: 'manager', role: 'manager' });

    await assert.rejects(
      taskService.startWork({ request: '不能猜团队', cwd: invocationCwd }),
      (error: unknown) => {
        assert.equal((error as { code?: unknown }).code, 'conflict');
        assert.match((error as Error).message, /alpha/);
        assert.match((error as Error).message, /beta/);
        return true;
      },
    );
    assert.deepEqual(await taskService.listConversations(), []);
    assert.deepEqual(env.delivered, []);

    const explicit = await taskService.startWork({
      request: '明确交给 alpha',
      cwd: invocationCwd,
      teamId: 'alpha',
    });
    assert.equal(explicit.routing.mode, 'manager');
    assert.match(explicit.routing.reason, /--team alpha/);
  });
});
