import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createTestDb, type TestDb } from '../helpers/db.js';
import { removeTempDir } from '../helpers/tmpdir.js';
import { EventLog } from '../../src/kernel/events/event-log.js';
import { TaskService, type TaskServiceOptions } from '../../src/kernel/tasks/service.js';
import { WorktreeService } from '../../src/kernel/worktrees/service.js';
import type { WorkspaceRepoResolver } from '../../src/kernel/tasks/types.js';
import { CollaborationSpaceService } from '../../src/kernel/spaces/service.js';
import { ProjectService } from '../../src/kernel/projects/service.js';
import {
  CONVERSATION_EVENT_TYPES,
  TASK_EVENT_TYPES,
  NOTIFICATION_TASK_EVENT_TYPES,
} from '../../src/kernel/tasks/events.js';
import { SPACE_EVENT_TYPES } from '../../src/kernel/spaces/events.js';
import { INBOX_RESOLVED_EVENT_TYPE } from '../../src/kernel/inbox/projection.js';
import { taskDirLayout } from '../../src/kernel/tasks/directory.js';
import { toolsForRole } from '../../src/kernel/mcp/tools.js';
import { CoagentError } from '../../src/shared/errors.js';
import type { AgentDispatcher, TaskAgentRef } from '../../src/kernel/tasks/types.js';
import { FakeVendorPoolGate } from '../helpers/quota-gate.js';
import { ProjectDagObserver } from '../../src/kernel/observers/plan-observer.js';
import { ProjectStore } from '../../src/kernel/projects/store.js';
import { TaskStore } from '../../src/kernel/tasks/store.js';

/**
 * 任务领域服务：delegate 原子化 + 状态机执法（SPEC §8、§10）。
 *
 * 这是 03 号票的心脏。被替换掉的只有"把消息投给 Agent"这一步——
 * 那一步的真实实现是 AgentSupervisor（02 号票已验），这里换成可编程的假投递，
 * 才好制造"投递失败"来验回滚。DB 是真 Postgres（PGlite），文件是真文件。
 */

let testDb: TestDb;
let eventLog: EventLog;
let tasksRoot: string;
let service: TaskService;

/** 可编程的假投递方：记录收到什么、可按需抛错。 */
interface FakeDispatcher extends AgentDispatcher {
  delivered: Array<{
    agentId: string;
    text: string;
    taskId: string | null | undefined;
    conversationId: string | null | undefined;
  }>;
  failNextSend: string | null;
  failNextSendAgentId: string | null;
  agents: TaskAgentRef[];
}

/**
 * 11 号票把 quota（厂商池冻结闸）做成 TaskService 的**必填**依赖。本文件的
 * 用例都与冻结无关——给一个永不冻结的替身；冻结消费侧的行为钉在
 * quota-dispatch-gate.test.ts。
 */
const neverFrozenQuota = new FakeVendorPoolGate();

function createFakeDispatcher(): FakeDispatcher {
  const dispatcher: FakeDispatcher = {
    delivered: [],
    failNextSend: null,
    failNextSendAgentId: null,
    agents: [
      { id: 'agt_w1', name: 'w1', role: 'worker', state: 'sleeping', vendor: 'claude-code', teamId: null, projectId: null },
    ],
    async get(idOrName) {
      const found = dispatcher.agents.find((a) => a.id === idOrName || a.name === idOrName);
      if (!found) throw new CoagentError('agent_not_found', `找不到 Agent "${idOrName}"`);
      return found;
    },
    async list(filter) {
      return dispatcher.agents.filter((a) => filter.role === undefined || a.role === filter.role);
    },
    async send(idOrName, message) {
      if (
        dispatcher.failNextSend !== null &&
        (dispatcher.failNextSendAgentId === null || dispatcher.failNextSendAgentId === idOrName)
      ) {
        const reason = dispatcher.failNextSend;
        dispatcher.failNextSend = null;
        dispatcher.failNextSendAgentId = null;
        throw new CoagentError('precondition_failed', reason);
      }
      const agent = await dispatcher.get(idOrName);
      dispatcher.delivered.push({
        agentId: agent.id,
        text: message.text,
        taskId: message.taskId,
        conversationId: message.conversationId,
      });
      return agent;
    },
  };
  return dispatcher;
}

let dispatcher: FakeDispatcher;
/**
 * 协作空间服务用真实现：它没有外部副作用，而"任务线程的成员表到底写进去了没有"
 * 正是 24 号票要验的东西、"可达性判定给不给出正确答案"正是 21 号票要验的东西，
 * 假掉它等于不验。提到模块作用域是因为 21 号票的测试要直接操它建 peer 空间、
 * 冻结空间。
 */
let spaces: CollaborationSpaceService;

/**
 * 本文件压根不碰团队资产，但团队查询在空间域与任务域都是**必填**（05 号票）：
 * 做成可选的话，忘了注入就会静默收下一个没校验的团队引用。这里给一个恒等实现。
 */
const noTeams = {
  requireTeamName: async (name: string) => name,
  resolveRepositoryRoute: async (directory: string) => ({
    directory,
    match: null,
    unreadableTeams: [],
  }),
};

/**
 * 07 号票把 worktrees / repos 做成 TaskService 的**必填**依赖（缺了 delegate 带
 * repos 会炸而不是静默不建现场）。本文件的用例都不派编码任务——给真实现
 * （真 WorktreeService 落在任务根旁的未用目录）与一个永远查不到的注册表替身，
 * 它们在这条链上不会被调用。
 */
const noRepos: WorkspaceRepoResolver = {
  show(name: string) {
    throw new CoagentError('not_found', `测试替身：Workspace 注册表里没有仓库 "${name}"。`);
  },
};

function unusedWorktreeService(db: TestDb['db']): WorktreeService {
  return new WorktreeService({ worktreesRoot: path.join(tasksRoot, '.worktrees-unused'), db });
}

/**
 * 09 号票的必填依赖：真观察者，共享同一套 DB。用真的而不是空壳——非 strict
 * 项目下它只发顾问事件、不拦任何东西，假掉的话 strict 闸门就永远没有覆盖。
 */
const dagObserver = (): ProjectDagObserver =>
  new ProjectDagObserver({
    events: eventLog,
    projects: new ProjectStore(testDb.db),
    tasks: new TaskStore(testDb.db),
  });

beforeEach(async () => {
  testDb = await createTestDb();
  eventLog = new EventLog(testDb.db);
  tasksRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent-tasks-'));
  dispatcher = createFakeDispatcher();
  spaces = new CollaborationSpaceService({
    db: testDb.db,
    eventLog,
    agents: dispatcher,
    teams: noTeams,
  });
  service = new TaskService({
    db: testDb.db,
    eventLog,
    tasksRoot,
    agents: dispatcher,
    spaces,
    teams: noTeams,
    worktrees: unusedWorktreeService(testDb.db),
    repos: noRepos,
    quota: neverFrozenQuota,
    dag: dagObserver(),
  });
});

afterEach(async () => {
  await testDb?.close();
  removeTempDir(tasksRoot);
});

/**
 * 建一个与主 `service` 共享 DB/事件日志/假投递/空间服务、但可以自定义防循环
 * 上限的 TaskService（21 号票）。只用在需要小上限快速撞线的测试里，
 * 不影响其余测试用的那个默认配置的 `service`。
 */
function createServiceWithLoopGuard(loopGuard: TaskServiceOptions['loopGuard']): TaskService {
  return new TaskService({
    db: testDb.db,
    eventLog,
    tasksRoot,
    agents: dispatcher,
    spaces,
    teams: noTeams,
    loopGuard,
    worktrees: unusedWorktreeService(testDb.db),
    repos: noRepos,
    quota: neverFrozenQuota,
    dag: dagObserver(),
  });
}

const delegate = (overrides: Partial<Parameters<TaskService['delegate']>[0]> = {}) =>
  service.delegate({
    title: '写一份 X 调研报告',
    spec: '调研 X，给出 3 条结论。',
    assignee: 'w1',
    delegatedBy: 'human',
    ...overrides,
  });

describe('delegate 原子化 (SPEC §10)', () => {
  it('一次调用同时落地：DB 记录、目录骨架、任务线程、投递给 Worker', async () => {
    const task = await delegate();

    assert.equal(task.status, 'assigned');
    assert.equal(task.assigneeAgentId, 'agt_w1');

    // 目录骨架
    const layout = taskDirLayout(task.dir);
    assert.ok(fs.existsSync(layout.spec));
    assert.ok(fs.existsSync(layout.progress));
    assert.match(fs.readFileSync(layout.spec, 'utf8'), /给出 3 条结论/);

    // 任务线程：事件按 taskId 投影得到
    const thread = await eventLog.query({ taskId: task.id });
    const types = thread.map((e) => e.type);
    assert.ok(types.includes(TASK_EVENT_TYPES.created));
    assert.ok(types.includes(TASK_EVENT_TYPES.delegated));

    // 投递：Worker 真的被通知了，且消息挂在这个任务上
    assert.equal(dispatcher.delivered.length, 1);
    assert.equal(dispatcher.delivered[0]!.agentId, 'agt_w1');
    assert.equal(dispatcher.delivered[0]!.taskId, task.id);
    assert.match(dispatcher.delivered[0]!.text, /写一份 X 调研报告/);
    assert.match(dispatcher.delivered[0]!.text, new RegExp(task.id));
  });

  it('投递失败即全回滚：没有 DB 记录、没有目录，且留下失败事件说明原因', async () => {
    dispatcher.failNextSend = 'Worker 的 CLI 没装好';
    await assert.rejects(delegate(), CoagentError);

    const tasks = await service.list();
    assert.equal(tasks.length, 0, '任务记录必须被回滚');

    const leftovers = fs.readdirSync(tasksRoot);
    assert.deepEqual(leftovers, [], `任务目录必须被清干净，实得 ${leftovers.join('、')}`);

    const failures = await eventLog.query({ types: [TASK_EVENT_TYPES.delegateFailed] });
    assert.equal(failures.length, 1);
    assert.match(String(failures[0]!.payload.reason), /CLI 没装好/);
  });

  it('派单目标不存在时什么都不建——错误挡在建记录之前', async () => {
    await assert.rejects(delegate({ assignee: '不存在的人' }), (error: unknown) => {
      assert.ok(error instanceof CoagentError);
      assert.equal(error.code, 'agent_not_found');
      return true;
    });
    assert.equal((await service.list()).length, 0);
    assert.deepEqual(fs.readdirSync(tasksRoot), []);
  });

  it('带 conversationId 时经 conversation_links 关联，而不是往任务表塞外键', async () => {
    const conversation = await service.createConversation({ title: '聊聊 X', createdBy: 'human' });
    const task = await delegate({ conversationId: conversation.id });

    const links = await service.listConversationLinks(conversation.id);
    assert.deepEqual(links, [{ targetType: 'task', targetId: task.id }]);
  });
});

