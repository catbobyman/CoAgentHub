import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createTaskTestEnv, type TaskTestEnv } from '../helpers/task-env.js';
import { CONVERSATION_EVENT_TYPES } from '../../src/kernel/tasks/events.js';
import type { AppendEventInput, KernelEvent } from '../../src/kernel/events/types.js';

/**
 * startWork direct 分支的失败原子性（Ticket 19 §7B）。
 *
 * direct 分支的顺序是 routeWorker → doCreateConversation → postConversationMessage
 * → delegate，而项目存在性/开放状态在 delegate 内部才校验。`--project` 指向
 * 不存在或已暂停的项目时，错误返回了，但 Conversation、协作空间与首条消息
 * 已经落库——一条永远等不到派单的空人机频道。
 *
 * 计数一律走 DB 直查 + 目录直读，不用带 limit 的列表；并且在每个失败断言之前
 * 先成功直派一次，证明这套查询看得见数据（"空集会说谎"红线）。
 */
describe('startWork direct 失败原子性（Ticket 19 §7B）', () => {
  let env: TaskTestEnv;

  beforeEach(async () => {
    env = await createTaskTestEnv();
  });

  afterEach(async () => {
    await env.close();
  });

  interface Scene {
    conversations: number;
    spaces: number;
    conversationMessages: number;
    tasks: number;
    taskDirs: number;
    delivered: number;
  }

  async function scene(): Promise<Scene> {
    const count = async (sql: string): Promise<number> => {
      const { rows } = await env.testDb.db.query<{ n: number }>(sql);
      return Number(rows[0]!.n);
    };
    return {
      conversations: await count('select count(*)::int as n from conversations'),
      spaces: await count('select count(*)::int as n from collaboration_spaces'),
      conversationMessages: await count(
        `select count(*)::int as n from events where type = '${CONVERSATION_EVENT_TYPES.message}'`,
      ),
      tasks: await count('select count(*)::int as n from tasks'),
      taskDirs: fs.readdirSync(env.tasksRoot).length,
      delivered: env.delivered.length,
    };
  }

  /**
   * 先成功直派一次，返回成功后的现场快照。
   * 快照里的每一项都必须比全新库大，否则后面的"与基线一致"断言是空集说谎。
   */
  async function establishNonEmptyBaseline(): Promise<Scene> {
    const empty = await scene();
    await env.taskService.startWork({ request: '基线：一次成功的直派', direct: true });
    const baseline = await scene();
    assert.ok(baseline.conversations > empty.conversations, '查询必须看得见 Conversation 行');
    assert.ok(baseline.spaces > empty.spaces, '查询必须看得见协作空间');
    assert.ok(
      baseline.conversationMessages > empty.conversationMessages,
      '查询必须看得见会话消息事件',
    );
    assert.ok(baseline.tasks > empty.tasks, '查询必须看得见 task 行');
    assert.ok(baseline.taskDirs > empty.taskDirs, '查询必须看得见任务目录');
    assert.ok(baseline.delivered > empty.delivered, '查询必须看得见派单投递记录');
    return baseline;
  }

  it('direct 指定不存在的项目：拒绝后不留会话、空间、消息、任务任何残留', async () => {
    await env.createAgent({ name: 'direct-atomicity-worker' });
    const baseline = await establishNonEmptyBaseline();

    await assert.rejects(
      env.taskService.startWork({
        request: '把活派到不存在的项目',
        direct: true,
        projectId: 'prj_nope',
      }),
      (error: unknown) => (error as { code?: string }).code === 'project_not_found',
    );

    assert.deepEqual(
      await scene(),
      baseline,
      '项目校验失败发生在建会话之后：Conversation/空间/消息成了孤儿',
    );
  });

  it('direct 指定已暂停的项目：拒绝后同样零残留', async () => {
    await env.createAgent({ name: 'direct-atomicity-worker' });
    await establishNonEmptyBaseline();
    const project = await env.projectService.createProject({
      name: '已暂停的项目',
      createdBy: 'human',
      activate: true,
    });
    await env.projectService.pause({ projectId: project.id });
    // 建项目自身会建项目空间/写事件，快照取在 pause 之后，
    // 失败前后对比的基线必须包含这些合法现场
    const withPausedProject = await scene();

    await assert.rejects(
      env.taskService.startWork({
        request: '把活派到暂停中的项目',
        direct: true,
        projectId: project.id,
      }),
      (error: unknown) => (error as { code?: string }).code === 'conflict',
    );

    assert.deepEqual(
      await scene(),
      withPausedProject,
      'paused 项目校验失败发生在建会话之后：Conversation/空间/消息成了孤儿',
    );
  });

  it('postConversationMessage 自身失败：保留空会话（与 manager 分支同款语义），不建任务', async () => {
    await env.createAgent({ name: 'direct-atomicity-worker' });
    const baseline = await establishNonEmptyBaseline();

    const injected = new Error('注入：会话首条消息无法写入');
    const originalAppend = env.eventLog.append.bind(env.eventLog);
    let failed = false;
    env.eventLog.append = (async (input: AppendEventInput): Promise<KernelEvent> => {
      if (!failed && input.type === CONVERSATION_EVENT_TYPES.message) {
        failed = true;
        throw injected;
      }
      return originalAppend(input);
    }) as typeof env.eventLog.append;

    try {
      await assert.rejects(
        env.taskService.startWork({ request: '首条消息写不进去的直派', direct: true }),
        (error: unknown) => {
          assert.equal(error, injected, '消息写入失败必须原样抛给调用方，不得吞');
          return true;
        },
      );
    } finally {
      env.eventLog.append = originalAppend;
    }

    const after = await scene();
    // 现有保留语义：会话是一等对象，人可能想接着改口，所以消息写失败时
    // 会话与它的空间被保留（与 startWorkViaManager 的同款失败一致）；
    // 但消息、任务、任务目录、投递都不允许存在。
    assert.equal(after.conversations, baseline.conversations + 1, '空会话按现有语义保留');
    assert.equal(after.spaces, baseline.spaces + 1, '会话空间随会话保留');
    assert.equal(after.conversationMessages, baseline.conversationMessages, '失败的消息不得落库');
    assert.equal(after.tasks, baseline.tasks, '消息都没记上，任务绝不能物化');
    assert.equal(after.taskDirs, baseline.taskDirs, '不得留下任务目录');
    assert.equal(after.delivered, baseline.delivered, '不得有派单投递');
  });
});
