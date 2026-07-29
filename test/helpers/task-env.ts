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
import type { AgentDispatcher, DispatchMessage } from '../../src/kernel/tasks/types.js';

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

  const taskService = new TaskService({
    db: testDb.db,
    eventLog,
    tasksRoot,
    agents: dispatcher,
  });

  const projectService = new ProjectService({
    db: testDb.db,
    eventLog,
    agents: dispatcher,
    tasks: taskService,
  });

  let counter = 0;

  return {
    testDb,
    eventLog,
    agentStore,
    taskService,
    projectService,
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
      removeTempDir(agentCwd);
    },
  };
}