describe('先建任务、后指派（Ticket 19）', () => {
  it('create 只建立 unassigned 任务现场，不启动或投递给任何 Agent', async () => {
    const task = await service.create({
      title: '整理发布清单',
      spec: '列出发布前必须完成的核对项。',
      delegatedBy: 'human',
      requiresHumanAcceptance: true,
    });

    assert.equal(task.status, 'unassigned');
    assert.equal(task.assigneeAgentId, null);
    assert.equal(dispatcher.delivered.length, 0);

    const layout = taskDirLayout(task.dir);
    assert.ok(fs.existsSync(layout.spec));
    assert.match(fs.readFileSync(layout.spec, 'utf8'), /发布前必须完成/);

    const taskSpace = await spaces.resolve(`task:${task.id}`);
    const members = await spaces.listMembers(taskSpace.id, { limit: 20 });
    assert.deepEqual(
      members.members.map((member) => `${member.type}:${member.id}`),
      ['human:human'],
    );
  });

  it('assign 把 unassigned 任务交给指定 Agent，并同步线程成员与完整现场', async () => {
    dispatcher.agents.push({
      id: 'agt_w2',
      name: 'w2',
      role: 'worker',
      state: 'sleeping',
      vendor: 'claude-code',
      teamId: null,
      projectId: null,
    });
    const created = await service.create({
      title: '整理发布清单',
      spec: '列出发布前必须完成的核对项。',
      delegatedBy: 'human',
    });

    const assigned = await service.assign({
      taskId: created.id,
      assignee: 'w2',
      actor: 'human',
      note: '请按目录里的规范执行',
    });

    assert.equal(assigned.status, 'assigned');
    assert.equal(assigned.assigneeAgentId, 'agt_w2');
    const taskSpace = await spaces.resolve(`task:${created.id}`);
    const members = await spaces.listMembers(taskSpace.id, { limit: 20 });
    assert.deepEqual(
      members.members.map((member) => `${member.type}:${member.id}`).sort(),
      ['agent:agt_w2', 'human:human'],
    );
    assert.equal(dispatcher.delivered.length, 1);
    assert.equal(dispatcher.delivered[0]!.agentId, 'agt_w2');
    assert.match(dispatcher.delivered[0]!.text, /任务目录：/);
    assert.match(dispatcher.delivered[0]!.text, /请按目录里的规范执行/);

    const transitions = await eventLog.query({
      taskId: created.id,
      types: [TASK_EVENT_TYPES.statusChanged],
    });
    assert.equal(transitions.at(-1)!.payload.trigger, 'assign_task');
  });

  it('assign 在任何副作用前拒绝归属已暂停项目的 unassigned 任务', async () => {
    const projects = new ProjectService({
      db: testDb.db,
      eventLog,
      agents: dispatcher,
      tasks: service,
      spaces,
    });
    const project = await projects.createProject({
      name: '暂停项目不接新执行者',
      createdBy: 'human',
      activate: true,
    });
    const task = await service.create({
      title: '先建后派的项目任务',
      spec: '项目暂停后不能再开工。',
      delegatedBy: 'human',
      projectId: project.id,
    });
    await projects.pause({ projectId: project.id, actor: 'human' });
    const before = await service.get(task.id);
    const eventsBefore = await eventLog.query({ taskId: task.id });
    const deliveredBefore = dispatcher.delivered.length;

    await assert.rejects(
      service.assign({ taskId: task.id, assignee: 'w1', actor: 'human' }),
      (error: unknown) => {
        assert.ok(error instanceof CoagentError);
        assert.equal(error.code, 'conflict');
        assert.match(error.message, /项目.*paused|不接新任务/);
        return true;
      },
    );

    assert.deepEqual(await service.get(task.id), before);
    assert.deepEqual(await eventLog.query({ taskId: task.id }), eventsBefore);
    assert.equal(dispatcher.delivered.length, deliveredBefore);
    const detail = await spaces.detail(`task:${task.id}`);
    assert.deepEqual(
      detail.members.map((member) => `${member.type}:${member.id}`),
      ['human:human'],
    );
  });

  it('状态事件写入失败时 assign 恢复完整旧记录，不留下无事件的状态迁移', async () => {
    const created = await service.create({
      title: '状态事件必须与记录一致',
      spec: '状态事件写不进去时不能把任务留在 assigned。',
      delegatedBy: 'human',
    });
    await testDb.db.query(
      `UPDATE tasks
          SET chain_depth = 4,
              no_progress_count = 3,
              chain_peer_key = 'agent:old-peer',
              updated_at = '2024-01-02T03:04:05.000Z'
        WHERE id = $1`,
      [created.id],
    );
    const before = await service.get(created.id);

    const append = eventLog.append.bind(eventLog);
    let injected = false;
    eventLog.append = async (input) => {
      if (!injected && input.type === TASK_EVENT_TYPES.statusChanged) {
        injected = true;
        throw new Error('注入：状态事件写入失败');
      }
      return append(input);
    };
    try {
      await assert.rejects(
        service.assign({ taskId: created.id, assignee: 'w1', actor: 'human' }),
        /状态事件写入失败/,
      );
    } finally {
      eventLog.append = append;
    }

    assert.deepEqual(await service.get(created.id), before, '可观察任务记录必须逐字段恢复');
    const transitions = await eventLog.query({
      taskId: created.id,
      types: [TASK_EVENT_TYPES.statusChanged],
    });
    assert.equal(transitions.length, 0);
    const taskSpace = await spaces.resolve(`task:${created.id}`);
    const members = await spaces.listMembers(taskSpace.id, { limit: 20 });
    assert.deepEqual(
      members.members.map((member) => `${member.type}:${member.id}`),
      ['human:human'],
      '状态事件失败发生在成员同步前，线程也必须保持原样',
    );
  });

  it('assign 补偿不会因 PostgreSQL 微秒精度在 Date 往返中丢失而误判并发写入', async () => {
    const created = await service.create({
      title: '时间戳不是权威并发令牌',
      spec: '事件失败时应恢复任务。',
      delegatedBy: 'human',
    });
    const before = await service.get(created.id);
    let skewed = false;
    const precisionDb: TaskServiceOptions['db'] = {
      async query<T>(sql: string, params?: readonly unknown[]) {
        const result = await testDb.db.query<T>(sql, params);
        if (
          !skewed &&
          /UPDATE tasks SET/.test(sql) &&
          /status = \$3/.test(sql) &&
          result.rows.length > 0
        ) {
          skewed = true;
          await testDb.db.query(
            `UPDATE tasks
                SET updated_at = updated_at + interval '0.000456 seconds'
              WHERE id = $1`,
            [created.id],
          );
        }
        return result;
      },
    };
    const precisionService = new TaskService({
      db: precisionDb,
      eventLog,
      tasksRoot,
      agents: dispatcher,
      spaces,
      teams: noTeams,
      worktrees: unusedWorktreeService(precisionDb),
      repos: noRepos,
      dag: dagObserver(),
      quota: neverFrozenQuota,
    });
    const injected = new Error('注入：微秒场景的状态事件失败');
    const append = eventLog.append.bind(eventLog);
    let failed = false;
    eventLog.append = async (input) => {
      if (!failed && input.type === TASK_EVENT_TYPES.statusChanged) {
        failed = true;
        throw injected;
      }
      return append(input);
    };
    try {
      await assert.rejects(
        precisionService.assign({ taskId: created.id, assignee: 'w1', actor: 'human' }),
        (error: unknown) => {
          assert.equal(error, injected, '补偿成功后仍应保留原始事件失败');
          return true;
        },
      );
    } finally {
      eventLog.append = append;
    }

    assert.deepEqual(await service.get(created.id), before);
  });

  it('assign 补偿不覆盖迁移后发生的真实并发修改', async () => {
    const created = await service.create({
      title: '保留并发事实',
      spec: '补偿只能撤销自己的写入。',
      delegatedBy: 'human',
    });
    const append = eventLog.append.bind(eventLog);
    let failed = false;
    eventLog.append = async (input) => {
      if (!failed && input.type === TASK_EVENT_TYPES.statusChanged) {
        failed = true;
        await testDb.db.query(
          `UPDATE tasks
              SET last_note = '并发写者的新备注',
                  updated_at = now()
            WHERE id = $1`,
          [created.id],
        );
        throw new Error('注入：并发场景的状态事件失败');
      }
      return append(input);
    };
    try {
      await assert.rejects(
        service.assign({ taskId: created.id, assignee: 'w1', actor: 'human' }),
        (error: unknown) => {
          assert.ok(error instanceof CoagentError);
          assert.equal(error.code, 'internal');
          assert.match(error.message, /补偿.*失败|条件恢复未命中/);
          return true;
        },
      );
    } finally {
      eventLog.append = append;
    }

    const authoritative = await service.get(created.id);
    assert.equal(authoritative.status, 'assigned');
    assert.equal(authoritative.assigneeAgentId, 'agt_w1');
    assert.equal(authoritative.lastNote, '并发写者的新备注');
  });

  it('assign 投递失败会补偿回 unassigned、空执行者与原线程成员', async () => {
    const created = await service.create({
      title: '稍后分配的任务',
      spec: '这个任务的投递会失败。',
      delegatedBy: 'human',
    });
    await testDb.db.query(
      `UPDATE tasks
          SET revision_count = 2,
              last_note = '指派前的备注',
              chain_depth = 5,
              no_progress_count = 4,
              chain_peer_key = 'agent:original-peer'
        WHERE id = $1`,
      [created.id],
    );
    const before = await service.get(created.id);
    dispatcher.failNextSend = 'Worker 无法启动';

    await assert.rejects(
      service.assign({
        taskId: created.id,
        assignee: 'w1',
        actor: 'human',
      }),
      /Worker 无法启动/,
    );

    const restored = await service.get(created.id);
    assert.deepEqual(restored, before, '投递失败必须逐字段恢复指派前的权威记录');
    const peer = await testDb.db.query<{ chain_peer_key: string | null }>(
      'SELECT chain_peer_key FROM tasks WHERE id = $1',
      [created.id],
    );
    assert.equal(peer.rows[0]!.chain_peer_key, 'agent:original-peer');
    const taskSpace = await spaces.resolve(`task:${created.id}`);
    const members = await spaces.listMembers(taskSpace.id, { limit: 20 });
    assert.deepEqual(
      members.members.map((member) => `${member.type}:${member.id}`),
      ['human:human'],
    );
    const rollbacks = await eventLog.query({
      taskId: created.id,
      types: [TASK_EVENT_TYPES.assignRolledBack],
    });
    assert.equal(rollbacks.length, 1);
    assert.match(String(rollbacks[0]!.payload.reason), /Worker 无法启动/);
  });

  it('assign 投递失败且成员反向补偿失败时保留一致的 assigned 权威并报告双重原因', async () => {
    const created = await service.create({
      title: '指派补偿也会失败',
      spec: '任务记录与线程成员不能各退一半。',
      delegatedBy: 'human',
    });
    dispatcher.failNextSend = '注入：Worker 投递失败';
    const detach = spaces.detachTaskAssigneeForRollback.bind(spaces);
    spaces.detachTaskAssigneeForRollback = async () => {
      throw new Error('注入：线程成员反向补偿失败');
    };

    try {
      await assert.rejects(
        service.assign({ taskId: created.id, assignee: 'w1', actor: 'human' }),
        (error: unknown) => {
          assert.ok(error instanceof CoagentError);
          assert.equal(error.code, 'internal');
          assert.match(error.message, /Worker 投递失败/);
          assert.match(error.message, /线程成员反向补偿失败/);
          return true;
        },
      );
    } finally {
      spaces.detachTaskAssigneeForRollback = detach;
    }

    const authoritative = await service.get(created.id);
    assert.equal(authoritative.status, 'assigned');
    assert.equal(authoritative.assigneeAgentId, 'agt_w1');
    const detail = await spaces.detail(`task:${created.id}`);
    assert.ok(
      detail.members.some((member) => member.type === 'agent' && member.id === 'agt_w1'),
      '成员补偿失败时任务行必须跟随仍在空间里的执行者，不能单边退回 unassigned',
    );
  });

  it('assign 在任何状态副作用前拒绝 Manager：Manager 没有 ack/submit 工具', async () => {
    dispatcher.agents.push({
      id: 'agt_manager',
      name: 'manager',
      role: 'manager',
      state: 'sleeping',
      vendor: 'claude-code',
      teamId: null,
      projectId: null,
    });
    const task = await service.create({
      title: '不能派给 Manager',
      spec: '验收标准：保持可执行。',
      delegatedBy: 'human',
    });

    await assert.rejects(
      service.assign({
        taskId: task.id,
        assignee: 'manager',
        actor: 'human',
      }),
      (error: unknown) => {
        assert.ok(error instanceof CoagentError);
        assert.equal(error.code, 'invalid_request');
        assert.match(error.message, /Manager.*不能承接|ack_task|submit_task/);
        return true;
      },
    );
    const unchanged = await service.get(task.id);
    assert.equal(unchanged.status, 'unassigned');
    assert.equal(unchanged.assigneeAgentId, null);
  });
});

