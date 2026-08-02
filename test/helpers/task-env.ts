import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createTestDb, type TestDb } from './db.js';
import { removeTempDir } from './tmpdir.js';
import { CoagentError } from '../../src/shared/errors.js';
import { EventLog } from '../../src/kernel/events/event-log.js';
import { AgentStore } from '../../src/kernel/agents/store.js';
import { TaskService } from '../../src/kernel/tasks/service.js';
import { FakeVendorPoolGate } from './quota-gate.js';
import type { VendorId } from '../../src/kernel/adapters/types.js';
import { WorktreeService } from '../../src/kernel/worktrees/service.js';
import { RepoRegistryService } from '../../src/kernel/repos/service.js';
import { ProjectService } from '../../src/kernel/projects/service.js';
import { CollaborationSpaceService } from '../../src/kernel/spaces/service.js';
import { TeamAssetService, type TeamAgentPort } from '../../src/kernel/teams/service.js';
import type { AgentDispatcher, DispatchMessage } from '../../src/kernel/tasks/types.js';
import type { AgentLifecyclePort } from '../../src/kernel/mcp/manager-tools.js';
import { NOTIFICATION_EVENT_TYPES } from '../../src/kernel/agents/events.js';
import { ACTOR_KERNEL } from '../../src/kernel/events/types.js';
import { ProjectDagObserver } from '../../src/kernel/observers/plan-observer.js';
import { TaskDirOwnershipObserver } from '../../src/kernel/observers/ownership.js';
import { ProjectStore } from '../../src/kernel/projects/store.js';
import { TaskStore } from '../../src/kernel/tasks/store.js';

/**
 * 一套"真 DB + 真文件 + 假投递"的任务域测试环境。
 *
 * 唯一被替换的是"把消息投给 Agent"——它的真实现是 AgentSupervisor（02 号票已验），
 * 在这里换成记录式假实现，好断言"Worker 到底被通知了没有"，也好制造投递失败。
 * DB、事件日志、任务目录、MCP server 全是真的。
 */
export interface TaskTestEnv {
  testDb: TestDb;
  eventLog: EventLog;
  agentStore: AgentStore;
  taskService: TaskService;
  /** 项目领域服务（08 号票）。与 taskService 共用同一个 db 与事件日志。 */
  projectService: ProjectService;
  /** 项目 DAG 观察者（09 号票）。与 taskService 里那道闸门是**同一个实例**。 */
  dagObserver: ProjectDagObserver;
  /** 任务目录所有权观察者（09 号票）。测试直接调它的两个回合钩子。 */
  ownershipObserver: TaskDirOwnershipObserver;
  /** 协作空间领域服务（24 号票）：成员关系的唯一权威写入口。 */
  spaceService: CollaborationSpaceService;
  /**
   * 团队资产领域服务（05 号票）。**真实现**：它没有外部副作用（只读写团队目录里的
   * 文件），而"模板到底读进去了没有、身份提示词有没有注入"正是本票要断言的东西，
   * 假掉它就等于不验。团队目录根落在 {@link TaskTestEnv.teamsRoot}。
   */
  teamService: TeamAssetService;
  /** 团队目录根（临时目录）。用 {@link TaskTestEnv.writeTeam} 往里造模板。 */
  teamsRoot: string;
  /** 往团队目录根里写一个模板：键是相对团队目录的路径（team.yaml / prompts/x.md / repos.yaml）。 */
  writeTeam(name: string, files: Record<string, string>): string;
  /**
   * Agent 生命周期端口（10 号票的 Manager 专属组）。
   *
   * 与 dispatcher 同款理由做成假实现：真实现是 AgentSupervisor，它会真的拉子进程、
   * 真的烧额度。这里换成记录式假实现，好断言"Manager 到底把谁叫醒了/停了"。
   */
  lifecycle: AgentLifecyclePort;
  /** 生命周期动作的记录：每次 sleep/wake/create/requestHuman 都追加一条 */
  lifecycleCalls: Array<{ action: string; target: string; detail?: unknown }>;
  tasksRoot: string;
  /**
   * 厂商池冻结闸门替身（11 号票）。TaskService 的**必填**依赖；默认全部放行，
   * 测试用 `quota.freeze(vendor)` / `quota.unfreeze(vendor)` 直接控制冻结态，
   * 用 `quota.assertCalls` 断言"判没判冻、判了几次"。
   */
  quota: FakeVendorPoolGate;
  /**
   * worktrees 根（临时目录，07 号票）。真 WorktreeService——编码任务的现场
   * 是不是真建出来了、分支是不是真指着 base，正是要断言的东西，假掉它就等于不验。
   * 测试里用**临时目录里的真 git 仓库**（registerRepo 登记后即可 delegate 带 repos）。
   */
  worktreesRoot: string;
  /** 真 WorktreeService（git 命令是真的，落点在临时目录） */
  worktreeService: WorktreeService;
  /** Workspace 注册表文件（临时目录）。用 {@link TaskTestEnv.registerRepo} 登记仓库。 */
  reposFile: string;
  /** 往 Workspace 注册表里登记一个仓库（重写整份 repos.yaml，name → 绝对路径）。 */
  registerRepo(name: string, repoPath: string, description?: string): void;
  /** 投递记录：每次 send 都追加一条 */
  delivered: Array<{ agentId: string; message: DispatchMessage }>;
  /**
   * 让下一次投给这个 Agent 的消息失败。
   *
   * 存在的理由是"投不出去"是这条链上最要紧的失败模式：验收请求送不到派单方时，
   * 任务会安静地停在 submitted，而那与"正在被验收"在任何视图里长得一模一样。
   */
  failNextSendTo: string | null;
  /** 建一个 Agent 记录并返回它的 id / 名称 / MCP token */
  createAgent(input?: {
    name?: string;
    role?: 'manager' | 'leader' | 'worker';
    /** 默认 claude-code；跨厂商用例（11 号票冻结闸）用 codex / kimi */
    vendor?: VendorId;
  }): Promise<{ id: string; name: string; token: string }>;
  close(): Promise<void>;
}

