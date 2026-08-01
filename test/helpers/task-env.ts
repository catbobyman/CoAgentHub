import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createTestDb, type TestDb } from './db.js';
import { removeTempDir } from './tmpdir.js';
import { CoagentError } from '../../src/shared/errors.js';
import { EventLog } from '../../src/kernel/events/event-log.js';
import { AgentStore } from '../../src/kernel/agents/store.js';
import { TaskService } from '../../src/kernel/tasks/service.js';
import { ProjectService } from '../../src/kernel/projects/service.js';
import { CollaborationSpaceService } from '../../src/kernel/spaces/service.js';
import { TeamAssetService, type TeamAgentPort } from '../../src/kernel/teams/service.js';
import type { AgentDispatcher, DispatchMessage } from '../../src/kernel/tasks/types.js';
import type { AgentLifecyclePort } from '../../src/kernel/mcp/manager-tools.js';
import { NOTIFICATION_EVENT_TYPES } from '../../src/kernel/agents/events.js';
import { ACTOR_KERNEL } from '../../src/kernel/events/types.js';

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

  const taskService = new TaskService({
    db: testDb.db,
    eventLog,
    tasksRoot,
    agents: dispatcher,
    spaces: spaceService,
    teams: teamService,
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

  return {
    testDb,
    eventLog,
    agentStore,
    taskService,
    projectService,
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
        vendor: 'claude-code',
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
    },
  };
}