describe('任务状态机执法 (SPEC §8.3)', () => {
  it('主干：ack → 写 result.md → submit → 人工验收 → completed', async () => {
    const task = await delegate();

    const acked = await service.ack({ taskId: task.id, agentId: 'agt_w1', actor: 'agent:agt_w1' });
    assert.equal(acked.status, 'in_progress');

    fs.writeFileSync(
      taskDirLayout(task.dir).result,
      '状态：SUCCESS\n\n## 摘要\n\n三条结论已写进 deliverables/report.md。\n',
      'utf8',
    );

    const submitted = await service.submit({
      taskId: task.id,
      agentId: 'agt_w1',
      actor: 'agent:agt_w1',
    });
    assert.equal(submitted.task.status, 'submitted');
    assert.equal(submitted.task.resultStatus, 'SUCCESS');
    assert.match(String(submitted.task.resultSummary), /三条结论/);

    // 需人工验收 → 进 Inbox（notification.* 投影）
    const notifications = await eventLog.query({
      types: [NOTIFICATION_TASK_EVENT_TYPES.reviewRequired],
    });
    assert.equal(notifications.length, 1);
    assert.equal(notifications[0]!.taskId, task.id);

    const completed = await service.accept({ taskId: task.id, actor: 'human' });
    assert.equal(completed.status, 'completed');
  });

  it('没 ack 就 submit 报 invalid_transition，状态原地不动', async () => {
    const task = await delegate();
    fs.writeFileSync(taskDirLayout(task.dir).result, '状态：SUCCESS\n\n干完了。', 'utf8');

    await assert.rejects(
      service.submit({ taskId: task.id, agentId: 'agt_w1', actor: 'agent:agt_w1' }),
      (error: unknown) => {
        assert.ok(error instanceof CoagentError);
        assert.equal(error.code, 'invalid_transition');
        return true;
      },
    );
    assert.equal((await service.get(task.id)).status, 'assigned');
  });

  it('result.md 没写对时提交被拒，任务留在 in_progress 等它改', async () => {
    const task = await delegate();
    await service.ack({ taskId: task.id, agentId: 'agt_w1', actor: 'agent:agt_w1' });

    await assert.rejects(
      service.submit({ taskId: task.id, agentId: 'agt_w1', actor: 'agent:agt_w1' }),
      (error: unknown) => {
        assert.ok(error instanceof CoagentError);
        assert.equal(error.code, 'invalid_request');
        assert.match(error.message, /状态：SUCCESS/);
        return true;
      },
    );
    assert.equal((await service.get(task.id)).status, 'in_progress');
  });

  it('result.md 报 BLOCKED 时内核把任务转阻塞，并通知人', async () => {
    const task = await delegate();
    await service.ack({ taskId: task.id, agentId: 'agt_w1', actor: 'agent:agt_w1' });
    fs.writeFileSync(
      taskDirLayout(task.dir).result,
      '状态：BLOCKED\n\n缺少上游接口文档。',
      'utf8',
    );

    const submitted = await service.submit({
      taskId: task.id,
      agentId: 'agt_w1',
      actor: 'agent:agt_w1',
    });
    assert.equal(submitted.task.status, 'blocked');
    assert.equal(submitted.success, false);

    const notifications = await eventLog.query({
      types: [NOTIFICATION_TASK_EVENT_TYPES.blocked],
    });
    assert.equal(notifications.length, 1);
  });

  it('非成功结果不能直接验收通过；人显式 force 才放行（人是最高协调者）', async () => {
    const task = await delegate();
    await service.ack({ taskId: task.id, agentId: 'agt_w1', actor: 'agent:agt_w1' });
    fs.writeFileSync(taskDirLayout(task.dir).result, '状态：REVISION_NEEDED\n\n只做了一半。', 'utf8');
    await service.submit({ taskId: task.id, agentId: 'agt_w1', actor: 'agent:agt_w1' });

    await assert.rejects(service.accept({ taskId: task.id, actor: 'human' }), (error: unknown) => {
      assert.ok(error instanceof CoagentError);
      assert.equal(error.code, 'conflict');
      return true;
    });

    const forced = await service.accept({ taskId: task.id, actor: 'human', force: true });
    assert.equal(forced.status, 'completed');
  });

  it('打回即回炉：submitted → revision → assigned，并把修订要求投递给 Worker', async () => {
    const task = await delegate();
    await service.ack({ taskId: task.id, agentId: 'agt_w1', actor: 'agent:agt_w1' });
    fs.writeFileSync(taskDirLayout(task.dir).result, '状态：SUCCESS\n\n干完了。', 'utf8');
    await service.submit({ taskId: task.id, agentId: 'agt_w1', actor: 'agent:agt_w1' });

    const back = await service.requestRevision({
      taskId: task.id,
      actor: 'human',
      reason: '结论只有两条，缺一条。',
    });
    assert.equal(back.status, 'assigned', '回炉后应重新处于待接单');
    assert.equal(back.revisionCount, 1);

    // 两次投递：首次派单 + 这次回炉
    assert.equal(dispatcher.delivered.length, 2);
    assert.match(dispatcher.delivered[1]!.text, /缺一条/);

    const statuses = (await eventLog.query({ taskId: task.id, types: [TASK_EVENT_TYPES.statusChanged] }))
      .map((e) => `${e.payload.from}→${e.payload.to}`);
    assert.ok(statuses.includes('submitted→revision'), `实得 ${statuses.join(', ')}`);
    assert.ok(statuses.includes('revision→assigned'), `实得 ${statuses.join(', ')}`);
  });

  it('打回后的重新投递失败会回滚为 submitted，保留待办且可再次打回', async () => {
    const task = await delegate({ requiresHumanAcceptance: true });
    await service.ack({ taskId: task.id, agentId: 'agt_w1', actor: 'agent:agt_w1' });
    fs.writeFileSync(taskDirLayout(task.dir).result, '状态：SUCCESS\n\n干完了。', 'utf8');
    await service.submit({ taskId: task.id, agentId: 'agt_w1', actor: 'agent:agt_w1' });
    assert.equal((await service.inboxProjection().pendingForTask(task.id)).length, 1);

    dispatcher.failNextSend = '返工投递失败';
    await assert.rejects(
      service.requestRevision({
        taskId: task.id,
        actor: 'human',
        reason: '证据不足，请补齐。',
      }),
      /返工投递失败/,
    );

    const restored = await service.get(task.id);
    assert.equal(
      restored.status,
      'submitted',
      '补偿后必须回到人仍可再次验收/打回的状态，不能卡在没有恢复入口的 revision',
    );
    assert.equal(restored.revisionCount, 0, 'Worker 没收到返工要求，不能提前消耗一次修订次数');
    assert.equal(
      (await service.inboxProjection().pendingForTask(task.id)).length,
      1,
      'Worker 没收到返工现场前，旧待办不能被提前清空',
    );
    const rollbacks = await eventLog.query({
      taskId: task.id,
      types: [TASK_EVENT_TYPES.redispatchRolledBack],
    });
    assert.equal(rollbacks.length, 1);
    assert.equal(rollbacks[0]!.payload.restoredStatus, 'submitted');
    assert.match(String(rollbacks[0]!.payload.reason), /返工投递失败/);

    const retried = await service.requestRevision({
      taskId: task.id,
      actor: 'human',
      reason: '投递恢复后再次打回。',
    });
    assert.equal(retried.status, 'assigned');
    assert.equal(retried.revisionCount, 1, '真正投递成功后才计入这一次修订');
    assert.equal(
      (await service.inboxProjection().pendingForTask(task.id)).length,
      0,
      'Worker 真正收到返工现场后，旧待办才应被处理',
    );
  });

  it('Agent 改文件改不动状态——状态只在 DB，且只经领域服务迁移', async () => {
    const task = await delegate();
    // Worker 把 result.md 写成 SUCCESS，但没调 submit_task
    fs.writeFileSync(taskDirLayout(task.dir).result, '状态：SUCCESS\n\n我说我干完了。', 'utf8');
    assert.equal((await service.get(task.id)).status, 'assigned');
    assert.equal((await service.get(task.id)).resultStatus, null);
  });

  it('同一个幂等键重复调用只迁移一次，第二次原样返回首次结果', async () => {
    const task = await delegate();
    const first = await service.ack({
      taskId: task.id,
      agentId: 'agt_w1',
      actor: 'agent:agt_w1',
      idempotencyKey: 'ack-1',
    });
    const second = await service.ack({
      taskId: task.id,
      agentId: 'agt_w1',
      actor: 'agent:agt_w1',
      idempotencyKey: 'ack-1',
    });
    assert.equal(first.status, 'in_progress');
    assert.equal(second.status, 'in_progress');

    const acks = await eventLog.query({
      taskId: task.id,
      types: [TASK_EVENT_TYPES.statusChanged],
    });
    assert.equal(acks.length, 1, '重复的幂等调用不该产生第二条状态变更事件');
  });

  it('幂等键按「工具 + 调用方 + 任务」隔离——换个任务复用同一个键仍然生效', async () => {
    const first = await delegate();
    const second = await delegate();

    await service.ack({
      taskId: first.id,
      agentId: 'agt_w1',
      actor: 'agent:agt_w1',
      idempotencyKey: '1',
    });
    // Worker 极可能在下一个任务里复用同一个键（模型爱用 "1" / "retry"）。
    // 键只按工具名收敛的话，这次调用会拿回上一个任务的结果，
    // 而这个任务静静地停在 assigned——工具报成功、日志无错、状态没动。
    const acked = await service.ack({
      taskId: second.id,
      agentId: 'agt_w1',
      actor: 'agent:agt_w1',
      idempotencyKey: '1',
    });
    assert.equal(acked.id, second.id);
    assert.equal(acked.status, 'in_progress');
    assert.equal((await service.get(second.id)).status, 'in_progress');
  });

  it('阻塞不是死路：解除阻塞可重新派单，并通知 Worker（SPEC §8.3 blocked → assigned）', async () => {
    const task = await delegate();
    await service.ack({ taskId: task.id, agentId: 'agt_w1', actor: 'agent:agt_w1' });
    fs.writeFileSync(taskDirLayout(task.dir).result, '状态：BLOCKED\n\n缺上游文档。', 'utf8');
    await service.submit({ taskId: task.id, agentId: 'agt_w1', actor: 'agent:agt_w1' });
    assert.equal((await service.get(task.id)).status, 'blocked');

    const reopened = await service.unblock({
      taskId: task.id,
      actor: 'human',
      note: '上游文档已放进 input/，继续吧。',
    });
    assert.equal(reopened.status, 'assigned');
    assert.equal(dispatcher.delivered.length, 2);
    assert.match(dispatcher.delivered[1]!.text, /上游文档已放进 input/);

    // 它挂着的收件箱条目也该被处理掉（SPEC §4：处理后条目 resolved）
    const pending = await service.inboxProjection().pendingForTask(task.id);
    assert.equal(pending.length, 0);
  });

  it('不是阻塞态的任务不能解除阻塞', async () => {
    const task = await delegate();
    await assert.rejects(
      service.unblock({ taskId: task.id, actor: 'human', note: 'x' }),
      (error: unknown) => {
        assert.ok(error instanceof CoagentError);
        assert.equal(error.code, 'invalid_transition');
        return true;
      },
    );
  });

  it('retry 只重开 blocked；投递失败回滚且待办仍保留', async () => {
    const task = await delegate();
    await service.ack({ taskId: task.id, agentId: 'agt_w1', actor: 'agent:agt_w1' });
    fs.writeFileSync(taskDirLayout(task.dir).result, '状态：BLOCKED\n\n缺依赖。', 'utf8');
    await service.submit({ taskId: task.id, agentId: 'agt_w1', actor: 'agent:agt_w1' });
    assert.equal((await service.get(task.id)).status, 'blocked');
    assert.equal((await service.inboxProjection().pendingForTask(task.id)).length, 1);

    dispatcher.failNextSend = '恢复投递失败';
    await assert.rejects(
      service.retry({ taskId: task.id, actor: 'human', note: '依赖已补齐' }),
      /恢复投递失败/,
    );
    assert.equal((await service.get(task.id)).status, 'blocked');
    assert.equal(
      (await service.inboxProjection().pendingForTask(task.id)).length,
      1,
      '投递失败时不能提前清掉 blocked 待办',
    );

    const retried = await service.retry({
      taskId: task.id,
      actor: 'human',
      note: '依赖已补齐，再试一次',
    });
    assert.equal(retried.status, 'assigned');
    assert.equal((await service.inboxProjection().pendingForTask(task.id)).length, 0);
    assert.match(dispatcher.delivered.at(-1)!.text, /重新|依赖已补齐/);
  });

  it('pause/resume 冻结并恢复任务现场，且每次迁移清零防循环计数', async () => {
    dispatcher.agents.push({
      id: 'agt_w2',
      name: 'w2',
      role: 'worker',
      state: 'sleeping',
      vendor: 'claude-code',
      teamId: null,
      projectId: null,
    });
    const task = await delegate();
    await spaces.createConversationSpace({
      title: 'w1 与 w2',
      createdBy: 'human',
      origin: 'human',
      members: [
        { type: 'agent', id: 'agt_w1' },
        { type: 'agent', id: 'agt_w2' },
      ],
    });
    await service.postTaskMessage({
      taskId: task.id,
      actor: 'agent:agt_w1',
      agentId: 'agt_w1',
      text: '先问一个问题',
      kind: 'request',
      to: 'w2',
      requestType: 'question',
    });
    const counted = await service.get(task.id);
    assert.equal(counted.chainDepth, 1);
    assert.equal(counted.noProgressCount, 1);

    const paused = await service.pause({
      taskId: task.id,
      actor: 'human',
      note: '先停一下，需求要调整',
    });
    assert.equal(paused.status, 'paused');
    assert.equal(paused.chainDepth, 0);
    assert.equal(paused.noProgressCount, 0);
    assert.equal((await spaces.resolve(`task:${task.id}`)).status, 'frozen');
    assert.match(dispatcher.delivered.at(-1)!.text, /暂停|停一下/);
    await assert.rejects(
      service.ack({ taskId: task.id, agentId: 'agt_w1', actor: 'agent:agt_w1' }),
      (error: unknown) => error instanceof CoagentError && error.code === 'invalid_transition',
    );

    const resumed = await service.resume({
      taskId: task.id,
      actor: 'human',
      note: '新要求已经写清，重新接单',
    });
    assert.equal(resumed.status, 'assigned');
    assert.equal((await spaces.resolve(`task:${task.id}`)).status, 'active');
    assert.match(dispatcher.delivered.at(-1)!.text, /重新接单|恢复/);
  });

  it('pause 的线程冻结失败时报错并恢复完整任务快照', async () => {
    const task = await delegate();
    await testDb.db.query(
      `UPDATE tasks
          SET revision_count = 2,
              last_note = '暂停前的备注',
              chain_depth = 4,
              no_progress_count = 3,
              chain_peer_key = 'agent:pause-peer'
        WHERE id = $1`,
      [task.id],
    );
    const before = await service.get(task.id);
    const deliveredBefore = dispatcher.delivered.length;
    const append = eventLog.append.bind(eventLog);
    let injected = false;
    eventLog.append = async (input) => {
      if (!injected && input.type === SPACE_EVENT_TYPES.statusChanged) {
        injected = true;
        throw new Error('注入：任务线程无法写入冻结事件');
      }
      return append(input);
    };
    try {
      await assert.rejects(
        service.pause({ taskId: task.id, actor: 'human', note: '需求先停一下' }),
        /任务线程无法写入冻结事件/,
      );
    } finally {
      eventLog.append = append;
    }

    assert.deepEqual(await service.get(task.id), before);
    assert.equal((await spaces.resolve(`task:${task.id}`)).status, 'active');
    assert.equal(dispatcher.delivered.length, deliveredBefore, '失败的暂停不应发出已暂停通知');
    const peer = await testDb.db.query<{ chain_peer_key: string | null }>(
      'SELECT chain_peer_key FROM tasks WHERE id = $1',
      [task.id],
    );
    assert.equal(peer.rows[0]!.chain_peer_key, 'agent:pause-peer');
  });

  it('resume 的线程解冻失败时仍保持 paused/frozen，也不通知 Worker 已恢复', async () => {
    const task = await delegate();
    await service.pause({
      taskId: task.id,
      actor: 'human',
      note: '先进入稳定的暂停态',
      notifyAssignee: false,
    });
    await testDb.db.query(
      `UPDATE tasks
          SET revision_count = 4,
              last_note = '解冻前的备注',
              chain_depth = 2,
              no_progress_count = 5,
              chain_peer_key = 'agent:resume-peer'
        WHERE id = $1`,
      [task.id],
    );
    const before = await service.get(task.id);
    const deliveredBefore = dispatcher.delivered.length;
    const append = eventLog.append.bind(eventLog);
    let injected = false;
    eventLog.append = async (input) => {
      if (!injected && input.type === SPACE_EVENT_TYPES.statusChanged) {
        injected = true;
        throw new Error('注入：任务线程无法写入解冻事件');
      }
      return append(input);
    };
    try {
      await assert.rejects(
        service.resume({ taskId: task.id, actor: 'human', note: '现在恢复' }),
        /任务线程无法写入解冻事件/,
      );
    } finally {
      eventLog.append = append;
    }

    assert.deepEqual(await service.get(task.id), before);
    assert.equal((await spaces.resolve(`task:${task.id}`)).status, 'frozen');
    assert.equal(dispatcher.delivered.length, deliveredBefore);
    const peer = await testDb.db.query<{ chain_peer_key: string | null }>(
      'SELECT chain_peer_key FROM tasks WHERE id = $1',
      [task.id],
    );
    assert.equal(peer.rows[0]!.chain_peer_key, 'agent:resume-peer');
  });

  it('cooperative pause 通知失败时报错并恢复任务与线程，不谎报已暂停', async () => {
    const task = await delegate();
    const before = await service.get(task.id);
    dispatcher.failNextSend = '执行者暂时收不到暂停通知';

    await assert.rejects(
      service.pause({
        taskId: task.id,
        actor: 'human',
        note: '需求需要调整',
      }),
      /执行者暂时收不到暂停通知/,
    );

    assert.deepEqual(await service.get(task.id), before);
    assert.equal((await spaces.resolve(`task:${task.id}`)).status, 'active');
    const events = await eventLog.query({
      taskId: task.id,
    });
    assert.equal(events.filter((event) => event.type === TASK_EVENT_TYPES.paused).length, 0);
    assert.equal(
      events.filter((event) => event.type === 'task.lifecycle.pause_rolled_back').length,
      1,
    );
  });

  it('emergency 使用的 notifyAssignee=false 不走 cooperative 投递，暂停仍立即生效', async () => {
    const task = await delegate();
    const deliveredBefore = dispatcher.delivered.length;
    dispatcher.failNextSend = '若被调用就说明 emergency 路径错误地发了协作通知';

    const paused = await service.pause({
      taskId: task.id,
      actor: 'kernel',
      note: '紧急停止由 Supervisor 硬中断',
      notifyAssignee: false,
    });

    assert.equal(paused.status, 'paused');
    assert.equal((await spaces.resolve(`task:${task.id}`)).status, 'frozen');
    assert.equal(dispatcher.delivered.length, deliveredBefore);
  });

  it('reassign 更换唯一执行者、同步任务线程成员，并让新人从 assigned 接手', async () => {
    dispatcher.agents.push({
      id: 'agt_w2',
      name: 'w2',
      role: 'worker',
      state: 'sleeping',
      vendor: 'claude-code',
      teamId: null,
      projectId: null,
    });
    const task = await delegate();
    await service.ack({ taskId: task.id, agentId: 'agt_w1', actor: 'agent:agt_w1' });

    const reassigned = await service.reassign({
      taskId: task.id,
      actor: 'human',
      assignee: 'w2',
      note: '换人接手，保留现有目录',
    });
    assert.equal(reassigned.status, 'assigned');
    assert.equal(reassigned.assigneeAgentId, 'agt_w2');

    const taskSpace = await spaces.resolve(`task:${task.id}`);
    const memberPage = await spaces.listMembers(taskSpace.id, { limit: 20 });
    const agentIds = memberPage.members
      .filter((member) => member.type === 'agent')
      .map((member) => member.id);
    assert.ok(agentIds.includes('agt_w2'));
    assert.ok(!agentIds.includes('agt_w1'));

    const toNewWorker = dispatcher.delivered.find(
      (message) => message.agentId === 'agt_w2' && message.taskId === task.id,
    );
    assert.ok(toNewWorker);
    assert.match(toNewWorker.text, /换人接手|任务目录|写一份 X 调研报告/);
    const [reassignedEvent] = await eventLog.query({
      taskId: task.id,
      types: [TASK_EVENT_TYPES.reassigned],
    });
    assert.equal(reassignedEvent!.payload.previousAssigneeAgentId, 'agt_w1');
    assert.equal(reassignedEvent!.payload.nextAssigneeAgentId, 'agt_w2');
    assert.equal(reassignedEvent!.payload.notificationState, 'pending');
    const [notifications] = await eventLog.query({
      taskId: task.id,
      types: [TASK_EVENT_TYPES.reassignNotificationsCompleted],
    });
    assert.equal(notifications!.payload.previousAssigneeNotified, true);
    assert.equal(notifications!.payload.nextAssigneeNotified, true);

    await assert.rejects(
      service.ack({ taskId: task.id, agentId: 'agt_w1', actor: 'agent:agt_w1' }),
      (error: unknown) => error instanceof CoagentError && error.code === 'conflict',
    );
    const acked = await service.ack({
      taskId: task.id,
      agentId: 'agt_w2',
      actor: 'agent:agt_w2',
    });
    assert.equal(acked.status, 'in_progress');

    await assert.rejects(
      service.reassign({
        taskId: task.id,
        actor: 'human',
        assignee: 'w2',
        note: '重复改派',
      }),
      (error: unknown) => error instanceof CoagentError && error.code === 'conflict',
    );
  });

  it('reassign 最终审计写入失败时在通知新旧 Worker 前完整回滚，仍可重试', async () => {
    dispatcher.agents.push({
      id: 'agt_w2',
      name: 'w2',
      role: 'worker',
      state: 'sleeping',
      vendor: 'claude-code',
      teamId: null,
      projectId: null,
    });
    const task = await delegate();
    const before = await service.get(task.id);
    const deliveredBefore = dispatcher.delivered.length;
    const append = eventLog.append.bind(eventLog);
    let injected = false;
    eventLog.append = async (input) => {
      if (!injected && input.type === TASK_EVENT_TYPES.reassigned) {
        injected = true;
        throw new Error('注入：task.reassigned 审计写入失败');
      }
      return append(input);
    };

    try {
      await assert.rejects(
        service.reassign({ taskId: task.id, actor: 'human', assignee: 'w2' }),
        /task\.reassigned 审计写入失败/,
      );
    } finally {
      eventLog.append = append;
    }

    assert.deepEqual(await service.get(task.id), before);
    assert.equal(dispatcher.delivered.length, deliveredBefore);
    const detail = await spaces.detail(`task:${task.id}`);
    assert.deepEqual(
      detail.members
        .filter((member) => member.type === 'agent')
        .map((member) => member.id),
      ['agt_w1'],
    );
    assert.equal(
      (await eventLog.query({ taskId: task.id, types: [TASK_EVENT_TYPES.reassignRolledBack] }))
        .length,
      1,
    );
  });

  it('reassign 将 blocked Inbox 视为派生投影：清理失败会上报 onError 但不会谎报改派失败', async () => {
    dispatcher.agents.push({
      id: 'agt_w2',
      name: 'w2',
      role: 'worker',
      state: 'sleeping',
      vendor: 'claude-code',
      teamId: null,
      projectId: null,
    });
    const task = await delegate();
    await service.ack({ taskId: task.id, agentId: 'agt_w1', actor: 'agent:agt_w1' });
    fs.writeFileSync(taskDirLayout(task.dir).result, '状态：BLOCKED\n\n等待上游依赖。', 'utf8');
    await service.submit({ taskId: task.id, agentId: 'agt_w1', actor: 'agent:agt_w1' });
    assert.equal((await service.get(task.id)).status, 'blocked');
    assert.equal((await service.inboxProjection().pendingForTask(task.id)).length, 1);

    const observedErrors: unknown[] = [];
    const observedService = new TaskService({
      db: testDb.db,
      eventLog,
      tasksRoot,
      agents: dispatcher,
      spaces,
      teams: noTeams,
      worktrees: unusedWorktreeService(testDb.db),
      repos: noRepos,
      quota: neverFrozenQuota,
      dag: dagObserver(),
      onError: (error) => observedErrors.push(error),
    });
    const injected = new Error('注入：blocked Inbox resolve 写入失败');
    const append = eventLog.append.bind(eventLog);
    eventLog.append = async (input) => {
      if (input.type === INBOX_RESOLVED_EVENT_TYPE) throw injected;
      return append(input);
    };

    let reassigned;
    try {
      reassigned = await observedService.reassign({
        taskId: task.id,
        actor: 'human',
        assignee: 'w2',
      });
    } finally {
      eventLog.append = append;
    }

    assert.equal(reassigned.status, 'assigned');
    assert.equal(reassigned.assigneeAgentId, 'agt_w2');
    assert.equal(observedErrors.length, 1);
    assert.equal(observedErrors[0], injected);
    assert.equal(
      (await observedService.inboxProjection().pendingForTask(task.id)).length,
      1,
      '派生投影清理失败应保留待后续对账，不伪装已解决',
    );
  });

  it('reassign 旧执行者停手通知失败时在通知新人前回滚，避免两人双写', async () => {
    dispatcher.agents.push({
      id: 'agt_w2',
      name: 'w2',
      role: 'worker',
      state: 'sleeping',
      vendor: 'claude-code',
      teamId: null,
      projectId: null,
    });
    const task = await delegate();
    const before = await service.get(task.id);
    dispatcher.failNextSend = '旧执行者暂时收不到改派通知';
    dispatcher.failNextSendAgentId = 'agt_w1';

    await assert.rejects(
      service.reassign({
        taskId: task.id,
        actor: 'human',
        assignee: 'w2',
        note: '由 w2 接手',
      }),
      /旧执行者暂时收不到改派通知/,
    );

    assert.deepEqual(await service.get(task.id), before);
    const detail = await spaces.detail(`task:${task.id}`);
    assert.deepEqual(
      detail.members
        .filter((member) => member.type === 'agent')
        .map((member) => member.id),
      ['agt_w1'],
    );
    assert.equal(
      dispatcher.delivered.filter((message) => message.agentId === 'agt_w2').length,
      0,
      '旧执行者没有确认停手前，新执行者不得收到任务现场',
    );
    assert.equal(
      (await eventLog.query({ taskId: task.id, types: [TASK_EVENT_TYPES.reassigned] })).length,
      1,
      '权威提交事件与紧随的 rollback 事件共同记录这次失败尝试',
    );
    assert.equal(
      (await eventLog.query({ taskId: task.id, types: [TASK_EVENT_TYPES.reassignRolledBack] }))
        .length,
      1,
    );
  });

  it('reassign 投递失败时补偿回原状态、原执行者与原线程成员', async () => {
    dispatcher.agents.push({
      id: 'agt_w2',
      name: 'w2',
      role: 'worker',
      state: 'sleeping',
      vendor: 'claude-code',
      teamId: null,
      projectId: null,
    });
    const task = await delegate();
    await service.ack({ taskId: task.id, agentId: 'agt_w1', actor: 'agent:agt_w1' });
    await testDb.db.query(
      `UPDATE tasks
          SET revision_count = 3,
              last_note = '改派前的执行上下文',
              chain_depth = 6,
              no_progress_count = 2,
              chain_peer_key = 'agent:reassign-original-peer'
        WHERE id = $1`,
      [task.id],
    );
    const before = await service.get(task.id);
    dispatcher.failNextSend = '新人暂时无法启动';
    dispatcher.failNextSendAgentId = 'agt_w2';

    await assert.rejects(
      service.reassign({
        taskId: task.id,
        actor: 'human',
        assignee: 'w2',
        note: '尝试换人',
      }),
      /新人暂时无法启动/,
    );

    const restored = await service.get(task.id);
    assert.deepEqual(restored, before, '改派补偿必须恢复计数、备注与时间戳等全部权威字段');
    const peer = await testDb.db.query<{ chain_peer_key: string | null }>(
      'SELECT chain_peer_key FROM tasks WHERE id = $1',
      [task.id],
    );
    assert.equal(peer.rows[0]!.chain_peer_key, 'agent:reassign-original-peer');
    const taskSpace = await spaces.resolve(`task:${task.id}`);
    const members = await spaces.listMembers(taskSpace.id, { limit: 20 });
    const agentIds = members.members
      .filter((member) => member.type === 'agent')
      .map((member) => member.id);
    assert.ok(agentIds.includes('agt_w1'));
    assert.ok(!agentIds.includes('agt_w2'));
    assert.match(
      dispatcher.delivered.at(-1)!.text,
      /改派未完成|仍是当前执行者/,
      '旧执行者先收到停手后，回滚必须明确通知它继续',
    );

    const rollbacks = await eventLog.query({
      taskId: task.id,
      types: [TASK_EVENT_TYPES.reassignRolledBack],
    });
    assert.equal(rollbacks.length, 1);
  });

  it('reassign 投递失败且成员反向补偿失败时保留一致的新执行者并报告双重原因', async () => {
    dispatcher.agents.push({
      id: 'agt_w2',
      name: 'w2',
      role: 'worker',
      state: 'sleeping',
      vendor: 'claude-code',
      teamId: null,
      projectId: null,
    });
    const task = await delegate();
    dispatcher.failNextSend = '注入：新人投递失败';
    const replace = spaces.replaceTaskAssignee.bind(spaces);
    let replacements = 0;
    spaces.replaceTaskAssignee = async (input) => {
      replacements += 1;
      if (replacements === 2) throw new Error('注入：线程成员反向改派失败');
      return replace(input);
    };

    try {
      await assert.rejects(
        service.reassign({ taskId: task.id, actor: 'human', assignee: 'w2' }),
        (error: unknown) => {
          assert.ok(error instanceof CoagentError);
          assert.equal(error.code, 'internal');
          assert.match(error.message, /新人投递失败/);
          assert.match(error.message, /线程成员反向改派失败/);
          return true;
        },
      );
    } finally {
      spaces.replaceTaskAssignee = replace;
    }

    const authoritative = await service.get(task.id);
    assert.equal(authoritative.status, 'assigned');
    assert.equal(authoritative.assigneeAgentId, 'agt_w2');
    const detail = await spaces.detail(`task:${task.id}`);
    const agentIds = detail.members
      .filter((member) => member.type === 'agent')
      .map((member) => member.id);
    assert.deepEqual(agentIds, ['agt_w2']);
  });

  it('reassign 在改状态/成员前拒绝 Manager，避免造出必然无法提交的死单', async () => {
    dispatcher.agents.push({
      id: 'agt_manager',
      name: 'manager',
      role: 'manager',
      state: 'sleeping',
      vendor: 'claude-code',
      teamId: null,
      projectId: null,
    });
    const task = await delegate();
    await assert.rejects(
      service.reassign({
        taskId: task.id,
        assignee: 'manager',
        actor: 'human',
        note: '错误目标',
      }),
      (error: unknown) => {
        assert.ok(error instanceof CoagentError);
        assert.equal(error.code, 'invalid_request');
        return true;
      },
    );
    const unchanged = await service.get(task.id);
    assert.equal(unchanged.status, 'assigned');
    assert.equal(unchanged.assigneeAgentId, 'agt_w1');
  });

  it('别的 Agent 不能替 Worker 接单/提交', async () => {
    dispatcher.agents.push({
      id: 'agt_w2',
      name: 'w2',
      role: 'worker',
      state: 'sleeping',
      vendor: 'claude-code',
      teamId: null,
      projectId: null,
    });
    const task = await delegate();
    await assert.rejects(
      service.ack({ taskId: task.id, agentId: 'agt_w2', actor: 'agent:agt_w2' }),
      (error: unknown) => {
        assert.ok(error instanceof CoagentError);
        assert.equal(error.code, 'conflict');
        return true;
      },
    );
  });
});