export async function createTaskTestEnv(): Promise<TaskTestEnv> {
  const testDb = await createTestDb();
  const eventLog = new EventLog(testDb.db);
  const agentStore = new AgentStore(testDb.db);
  const tasksRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent-tasks-'));
  const teamsRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent-teams-'));
  const agentCwd = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent-agentcwd-'));
  const worktreeDataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent-wtroot-'));
  const worktreesRoot = path.join(worktreeDataRoot, 'worktrees');
  const reposFile = path.join(worktreeDataRoot, 'repos.yaml');
  fs.mkdirSync(worktreesRoot, { recursive: true });
  const delivered: TaskTestEnv['delivered'] = [];

  const control = { failNextSendTo: null as string | null };

  const dispatcher: AgentDispatcher = {
    async get(idOrName) {
      return agentStore.resolve(idOrName);
    },
    async list(filter) {
      return agentStore.list(filter);
    },
    async send(idOrName, message) {
      const agent = await agentStore.resolve(idOrName);
      if (control.failNextSendTo === agent.id) {
        control.failNextSendTo = null;
        throw new CoagentError('precondition_failed', `假投递：${agent.name} 收不到消息`);
      }
      delivered.push({ agentId: agent.id, message });
      return agent;
    },
  };

  // 团队域的 Agent 端口：与 lifecycle 同样落在真 AgentStore 上（建记录不拉进程）。
  // 按模板实例化要断言"厂商/模型/身份提示词有没有照模板落进 Agent 记录"，
  // 那份记录必须是真的。
  const teamAgents: TeamAgentPort = {
    async create(input) {
      // 真监督者在 cwd 省略时分配 per-Agent 家目录；假实现照样子给每个 Agent
      // 一个互不相同的目录，"多 Worker 不共用 cwd"在这条链上才验得出来
      return agentStore.create({
        ...input,
        cwd: input.cwd ?? path.join(agentCwd, `home-${input.name}`),
        sessionId: `session-${input.name}`,
      });
    },
    async list(filter) {
      return agentStore.list(filter);
    },
    async send(idOrName, message) {
      return dispatcher.send(idOrName, message);
    },
    // 真实现：判据要与迁移 009 那条唯一索引同源，假掉它就等于不验那道闸门
    async liveLeaders(teamId) {
      return agentStore.liveLeadersOf(teamId);
    },
  };

  const teamService = new TeamAssetService({ teamsRoot, eventLog, agents: teamAgents });

  // 协作空间服务是**真实现**：它没有任何外部副作用（不拉进程、不写盘），
  // 而"成员关系到底写进去了没有"正是 24 号票要断言的东西，假掉它就等于不验。
  const spaceService = new CollaborationSpaceService({
    db: testDb.db,
    eventLog,
    agents: dispatcher,
    // team 成员档（05 号票）落在真的团队资产上：`team:<name>` 要能被校验，
    // 而校验的依据就是 teamsRoot 下有没有那个目录
    teams: teamService,
  });

  const worktreeService = new WorktreeService({ worktreesRoot, db: testDb.db });

  const quota = new FakeVendorPoolGate();

  // 09 号票的必填依赖：真观察者。用真的而不是空壳——非 strict 项目下它本来就
  // 只发顾问事件、不拦任何东西，假掉的话 strict 闸门就永远没有测试覆盖。
  const dagObserver = new ProjectDagObserver({
    events: eventLog,
    projects: new ProjectStore(testDb.db),
    tasks: new TaskStore(testDb.db),
  });
  const ownershipObserver = new TaskDirOwnershipObserver({
    events: eventLog,
    tasks: new TaskStore(testDb.db),
  });

  const taskService = new TaskService({
    db: testDb.db,
    eventLog,
    tasksRoot,
    agents: dispatcher,
    spaces: spaceService,
    teams: teamService,
    // 07 号票的必填依赖：真 WorktreeService（临时目录里的真 git）+
    // 真 RepoRegistryService（临时 repos.yaml，每次现读）。
    worktrees: worktreeService,
    repos: new RepoRegistryService({ reposFile, teamsRoot }),
    // 11 号票的必填依赖：冻结闸门替身（默认全放行，测试按需冻结）。
    quota,
    // 09 号票的必填依赖：真观察者。用真的而不是空壳——非 strict 项目下它本来就
    // 只发顾问事件、不拦任何东西，假掉的话 strict 闸门就永远没有测试覆盖。
    dag: dagObserver,
  });

  const projectService = new ProjectService({
    db: testDb.db,
    eventLog,
    agents: dispatcher,
    tasks: taskService,
    spaces: spaceService,
  });

  const lifecycleCalls: TaskTestEnv['lifecycleCalls'] = [];
  const lifecycle: AgentLifecyclePort = {
    async list(filter) {
      return agentStore.list(filter);
    },
    async get(idOrName) {
      return agentStore.resolve(idOrName);
    },
    async create(input) {
      lifecycleCalls.push({ action: 'create', target: input.name, detail: input });
      // cwd 省略 = 真监督者会分配 per-Agent 家目录；假实现给互不相同的家目录
      return agentStore.create({
        ...input,
        cwd: input.cwd ?? path.join(agentCwd, `home-${input.name}`),
        sessionId: `session-${input.name}`,
      });
    },
    async sleep(idOrName) {
      const agent = await agentStore.resolve(idOrName);
      lifecycleCalls.push({ action: 'sleep', target: agent.id });
      return { ...agent, state: 'sleeping' };
    },
    async wake(idOrName) {
      const agent = await agentStore.resolve(idOrName);
      lifecycleCalls.push({ action: 'wake', target: agent.id });
      return { ...agent, state: 'active' };
    },
    async requestHuman(input) {
      lifecycleCalls.push({ action: 'requestHuman', target: input.agentId, detail: input });
      await eventLog.append({
        type: NOTIFICATION_EVENT_TYPES.humanRequested,
        actor: ACTOR_KERNEL,
        agentId: input.agentId,
        payload: { needsHuman: true, detail: input.question },
      });
    },
  };

  let counter = 0;
  const registeredRepos: Array<{ name: string; path: string; description?: string }> = [];

  return {
    testDb,
    eventLog,
    agentStore,
    taskService,
    projectService,
    dagObserver,
    ownershipObserver,
    spaceService,
    teamService,
    teamsRoot,
    writeTeam(name, files) {
      const dir = path.join(teamsRoot, name);
      for (const [relative, content] of Object.entries(files)) {
        const target = path.join(dir, relative);
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(target, content, 'utf8');
      }
      return dir;
    },
    lifecycle,
    lifecycleCalls,
    tasksRoot,
    quota,
    worktreesRoot,
    worktreeService,
    reposFile,
    registerRepo(name, repoPath, description) {
      // 注册表是文件资产、每次现读：重写整份即可（测试里仓库就几个）。
      // 与既有测试同款写法：路径统一成正斜杠、裸标量不加引号（teams/yaml.ts 的
      // 解析纪律），JSON.stringify 的转义那不是它支持的语法。
      registeredRepos.push({ name, path: repoPath, ...(description !== undefined ? { description } : {}) });
      const lines = ['repos:'];
      for (const repo of registeredRepos) {
        lines.push(`  - name: ${repo.name}`);
        lines.push(`    path: ${repo.path.replace(/\\/g, '/')}`);
        if (repo.description !== undefined) lines.push(`    description: ${repo.description}`);
      }
      fs.writeFileSync(reposFile, `${lines.join('\n')}\n`, 'utf8');
    },
    delivered,
    get failNextSendTo() {
      return control.failNextSendTo;
    },
    set failNextSendTo(value: string | null) {
      control.failNextSendTo = value;
    },
    async createAgent(input = {}) {
      counter += 1;
      const name = input.name ?? `w${counter}`;
      const created = await agentStore.create({
        name,
        vendor: input.vendor ?? 'claude-code',
        cwd: agentCwd,
        role: input.role ?? 'worker',
        sessionId: `session-${name}`,
      });
      const token = await agentStore.mcpTokenOf(created.id);
      return { id: created.id, name: created.name, token };
    },
    async close() {
      await testDb.close();
      removeTempDir(tasksRoot);
      removeTempDir(teamsRoot);
      removeTempDir(agentCwd);
      removeTempDir(worktreeDataRoot);
    },
  };
}