/**
 * 列表的 keyset 分页（审查修复的回归防线）。
 *
 * 内核周期监控原先用 `list({ statuses, limit: 200 })` 捞在办任务，而 list 默认
 * `ORDER BY id DESC`——任务 id 是 base36 时间戳前缀，字典序即时间序，于是在办任务
 * 超过 200 个时，**最老的那些永远落在窗口外**：不催办、不超时升级、不转 blocked。
 * 而监控器的全部意义就是发现卡住的任务，卡住的恰恰是老的，截断方向与目的正好相反。
 *
 * 这里用小页长把"分页必须走得完"这件事钉死，不必真造 200 个任务。
 */
describe('list 的 keyset 分页', () => {
  it('order=asc 时最老的排在最前', async () => {
    const first = await delegate({ title: '第一个' });
    const second = await delegate({ title: '第二个' });
    const third = await delegate({ title: '第三个' });

    const asc = await service.list({ order: 'asc', limit: 10 });
    assert.deepEqual(
      asc.map((t) => t.id),
      [first.id, second.id, third.id],
      'asc 应当按创建顺序返回',
    );

    const desc = await service.list({ limit: 10 });
    assert.equal(desc[0]!.id, third.id, '默认 desc 仍是最新在前');
  });

  it('afterId 排除游标自身，分页能走完全部——一个都不漏', async () => {
    const created: string[] = [];
    for (let i = 0; i < 5; i += 1) {
      created.push((await delegate({ title: `任务 ${i}` })).id);
    }

    // 页长 2、总数 5：必须走三页才能取完，正是原先被截断掉的那种局面
    const PAGE = 2;
    const walked: string[] = [];
    let afterId: string | undefined;
    for (;;) {
      const page = await service.list({
        order: 'asc',
        limit: PAGE,
        ...(afterId === undefined ? {} : { afterId }),
      });
      walked.push(...page.map((t) => t.id));
      if (page.length < PAGE) break;
      afterId = page[page.length - 1]!.id;
    }

    assert.deepEqual(walked, created, '分页遍历必须恰好覆盖全部任务，不重复也不遗漏');
  });

  it('afterId 在 desc 方向取更小的 id', async () => {
    const first = await delegate({ title: 'A' });
    const second = await delegate({ title: 'B' });

    const page = await service.list({ limit: 10, afterId: second.id });
    assert.deepEqual(
      page.map((t) => t.id),
      [first.id],
      'desc + afterId 应当只返回比游标更早的行',
    );
  });
});

/**
 * Agent 间消息投递语义（21 号票）。
 *
 * 覆盖：kind 三档参数校验、request 的可达性判定与错误指引、escalate 沿派单边
 * 解析、四种 UndeliveredReason、防循环三段式（TTL/预算/熔断）、任务线程冻结
 * 执法、afterCompleted 收掉的接口债、成员身份不授予派活能力、
 * request(approval) 与 submit_task 的分界。
 */
function addPeer(id: string, name: string): TaskAgentRef {
  const ref: TaskAgentRef = { id, name, role: 'worker', state: 'sleeping', vendor: 'claude-code', teamId: null, projectId: null };
  dispatcher.agents.push(ref);
  return ref;
}

describe('任务消息的根会话 lineage（Ticket 19）', () => {
  it('先 create 后 assign 的首次唤醒也从任务关联恢复根会话', async () => {
    const root = await service.createConversation({ title: '稍后指派', createdBy: 'human' });
    const task = await service.create({
      title: '先建后派',
      spec: '完成实现并回报。',
      delegatedBy: 'human',
      conversationId: root.id,
    });

    await service.assign({ taskId: task.id, assignee: 'w1', actor: 'human' });

    assert.equal(dispatcher.delivered.at(-1)!.conversationId, root.id);
  });

  it('request/escalate 后续回合沿用任务最早关联的根会话', async () => {
    addPeer('agt_mgr', 'manager');
    const root = await service.createConversation({ title: '根会话', createdBy: 'human' });
    const task = await delegate({
      delegatedBy: 'agent:agt_mgr',
      conversationId: root.id,
    });

    await service.postTaskMessage({
      taskId: task.id,
      text: '请确认接口约束。',
      actor: 'agent:agt_w1',
      agentId: 'agt_w1',
      kind: 'request',
      to: 'manager',
      requestType: 'approval',
    });
    assert.equal(dispatcher.delivered.at(-1)!.conversationId, root.id);

    await service.postTaskMessage({
      taskId: task.id,
      text: '实现被上游依赖阻塞。',
      actor: 'agent:agt_w1',
      agentId: 'agt_w1',
      kind: 'escalate',
      reason: 'blocked',
    });
    assert.equal(dispatcher.delivered.at(-1)!.conversationId, root.id);
  });

  it('提交验收与 revision 重派都沿用根会话，供后续审批回合关联 do --wait', async () => {
    addPeer('agt_mgr', 'manager');
    const root = await service.createConversation({ title: '深链根会话', createdBy: 'human' });
    const task = await delegate({
      delegatedBy: 'agent:agt_mgr',
      conversationId: root.id,
    });
    await service.ack({ taskId: task.id, agentId: 'agt_w1', actor: 'agent:agt_w1' });
    fs.writeFileSync(taskDirLayout(task.dir).result, '状态：SUCCESS\n\n第一版完成。', 'utf8');

    const submitted = await service.submit({
      taskId: task.id,
      agentId: 'agt_w1',
      actor: 'agent:agt_w1',
    });
    assert.equal(submitted.reviewer?.agentId, 'agt_mgr');
    assert.equal(dispatcher.delivered.at(-1)!.agentId, 'agt_mgr');
    assert.equal(dispatcher.delivered.at(-1)!.conversationId, root.id);

    await service.requestRevision({
      taskId: task.id,
      actor: 'agent:agt_mgr',
      agentId: 'agt_mgr',
      reason: '补齐失败分支的测试证据。',
    });
    assert.equal(dispatcher.delivered.at(-1)!.agentId, 'agt_w1');
    assert.equal(dispatcher.delivered.at(-1)!.conversationId, root.id);
  });
});

describe('kind 三档：参数校验（21 号票）', () => {
  it('默认 inform：只落日志，不投递、不唤醒——与本票之前的行为一致', async () => {
    const task = await delegate();
    const before = dispatcher.delivered.length;
    const { event, delivery } = await service.postTaskMessage({
      taskId: task.id,
      text: '已读完需求，开始检索。',
      actor: 'agent:agt_w1',
      agentId: 'agt_w1',
    });
    assert.equal(event.payload.kind, 'inform');
    assert.deepEqual(delivery, { attempted: false });
    assert.equal(dispatcher.delivered.length, before, 'inform 不该触发任何新投递');
  });

  it('inform 给了 to / requestType / reason 会被拒绝——不能让人以为它们生效了', async () => {
    const task = await delegate();
    await assert.rejects(
      service.postTaskMessage({
        taskId: task.id,
        text: 'x',
        actor: 'agent:agt_w1',
        agentId: 'agt_w1',
        to: 'agt_w1',
      }),
      (error: unknown) => {
        assert.ok(error instanceof CoagentError);
        assert.equal(error.code, 'invalid_request');
        return true;
      },
    );
  });

  it('request 缺 to 或 requestType 时报 invalid_request', async () => {
    const task = await delegate();
    await assert.rejects(
      service.postTaskMessage({ taskId: task.id, text: 'x', actor: 'agent:agt_w1', agentId: 'agt_w1', kind: 'request' }),
      (error: unknown) => {
        assert.ok(error instanceof CoagentError);
        assert.equal(error.code, 'invalid_request');
        return true;
      },
    );
    await assert.rejects(
      service.postTaskMessage({
        taskId: task.id,
        text: 'x',
        actor: 'agent:agt_w1',
        agentId: 'agt_w1',
        kind: 'request',
        to: 'w1',
      }),
      (error: unknown) => {
        assert.ok(error instanceof CoagentError);
        assert.equal(error.code, 'invalid_request');
        return true;
      },
    );
  });

  it('escalate 缺 reason 时报 invalid_request；给了 to 也报 invalid_request（收件人由内核解析）', async () => {
    const task = await delegate();
    await assert.rejects(
      service.postTaskMessage({ taskId: task.id, text: 'x', actor: 'agent:agt_w1', agentId: 'agt_w1', kind: 'escalate' }),
      (error: unknown) => {
        assert.ok(error instanceof CoagentError);
        assert.equal(error.code, 'invalid_request');
        return true;
      },
    );
    await assert.rejects(
      service.postTaskMessage({
        taskId: task.id,
        text: 'x',
        actor: 'agent:agt_w1',
        agentId: 'agt_w1',
        kind: 'escalate',
        reason: 'blocked',
        to: 'agt_w1',
      }),
      (error: unknown) => {
        assert.ok(error instanceof CoagentError);
        assert.equal(error.code, 'invalid_request');
        return true;
      },
    );
  });

  it('request/escalate 只能由 Agent 发起，人的 actor 会被拒绝', async () => {
    const task = await delegate();
    await assert.rejects(
      service.postTaskMessage({
        taskId: task.id,
        text: 'x',
        actor: 'human',
        kind: 'request',
        to: 'w1',
        requestType: 'question',
      }),
      (error: unknown) => {
        assert.ok(error instanceof CoagentError);
        assert.equal(error.code, 'invalid_request');
        return true;
      },
    );
  });
});

describe('kind: request（21 号票 §二：可达性判定）', () => {
  it('共处一个协作空间的两个 Worker 之间直接 request 跑通，唤醒对方', async () => {
    addPeer('agt_w2', 'w2');
    const task = await delegate(); // w1 承接
    const { space: peer } = await spaces.createConversationSpace({
      title: 'w1 与 w2 的小队',
      createdBy: 'agent:agt_w1',
      origin: 'agent',
      members: [{ type: 'agent', id: 'agt_w2' }],
    });

    const before = dispatcher.delivered.length;
    const { delivery } = await service.postTaskMessage({
      taskId: task.id,
      text: '这段接口你之前写过吗？',
      actor: 'agent:agt_w1',
      agentId: 'agt_w1',
      kind: 'request',
      to: 'w2',
      requestType: 'question',
    });

    if (!delivery.attempted) throw new Error('expected attempted');
    if (!delivery.delivered) throw new Error(`expected delivered, got ${JSON.stringify(delivery)}`);
    assert.equal(delivery.toAgentId, 'agt_w2');
    assert.equal(delivery.viaSpaceId, peer.id);
    assert.equal(dispatcher.delivered.length, before + 1);
    const sent = dispatcher.delivered[dispatcher.delivered.length - 1]!;
    assert.equal(sent.agentId, 'agt_w2');
    assert.match(sent.text, /request/);
    assert.match(sent.text, /这段接口你之前写过吗/);
  });

  it('to 也接受 `agent:<id>` 形态（Worker 从 get_task 读到的派单方就是这个形态）', async () => {
    addPeer('agt_w2', 'w2');
    const task = await delegate();
    await spaces.createConversationSpace({
      title: 'peer',
      createdBy: 'agent:agt_w1',
      origin: 'agent',
      members: [{ type: 'agent', id: 'agt_w2' }],
    });
    const { delivery } = await service.postTaskMessage({
      taskId: task.id,
      text: 'x',
      actor: 'agent:agt_w1',
      agentId: 'agt_w1',
      kind: 'request',
      to: 'agent:agt_w2',
      requestType: 'question',
    });
    if (!delivery.attempted || !delivery.delivered) throw new Error('expected delivered');
    assert.equal(delivery.toAgentId, 'agt_w2');
  });

  it('不共处任何空间时报错，而不是静默不投；错误里给出「经派单方或拉进同一空间」的指引', async () => {
    addPeer('agt_w2', 'w2');
    const task = await delegate();
    await assert.rejects(
      service.postTaskMessage({
        taskId: task.id,
        text: 'x',
        actor: 'agent:agt_w1',
        agentId: 'agt_w1',
        kind: 'request',
        to: 'w2',
        requestType: 'question',
      }),
      (error: unknown) => {
        assert.ok(error instanceof CoagentError);
        assert.equal(error.code, 'conflict');
        assert.match(error.message, /经派单方|协作空间/);
        return true;
      },
    );
  });

  it('收件人就是自己：same_member 报错', async () => {
    const task = await delegate();
    await assert.rejects(
      service.postTaskMessage({
        taskId: task.id,
        text: 'x',
        actor: 'agent:agt_w1',
        agentId: 'agt_w1',
        kind: 'request',
        to: 'w1',
        requestType: 'question',
      }),
      (error: unknown) => {
        assert.ok(error instanceof CoagentError);
        assert.equal(error.code, 'conflict');
        return true;
      },
    );
  });

  it('recipient_undeliverable：收件人可达但此刻投不进去（停用/异常），报错且线程留下审计事件', async () => {
    addPeer('agt_w2', 'w2');
    const task = await delegate();
    await spaces.createConversationSpace({
      title: 'peer',
      createdBy: 'agent:agt_w1',
      origin: 'agent',
      members: [{ type: 'agent', id: 'agt_w2' }],
    });
    dispatcher.failNextSend = 'w2 已停用，消息不会唤醒它';
    await assert.rejects(
      service.postTaskMessage({
        taskId: task.id,
        text: 'x',
        actor: 'agent:agt_w1',
        agentId: 'agt_w1',
        kind: 'request',
        to: 'w2',
        requestType: 'question',
      }),
      (error: unknown) => {
        assert.ok(error instanceof CoagentError);
        assert.equal(error.code, 'conflict');
        assert.match(error.message, /w2 已停用/);
        return true;
      },
    );
    const undelivered = await eventLog.query({
      taskId: task.id,
      types: [TASK_EVENT_TYPES.messageUndelivered],
    });
    assert.equal(undelivered.length, 1);
    assert.equal(undelivered[0]!.payload.reason, 'recipient_undeliverable');
  });
});

describe('kind: escalate（沿派单边解析，21 号票）', () => {
  it('自动解析到派单方 Agent——发起者不需要知道它是谁', async () => {
    addPeer('agt_mgr', 'manager');
    const task = await delegate({ delegatedBy: 'agent:agt_mgr' });
    const before = dispatcher.delivered.length;
    const { delivery } = await service.postTaskMessage({
      taskId: task.id,
      text: '这活卡住了，缺一份配置文件。',
      actor: 'agent:agt_w1',
      agentId: 'agt_w1',
      kind: 'escalate',
      reason: 'blocked',
    });
    if (!delivery.attempted || !delivery.delivered) throw new Error('expected delivered');
    assert.equal(delivery.toAgentId, 'agt_mgr');
    assert.equal(dispatcher.delivered.length, before + 1);
    const sent = dispatcher.delivered[dispatcher.delivered.length - 1]!;
    assert.equal(sent.agentId, 'agt_mgr');
    assert.match(sent.text, /escalate/);
  });

  it('escalate 不受空间约束——即使没有额外共处的空间，派单方与承接方恒共处任务线程本身', async () => {
    addPeer('agt_mgr', 'manager');
    const task = await delegate({ delegatedBy: 'agent:agt_mgr' });
    const { delivery } = await service.postTaskMessage({
      taskId: task.id,
      text: 'x',
      actor: 'agent:agt_w1',
      agentId: 'agt_w1',
      kind: 'escalate',
      reason: 'timeout',
    });
    assert.equal(delivery.attempted, true);
  });

  it('解析不到 Agent（派单方是人）时转人，不静默丢弃', async () => {
    const task = await delegate(); // delegatedBy 默认 'human'
    const { delivery } = await service.postTaskMessage({
      taskId: task.id,
      text: '需要人来决定',
      actor: 'agent:agt_w1',
      agentId: 'agt_w1',
      kind: 'escalate',
      reason: 'conflict',
    });
    if (!delivery.attempted) throw new Error('expected attempted');
    if (delivery.delivered) throw new Error('expected not delivered to an agent');
    assert.equal(delivery.reason, 'escalated_to_human');

    const notifications = await eventLog.query({
      types: [NOTIFICATION_TASK_EVENT_TYPES.messageEscalated],
      taskId: task.id,
    });
    assert.equal(notifications.length, 1);
    const undelivered = await eventLog.query({
      taskId: task.id,
      types: [TASK_EVENT_TYPES.messageUndelivered],
    });
    assert.equal(undelivered.length, 1);
    assert.equal(undelivered[0]!.payload.reason, 'escalated_to_human');
  });

  it('发起者本身就是这条线程的派单方 → 转人（06 号票之后语义不变，沿的是线程的派单边）', async () => {
    addPeer('agt_mgr', 'manager');
    const task = await delegate({ delegatedBy: 'agent:agt_mgr' });
    const { delivery } = await service.postTaskMessage({
      taskId: task.id,
      text: '我自己缺一个决定',
      actor: 'agent:agt_mgr',
      agentId: 'agt_mgr',
      kind: 'escalate',
      reason: 'conflict',
    });
    if (!delivery.attempted) throw new Error('expected attempted');
    if (delivery.delivered) throw new Error('expected not delivered');
    assert.equal(delivery.reason, 'escalated_to_human');
    // 转人时要告诉发起者正确的动作是什么。Leader 在自己派出去的子任务上
    // escalate 正是这一档，而它真正该做的是去 Manager 派给它的那条线程上 escalate。
    assert.match(delivery.detail, /没有更上一级/);
    assert.match(delivery.detail, /Leader/);
  });
});

describe('防循环三段式（21 号票；推演 §3.4、§4.6）', () => {
  it('状态推进（ack）把链深与无进展计数一并清零', async () => {
    addPeer('agt_w2', 'w2');
    const task = await delegate();
    await spaces.createConversationSpace({
      title: 'peer',
      createdBy: 'agent:agt_w1',
      origin: 'agent',
      members: [{ type: 'agent', id: 'agt_w2' }],
    });
    await service.postTaskMessage({
      taskId: task.id,
      text: 'q1',
      actor: 'agent:agt_w1',
      agentId: 'agt_w1',
      kind: 'request',
      to: 'w2',
      requestType: 'question',
    });
    let fresh = await service.get(task.id);
    assert.equal(fresh.chainDepth, 1);
    assert.equal(fresh.noProgressCount, 1);

    await service.ack({ taskId: task.id, agentId: 'agt_w1', actor: 'agent:agt_w1' });
    fresh = await service.get(task.id);
    assert.equal(fresh.chainDepth, 0, '状态推进应清零链深');
    assert.equal(fresh.noProgressCount, 0, '状态推进也应清零无进展预算');
  });

  it('人发起的消息重开因果链，但不清空无进展预算——两者的重置条件不同', async () => {
    addPeer('agt_w2', 'w2');
    const task = await delegate();
    await spaces.createConversationSpace({
      title: 'peer',
      createdBy: 'agent:agt_w1',
      origin: 'agent',
      members: [{ type: 'agent', id: 'agt_w2' }],
    });
    await service.postTaskMessage({
      taskId: task.id,
      text: 'q1',
      actor: 'agent:agt_w1',
      agentId: 'agt_w1',
      kind: 'request',
      to: 'w2',
      requestType: 'question',
    });
    // 人插一句话（v1 尚无 CLI/REST 入口，这里直连内核 API——见 service.ts 的说明）
    await service.postTaskMessage({ taskId: task.id, text: '人插一句', actor: 'human' });

    const fresh = await service.get(task.id);
    assert.equal(fresh.chainDepth, 0, '人发起的消息应清空链深');
    assert.equal(fresh.noProgressCount, 1, '但不该清空无进展预算');
  });

  it('因果链 TTL：连续投递超过上限即熔断转人，不再投给原定收件人', async () => {
    addPeer('agt_w2', 'w2');
    const custom = createServiceWithLoopGuard({ maxChainDepth: 2, maxNoProgressMessages: 50 });
    const task = await custom.delegate({ title: 'x', spec: 'y', assignee: 'w1', delegatedBy: 'human' });
    await spaces.createConversationSpace({
      title: 'peer',
      createdBy: 'agent:agt_w1',
      origin: 'agent',
      members: [{ type: 'agent', id: 'agt_w2' }],
    });

    const first = await custom.postTaskMessage({
      taskId: task.id,
      text: 'q1',
      actor: 'agent:agt_w1',
      agentId: 'agt_w1',
      kind: 'request',
      to: 'w2',
      requestType: 'question',
    });
    if (!first.delivery.attempted || !first.delivery.delivered) throw new Error('第一条应正常投递');

    const second = await custom.postTaskMessage({
      taskId: task.id,
      text: 'q2',
      actor: 'agent:agt_w2',
      agentId: 'agt_w2',
      kind: 'request',
      to: 'w1',
      requestType: 'question',
    });
    if (!second.delivery.attempted || !second.delivery.delivered) throw new Error('第二条应正常投递');

    const third = await custom.postTaskMessage({
      taskId: task.id,
      text: 'q3',
      actor: 'agent:agt_w1',
      agentId: 'agt_w1',
      kind: 'request',
      to: 'w2',
      requestType: 'question',
    });
    if (!third.delivery.attempted) throw new Error('expected attempted');
    if (third.delivery.delivered) throw new Error('第三条应撞上 TTL，不该投成');
    assert.equal(third.delivery.reason, 'chain_ttl');
    assert.equal(third.delivery.chainDepth, 3);

    const notifications = await eventLog.query({
      types: [NOTIFICATION_TASK_EVENT_TYPES.messageEscalated],
      taskId: task.id,
    });
    assert.equal(notifications.length, 1);
    const undelivered = await eventLog.query({
      taskId: task.id,
      types: [TASK_EVENT_TYPES.messageUndelivered],
    });
    assert.equal(undelivered.length, 1);
    assert.equal(undelivered[0]!.payload.reason, 'chain_ttl');
  });

  it('无进展预算：链深因人发起消息反复重置，但预算持续累积直至熔断', async () => {
    addPeer('agt_w2', 'w2');
    const custom = createServiceWithLoopGuard({ maxChainDepth: 2, maxNoProgressMessages: 4 });
    const task = await custom.delegate({ title: 'x', spec: 'y', assignee: 'w1', delegatedBy: 'human' });
    await spaces.createConversationSpace({
      title: 'peer',
      createdBy: 'agent:agt_w1',
      origin: 'agent',
      members: [{ type: 'agent', id: 'agt_w2' }],
    });

    // 连续 5 次：request → 人插一句重开链深（不清预算）。链深因此稳定停在 1，
    // 从不撞上 maxChainDepth=2；但无进展预算每次都 +1，第 5 次（5 > 4）熔断。
    for (let i = 0; i < 5; i += 1) {
      const { delivery } = await custom.postTaskMessage({
        taskId: task.id,
        text: `q${i}`,
        actor: 'agent:agt_w1',
        agentId: 'agt_w1',
        kind: 'request',
        to: 'w2',
        requestType: 'question',
      });
      if (i < 4) {
        if (!delivery.attempted || !delivery.delivered) {
          throw new Error(`第 ${i + 1} 次应正常投递，实得 ${JSON.stringify(delivery)}`);
        }
        assert.equal(delivery.chainDepth, 1, '每次都在人插话后重开，链深应稳定为 1');
        await custom.postTaskMessage({ taskId: task.id, text: '人插一句', actor: 'human' });
      } else {
        if (!delivery.attempted) throw new Error('expected attempted');
        if (delivery.delivered) throw new Error('第 5 次应撞上无进展预算，不该投成');
        assert.equal(delivery.reason, 'no_progress_budget');
        assert.equal(delivery.noProgressCount, 5);
      }
    }
  });

  it('TTL 先判、预算后判：两者同时撞上时报 chain_ttl（更接近根因）', async () => {
    addPeer('agt_w2', 'w2');
    const custom = createServiceWithLoopGuard({ maxChainDepth: 2, maxNoProgressMessages: 2 });
    const task = await custom.delegate({ title: 'x', spec: 'y', assignee: 'w1', delegatedBy: 'human' });
    await spaces.createConversationSpace({
      title: 'peer',
      createdBy: 'agent:agt_w1',
      origin: 'agent',
      members: [{ type: 'agent', id: 'agt_w2' }],
    });
    await custom.postTaskMessage({
      taskId: task.id,
      text: 'q1',
      actor: 'agent:agt_w1',
      agentId: 'agt_w1',
      kind: 'request',
      to: 'w2',
      requestType: 'question',
    });
    await custom.postTaskMessage({
      taskId: task.id,
      text: 'q2',
      actor: 'agent:agt_w2',
      agentId: 'agt_w2',
      kind: 'request',
      to: 'w1',
      requestType: 'question',
    });
    const { delivery } = await custom.postTaskMessage({
      taskId: task.id,
      text: 'q3',
      actor: 'agent:agt_w1',
      agentId: 'agt_w1',
      kind: 'request',
      to: 'w2',
      requestType: 'question',
    });
    if (!delivery.attempted) throw new Error('expected attempted');
    if (delivery.delivered) throw new Error('expected breach');
    assert.equal(delivery.chainDepth, 3);
    assert.equal(delivery.noProgressCount, 3);
    assert.equal(delivery.reason, 'chain_ttl', '两个上限同时撞上时应报更接近根因的 chain_ttl');
  });

  /**
   * 链深按"对话对象"区分，不是按任务整体池化（收口复核提的问题：per-任务列
   * 与"消息带链深度"这条因果链概念之间有一层需要澄清的差别）。
   *
   * 反例场景：Worker 依次问两个互不相关的 peer 各一句话——这是正常的并行协作，
   * 不是打转。如果链深按任务整体累加，第二问就会被错记成"链深 2"，无端逼近
   * 熔断；这里验证它们各自都记成链深 1。
   */
  it('依次问两个不相关的 peer：链深不该互相污染，各自都是链深 1', async () => {
    addPeer('agt_w2', 'w2');
    addPeer('agt_w3', 'w3');
    const task = await delegate(); // w1 承接
    await spaces.createConversationSpace({
      title: 'w1 与 w2',
      createdBy: 'agent:agt_w1',
      origin: 'agent',
      members: [{ type: 'agent', id: 'agt_w2' }],
    });
    await spaces.createConversationSpace({
      title: 'w1 与 w3',
      createdBy: 'agent:agt_w1',
      origin: 'agent',
      members: [{ type: 'agent', id: 'agt_w3' }],
    });

    const toW2 = await service.postTaskMessage({
      taskId: task.id,
      text: '问 w2 一件事',
      actor: 'agent:agt_w1',
      agentId: 'agt_w1',
      kind: 'request',
      to: 'w2',
      requestType: 'question',
    });
    if (!toW2.delivery.attempted || !toW2.delivery.delivered) throw new Error('expected delivered');
    assert.equal(toW2.delivery.chainDepth, 1);

    const toW3 = await service.postTaskMessage({
      taskId: task.id,
      text: '问 w3 一件不相关的事',
      actor: 'agent:agt_w1',
      agentId: 'agt_w1',
      kind: 'request',
      to: 'w3',
      requestType: 'question',
    });
    if (!toW3.delivery.attempted || !toW3.delivery.delivered) throw new Error('expected delivered');
    assert.equal(
      toW3.delivery.chainDepth,
      1,
      '换了不相关的对话对象，链深应当从 1 重新算起，不是接着 w1↔w2 那条链累加成 2',
    );

    // 但无进展预算仍按任务整体累加——它是这类"多方同时都有点动静"场景的后备防线
    assert.equal(toW3.delivery.noProgressCount, 2);

    // 回到与 w2 的对话：链深重新从 1 算起（因为上一次记的对话对象是 w1-w3）
    const backToW2 = await service.postTaskMessage({
      taskId: task.id,
      text: '继续问 w2',
      actor: 'agent:agt_w1',
      agentId: 'agt_w1',
      kind: 'request',
      to: 'w2',
      requestType: 'question',
    });
    if (!backToW2.delivery.attempted || !backToW2.delivery.delivered) throw new Error('expected delivered');
    assert.equal(backToW2.delivery.chainDepth, 1);
  });
});

describe('任务线程投递前执法空间冻结（收掉 24 号票留下的接口债）', () => {
  it('任务收尾后，投递即时失效——含 inform，不止是 request/escalate', async () => {
    const task = await delegate();
    // 冻结前：inform 正常落库
    await service.postTaskMessage({ taskId: task.id, text: '开工了', actor: 'agent:agt_w1', agentId: 'agt_w1' });

    await service.ack({ taskId: task.id, agentId: 'agt_w1', actor: 'agent:agt_w1' });
    fs.writeFileSync(taskDirLayout(task.dir).result, '状态：SUCCESS\n\n干完了。', 'utf8');
    await service.submit({ taskId: task.id, agentId: 'agt_w1', actor: 'agent:agt_w1' });
    await service.accept({ taskId: task.id, actor: 'human' });
    assert.equal((await service.get(task.id)).status, 'completed');

    await assert.rejects(
      service.postTaskMessage({ taskId: task.id, text: '还能说话吗', actor: 'agent:agt_w1', agentId: 'agt_w1' }),
      (error: unknown) => {
        assert.ok(error instanceof CoagentError);
        assert.equal(error.code, 'conflict');
        assert.match(error.message, /冻结/);
        return true;
      },
    );
  });
});

describe('afterCompleted 遵守会话冻结（收掉 24 号票留下的接口债）', () => {
  async function setupCompletableTask(): Promise<{ conversationId: string; taskId: string }> {
    addPeer('agt_mgr', 'manager');
    const conversation = await service.createConversation({ title: '聊聊', createdBy: 'agent:agt_mgr' });
    const task = await delegate({ delegatedBy: 'agent:agt_mgr', conversationId: conversation.id });
    await service.ack({ taskId: task.id, agentId: 'agt_w1', actor: 'agent:agt_w1' });
    fs.writeFileSync(taskDirLayout(task.dir).result, '状态：SUCCESS\n\n干完了。', 'utf8');
    await service.submit({ taskId: task.id, agentId: 'agt_w1', actor: 'agent:agt_w1' });
    return { conversationId: conversation.id, taskId: task.id };
  }

  it('会话未冻结：验收方通过后在人机频道收到完工报告', async () => {
    const { taskId } = await setupCompletableTask();
    const before = dispatcher.delivered.filter((d) => d.agentId === 'agt_mgr').length;
    await service.accept({ taskId, actor: 'agent:agt_mgr', agentId: 'agt_mgr' });
    const after = dispatcher.delivered.filter((d) => d.agentId === 'agt_mgr').length;
    assert.equal(after, before + 1, '验收方应额外收到一条完工报告');
    assert.match(dispatcher.delivered[dispatcher.delivered.length - 1]!.text, /已关单/);
  });

  it('会话已冻结：验收方不再收到完工报告，但会话线程仍留下"任务已完成"的事件（历史可读）', async () => {
    const { conversationId, taskId } = await setupCompletableTask();
    await spaces.freeze({ spaceRef: `conversation:${conversationId}`, actor: 'human' });

    const before = dispatcher.delivered.filter((d) => d.agentId === 'agt_mgr').length;
    await service.accept({ taskId, actor: 'agent:agt_mgr', agentId: 'agt_mgr' });
    const after = dispatcher.delivered.filter((d) => d.agentId === 'agt_mgr').length;
    assert.equal(after, before, '会话已冻结，验收方不该再收到完工报告直投');

    const completedEvents = await eventLog.query({
      conversationId,
      types: [CONVERSATION_EVENT_TYPES.taskCompleted],
    });
    assert.equal(completedEvents.length, 1, '会话线程仍应留下"任务已完成"的事件');
  });
});

describe('共处一个空间只给通信能力，不给派活能力（21 号票语境下的回归锁）', () => {
  it('两个 Worker 之间的 request 跑通之后，Worker 的工具面依然没有 delegate_task', async () => {
    addPeer('agt_w2', 'w2');
    const task = await delegate();
    await spaces.createConversationSpace({
      title: 'peer',
      createdBy: 'agent:agt_w1',
      origin: 'agent',
      members: [{ type: 'agent', id: 'agt_w2' }],
    });
    const { delivery } = await service.postTaskMessage({
      taskId: task.id,
      text: '帮我看看这个',
      actor: 'agent:agt_w1',
      agentId: 'agt_w1',
      kind: 'request',
      to: 'w2',
      requestType: 'question',
    });
    if (!delivery.attempted || !delivery.delivered) throw new Error('通信必须先跑通，否则下面的断言没有意义');

    // 共处空间不影响"派活"这条本来就存在、也本来就不受空间约束的能力——
    // 派活是否可行由 delegate_task 自己的规则决定，与空间成员身份无关。
    const secondTask = await service.delegate({
      title: '另一件事',
      spec: 's',
      assignee: 'w2',
      delegatedBy: 'agent:agt_w1',
    });
    assert.equal(secondTask.assigneeAgentId, 'agt_w2');

    // 但 Worker 的 MCP 工具面永远没有 delegate_task——分权靠"没注册"，
    // 与它此刻共处哪些空间毫无关系。
    assert.ok(!toolsForRole('worker').includes('delegate_task'));
  });
});

describe('request(approval) 与 submit_task 的语义分界（推演 §4.4 的真实风险）', () => {
  it('request(approval) 从不改变任务状态——即使被当成"提交"误用', async () => {
    addPeer('agt_mgr', 'manager');
    const task = await delegate({ delegatedBy: 'agent:agt_mgr' });
    await service.ack({ taskId: task.id, agentId: 'agt_w1', actor: 'agent:agt_w1' });
    assert.equal((await service.get(task.id)).status, 'in_progress');
    // ack 本身就是一次状态迁移；下面要断言的是"这条 request(approval) 没有*再*
    // 产生一次"，所以先记下此刻已有几条，用变化量而不是绝对数判断。
    const statusChangesBefore = await eventLog.query({
      taskId: task.id,
      types: [TASK_EVENT_TYPES.statusChanged],
    });

    const { delivery } = await service.postTaskMessage({
      taskId: task.id,
      text: '这活我做完了，方案 A 还是方案 B？',
      actor: 'agent:agt_w1',
      agentId: 'agt_w1',
      kind: 'request',
      to: 'manager',
      requestType: 'approval',
    });
    if (!delivery.attempted || !delivery.delivered) throw new Error('expected delivered');

    const after = await service.get(task.id);
    assert.equal(after.status, 'in_progress', 'request(approval) 绝不能推进任务状态');
    assert.equal(after.resultStatus, null, '也绝不能带出一个结构化结果');

    const statusChangesAfter = await eventLog.query({
      taskId: task.id,
      types: [TASK_EVENT_TYPES.statusChanged],
    });
    assert.equal(
      statusChangesAfter.length,
      statusChangesBefore.length,
      'request(approval) 不该产生任何新的状态迁移事件',
    );
    const submissions = await eventLog.query({
      taskId: task.id,
      types: [TASK_EVENT_TYPES.resultSubmitted, TASK_EVENT_TYPES.reviewRequested],
    });
    assert.equal(submissions.length, 0, 'request(approval) 不该被内核当成提交或验收请求处理');

    const sent = dispatcher.delivered[dispatcher.delivered.length - 1]!;
    assert.match(sent.text, /不是请你验收/, '投给收件人的正文要把 approval 与验收的分界讲清楚');
  });
});
