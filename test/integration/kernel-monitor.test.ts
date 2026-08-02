import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createTaskTestEnv, type TaskTestEnv } from '../helpers/task-env.js';
import { AgentMonitor, type AgentMonitorOptions, type SupervisedAgents } from '../../src/kernel/agents/monitor.js';
import { CoagentError } from '../../src/shared/errors.js';
import { taskDirLayout } from '../../src/kernel/tasks/directory.js';
import { TASK_EVENT_TYPES, NOTIFICATION_TASK_EVENT_TYPES } from '../../src/kernel/tasks/events.js';
import { AGENT_EVENT_TYPES } from '../../src/kernel/agents/events.js';
import { actorForAgent } from '../../src/kernel/events/types.js';

/**
 * 内核周期监控（票 010，SPEC §7："周期监控内核化，无 Agent Heartbeat"）。
 *
 * 这里钉的是那个**平台毫无反应**的空洞：Worker 结束了回合却既没 ack 也没 submit
 * 时，在此之前人唯一能观察到的是 `coagent do --wait` 最后超时。
 *
 * 用假监督者（{@link SupervisedAgents} 窄接口）而不是真的 AgentSupervisor：
 * 这条链要验的是"卡住 → 催办 → 转人"的判定，不是进程管理，
 * 而真监督者会真的拉 CLI 子进程、真的烧订阅额度（SPEC §2 约束 2）。
 */

let env: TaskTestEnv;
let monitor: AgentMonitor;
/**
 * 注入时钟：以真实「现在」为基线往前拨。
 *
 * 不能写死一个日期——事件时间戳来自数据库的 `now()`，写死的话真实时间越过那个
 * 日期之后，`now - lastActivityAt` 会变成负数，整组用例会突然全部失效。
 */
let clock = Date.now();
const logs: string[] = [];

/** 假监督者：只回答"这个 Agent 现在怎么样"，三个维护动作记账即可。 */
function fakeSupervisor(overrides: Partial<SupervisedAgents> = {}): SupervisedAgents {
  return {
    async get(idOrName) {
      const agent = await env.agentStore.resolve(idOrName);
      return { id: agent.id, name: agent.name, state: agent.state, lastError: agent.lastError };
    },
    // 默认"没有欠投的消息"。真实现读的是 per-Agent 消费游标（见 AgentSupervisor）；
    // 要验"话还没传到就不该判它卡住"的用例把它覆盖成 true。
    async hasPendingMessages() {
      return false;
    },
    async reconcile() {
      return { repaired: [] };
    },
    async releaseStuckTurns() {
      return { released: [] };
    },
    async sleepIdleAgents() {
      return { slept: [] };
    },
    ...overrides,
  };
}

function makeMonitor(
  settings: Partial<{ maxNudges: number; ackMs: number; stallMs: number }> = {},
  supervisor: SupervisedAgents = fakeSupervisor(),
): AgentMonitor {
  return new AgentMonitor({
    supervisor,
    taskService: env.taskService,
    eventLog: env.eventLog,
    // 11 号票的必填装配依赖（红线"必填优于可选"）：本组用例不验额度池，
    // 传一个记账桩钉住"sweep 每轮都会调它"即可，真的池在 vendor-pools 测试里验。
    quotaPools: { releaseExpired: async () => [] },
    settings: {
      // 0 = 不起周期定时器；用例显式调 sweep()，避免定时器与断言赛跑
      intervalMs: 0,
      taskAckTimeoutMs: settings.ackMs ?? 60_000,
      taskStallTimeoutMs: settings.stallMs ?? 300_000,
      maxNudges: settings.maxNudges ?? 2,
    },
    now: () => clock,
    onLog: (message) => logs.push(message),
  });
}

async function delegate(assignee: string, title = '写一份报告'): Promise<string> {
  const task = await env.taskService.delegate({
    title,
    spec: '做完写进 result.md。验收标准：有结论。',
    assignee,
    delegatedBy: 'human',
  });
  return task.id;
}

beforeEach(async () => {
  env = await createTaskTestEnv();
  clock = Date.now();
  logs.length = 0;
});

afterEach(async () => {
  await monitor?.stop().catch(() => undefined);
  await env?.close();
});

describe('任务超时由内核定时器发现，构造带上下文事件定向唤醒（SPEC §7）', () => {
  it('派出去没人 ack → 到点催办，消息带全现场且投给执行者', async () => {
    const worker = await env.createAgent({ name: 'w1' });
    const taskId = await delegate(worker.id);
    monitor = makeMonitor({ ackMs: 60_000 });

    // 还没到点：一条催办都不该有（催办要烧一轮额度）
    clock += 30_000;
    await monitor.sweep();
    assert.equal(env.delivered.filter((d) => /内核催办/.test(d.message.text)).length, 0);

    clock += 60_000;
    await monitor.sweep();

    const nudges = env.delivered.filter((d) => /内核催办/.test(d.message.text));
    assert.equal(nudges.length, 1, '到点该催一次');
    assert.equal(nudges[0]!.agentId, worker.id, '催办要定向投给执行者');
    const text = nudges[0]!.message.text;
    assert.match(text, new RegExp(taskId), '催办必须带任务 id —— 它可能是唤醒一个休眠 Agent 的那条消息');
    assert.match(text, /spec\.md|需求/, '还要带任务目录现场，否则会得到一句"哪个任务？"');
    assert.match(text, /ack_task/, '要给出明确的下一步');

    const events = await env.eventLog.query({ taskId, types: [TASK_EVENT_TYPES.nudged], limit: 10 });
    assert.equal(events.length, 1);
    assert.equal(events[0]!.payload.delivered, true, '催到没催到必须如实入库');
    assert.equal(events[0]!.payload.kind, 'ack_timeout');
  });

  it('已 ack 但线程长时间没动静 → 按"停滞"催，文案与未接单那条不同', async () => {
    const worker = await env.createAgent({ name: 'w1' });
    const taskId = await delegate(worker.id);
    await env.taskService.ack({ taskId, actor: actorForAgent(worker.id), agentId: worker.id });
    monitor = makeMonitor({ stallMs: 120_000 });

    clock += 300_000;
    await monitor.sweep();

    const events = await env.eventLog.query({ taskId, types: [TASK_EVENT_TYPES.nudged], limit: 10 });
    assert.equal(events.length, 1);
    assert.equal(events[0]!.payload.kind, 'stalled');
    const text = env.delivered.at(-1)!.message.text;
    assert.match(text, /没有任何动静/);
    assert.match(text, /不要重新从头做一遍/, '停滞催办要防它把已经做过的活重来一遍');
  });

  it('Worker 在干活时说过话就不算停滞：进度播报会推迟催办', async () => {
    // 判据必须看事件流而不是 tasks.updated_at —— send_message 一条都不碰 tasks 表，
    // 用 updated_at 判的话，一个正干得热火朝天的 Worker 会被打断
    const worker = await env.createAgent({ name: 'w1' });
    const taskId = await delegate(worker.id);
    await env.taskService.ack({ taskId, actor: actorForAgent(worker.id), agentId: worker.id });
    monitor = makeMonitor({ stallMs: 120_000 });

    await env.taskService.postTaskMessage({
      taskId,
      text: '进度：已读需求，正在写',
      actor: actorForAgent(worker.id),
      agentId: worker.id,
    });

    // 距离这条播报只过了 60 秒（阈值 120 秒）：不该催
    clock = Date.now() + 60_000;
    await monitor.sweep();
    assert.equal(
      (await env.eventLog.query({ taskId, types: [TASK_EVENT_TYPES.nudged], limit: 10 })).length,
      0,
      '播报过进度就不该被判停滞',
    );

    // 播报之后真的安静了 5 分钟：这才该催
    clock = Date.now() + 300_000;
    await monitor.sweep();
    assert.equal(
      (await env.eventLog.query({ taskId, types: [TASK_EVENT_TYPES.nudged], limit: 10 })).length,
      1,
      '播报只是把判定往后推，不是永久豁免',
    );
  });

  it('催满上限仍无动静 → 任务转 blocked 并进收件箱，不再无限催下去', async () => {
    const worker = await env.createAgent({ name: 'w1' });
    const taskId = await delegate(worker.id);
    monitor = makeMonitor({ ackMs: 10_000, maxNudges: 2 });

    for (let i = 0; i < 3; i++) {
      clock += 60_000;
      await monitor.sweep();
    }

    const task = await env.taskService.get(taskId);
    assert.equal(task.status, 'blocked', 'SPEC §6：仍失败任务标 blocked + 通知你');
    const nudges = await env.eventLog.query({ taskId, types: [TASK_EVENT_TYPES.nudged], limit: 10 });
    assert.equal(nudges.length, 2, '催办必须有上限：无限重试是一台没人知道的额度机器');

    const inbox = await env.eventLog.query({
      taskId,
      types: [NOTIFICATION_TASK_EVENT_TYPES.blocked],
      limit: 10,
    });
    assert.equal(inbox.length, 1);
    assert.equal(inbox[0]!.payload.needsHuman, true);
    assert.match(String(inbox[0]!.payload.detail), /催办 2 次/);
    assert.match(String(inbox[0]!.payload.detail), /执行者「w1」/, '要说清执行者当时什么状态');

    // 转阻塞之后是可恢复的：人补齐东西 → inbox reject → 回到 assigned。
    // 没有这条出路的话，"转阻塞"就只是换一种方式把任务埋掉。
    const { task: recovered } = await env.taskService.rejectInboxItem({
      itemRef: `task:${taskId}`,
      reason: '执行者已恢复，继续干',
    });
    assert.equal(recovered.status, 'assigned');
  });

  it('人解除阻塞之后重新开一轮：先催满才会再阻塞，且收件箱里真的有条目', async () => {
    // 评审探针钉住的一处真实缺陷：催办计数曾按 revisionCount 分轮，而
    // `blocked --> assigned` 不 bump 它。于是恢复之后计数一进来就是满的，
    // 任务一次都不催就原地再阻塞；更糟的是第二条阻塞通知的幂等键与第一条相同，
    // 被当成重复写入丢掉 —— **任务是 blocked、收件箱里却什么都没有**。
    const worker = await env.createAgent({ name: 'w1' });
    const taskId = await delegate(worker.id);
    monitor = makeMonitor({ ackMs: 10_000, maxNudges: 2 });

    for (let i = 0; i < 3; i++) {
      clock += 60_000;
      await monitor.sweep();
    }
    assert.equal((await env.taskService.get(taskId)).status, 'blocked');

    await env.taskService.rejectInboxItem({ itemRef: `task:${taskId}`, reason: '已恢复，继续干' });
    assert.equal((await env.taskService.get(taskId)).status, 'assigned');

    // 新一轮：第一次 sweep 该是**催办**而不是直接再阻塞
    clock += 60_000;
    await monitor.sweep();
    assert.equal(
      (await env.taskService.get(taskId)).status,
      'assigned',
      '恢复之后必须重新给它机会，不能一次都不催就再阻塞',
    );
    const nudges = await env.eventLog.query({ taskId, types: [TASK_EVENT_TYPES.nudged], limit: 20 });
    assert.equal(nudges.length, 3, '新一轮的第一次催办不能与上一轮撞幂等键而被静默丢掉');

    // 再催满一轮才重新阻塞，而且这次收件箱里必须**真的**多一条待办
    for (let i = 0; i < 2; i++) {
      clock += 60_000;
      await monitor.sweep();
    }
    assert.equal((await env.taskService.get(taskId)).status, 'blocked');
    const inbox = await env.eventLog.query({
      taskId,
      types: [NOTIFICATION_TASK_EVENT_TYPES.blocked],
      limit: 10,
    });
    assert.equal(inbox.length, 2, '第二次阻塞必须自己有一条收件箱条目，不能被第一次的键吞掉');
  });

  it('Worker 每次照文案播报进度就永远不会被催到阻塞（平台不能说了不做）', async () => {
    // 催办文案对 Worker 的原话是「说一句现在到哪一步了，平台就不再催」。
    // 计数若不因此回落，一个每次都照做的 Worker 照样会被催满、任务被强制阻塞 ——
    // 那是"平台说了不做"，比不催更糟。
    const worker = await env.createAgent({ name: 'w1' });
    const taskId = await delegate(worker.id);
    await env.taskService.ack({ taskId, actor: actorForAgent(worker.id), agentId: worker.id });
    monitor = makeMonitor({ stallMs: 60_000, maxNudges: 2 });

    for (let round = 0; round < 5; round++) {
      clock += 120_000;
      await monitor.sweep();
      // 收到催办就照文案播报一句
      await env.taskService.postTaskMessage({
        taskId,
        text: `进度：第 ${round + 1} 段做完了`,
        actor: actorForAgent(worker.id),
        agentId: worker.id,
      });
    }

    assert.equal(
      (await env.taskService.get(taskId)).status,
      'in_progress',
      '一直在汇报的 Worker 不该被转阻塞',
    );
  });

  it('话还没传到就不算它卡住：还欠着消息的 Agent 不催办', async () => {
    // 反例是真实的：Worker 手上有 A、B 两个任务，A 的回合在跑，B 的派单消息
    // 按 SPEC §6 还压在队列里。不问这一句的话，B 会在从未送达的情况下被催到阻塞。
    const worker = await env.createAgent({ name: 'w1' });
    const taskId = await delegate(worker.id);
    monitor = makeMonitor({ ackMs: 10_000 }, fakeSupervisor({ async hasPendingMessages() {
      return true;
    } }));

    clock += 600_000;
    await monitor.sweep();
    assert.equal(
      (await env.eventLog.query({ taskId, types: [TASK_EVENT_TYPES.nudged], limit: 10 })).length,
      0,
      '消息都还没送到它手上，不能判它卡住',
    );
  });

  it('回合结束时任务在 in_progress 不走快通道：Worker 提问等回复不该被催', async () => {
    // ack 完先问一句话再等回复是**合法**的。回合级快通道若不看时间，
    // 这类等待会在 1.5 秒后收到催办 —— 而每条催办都是一次完整的模型回合。
    const worker = await env.createAgent({ name: 'w1' });
    const taskId = await delegate(worker.id);
    const actor = actorForAgent(worker.id);
    await env.taskService.ack({ taskId, actor, agentId: worker.id });
    await env.taskService.postTaskMessage({
      taskId,
      text: '这个需求里的 X 指的是什么？我等你回复。',
      actor,
      agentId: worker.id,
    });

    monitor = makeMonitor({ stallMs: 900_000 });
    monitor.start();
    await env.eventLog.append({
      type: AGENT_EVENT_TYPES.turnEnded,
      actor,
      agentId: worker.id,
      payload: { ok: true },
    });
    await new Promise((r) => setTimeout(r, 2200));

    assert.equal(
      (await env.eventLog.query({ taskId, types: [TASK_EVENT_TYPES.nudged], limit: 10 })).length,
      0,
      'in_progress 的回合结束交给停滞阈值判，不走秒级快通道',
    );
  });

  it('提交了没人验收同样有看门狗：催派单方，催不动只进收件箱、不动任务状态', async () => {
    // 少了这一档，"运行中任务不悬死"只覆盖 Worker 手上那一段：一个睡过去的
    // Leader 会让它名下待验收的任务永久停在 submitted，而那与"正在被验收"
    // 在任何视图里长得一模一样。
    const manager = await env.createAgent({ name: 'mgr', role: 'manager' });
    const worker = await env.createAgent({ name: 'w1' });
    const task = await env.taskService.delegate({
      title: '写一份报告',
      spec: '做完写 result.md',
      assignee: worker.id,
      delegatedBy: actorForAgent(manager.id),
    });
    const actor = actorForAgent(worker.id);
    await env.taskService.ack({ taskId: task.id, actor, agentId: worker.id });
    fs.writeFileSync(
      taskDirLayout(task.dir).result,
      '# 结果\n\n状态：SUCCESS\n\n## 摘要\n\n做完了。\n',
      'utf8',
    );
    await env.taskService.submit({ taskId: task.id, actor, agentId: worker.id });
    assert.equal((await env.taskService.get(task.id)).status, 'submitted');

    monitor = makeMonitor({ stallMs: 60_000, maxNudges: 1 });
    clock += 300_000;
    await monitor.sweep();

    const nudges = await env.eventLog.query({
      taskId: task.id,
      types: [TASK_EVENT_TYPES.nudged],
      limit: 10,
    });
    assert.equal(nudges.length, 1);
    assert.equal(nudges[0]!.payload.kind, 'review_timeout');
    assert.equal(nudges[0]!.payload.targetAgentId, manager.id, '催的是派单方，不是执行者');
    const text = env.delivered.at(-1)!.message.text;
    assert.match(text, /内核催验收/);
    assert.match(text, /accept_result/);
    assert.ok(!/ack_task/.test(text), '派单方没有 ack_task 这个工具，给它这句话是误导');

    clock += 300_000;
    await monitor.sweep();
    const after = await env.taskService.get(task.id);
    assert.equal(
      after.status,
      'submitted',
      '待验收的任务不该被转阻塞 —— 活已经干完了，卡的是验收那一环',
    );
    const inbox = await env.eventLog.query({
      taskId: task.id,
      types: [NOTIFICATION_TASK_EVENT_TYPES.reviewUndeliverable],
      limit: 10,
    });
    assert.equal(inbox.length, 1, '要进人的收件箱，让人自己放行或打回');
    assert.match(String(inbox[0]!.payload.hint), /inbox approve/);
  });

  it('回合级看门狗：回合结束但任务没往前走，秒级就催（不等定时器）', async () => {
    const worker = await env.createAgent({ name: 'w1' });
    const taskId = await delegate(worker.id);
    monitor = makeMonitor({ ackMs: 3_600_000 }); // 定时器那条路远未到点
    monitor.start();

    // 归一化的 turn_end 事件 —— 厂商中立：Claude 的 result 行与 Codex 的
    // turn.completed 在 adapters 层已经收敛成同一条
    await env.eventLog.append({
      type: AGENT_EVENT_TYPES.turnEnded,
      actor: actorForAgent(worker.id),
      agentId: worker.id,
      payload: { ok: true, text: '我先想想' },
    });

    await waitFor(
      async () =>
        (await env.eventLog.query({ taskId, types: [TASK_EVENT_TYPES.nudged], limit: 10 })).length > 0,
      '回合级看门狗催办',
    );
    const [nudge] = await env.eventLog.query({ taskId, types: [TASK_EVENT_TYPES.nudged], limit: 10 });
    assert.equal(nudge!.payload.kind, 'ack_timeout');
  });

  it('回合结束时任务已经提交了就不催（不为一个已完成的回合白烧额度）', async () => {
    const worker = await env.createAgent({ name: 'w1' });
    const taskId = await delegate(worker.id);
    const actor = actorForAgent(worker.id);
    await env.taskService.ack({ taskId, actor, agentId: worker.id });
    const task = await env.taskService.get(taskId);
    fs.writeFileSync(taskDirLayout(task.dir).result, '# 结果\n\n状态：SUCCESS\n\n## 摘要\n\n做完了。\n', 'utf8');
    await env.taskService.submit({ taskId, actor, agentId: worker.id });

    monitor = makeMonitor();
    monitor.start();
    await env.eventLog.append({
      type: AGENT_EVENT_TYPES.turnEnded,
      actor,
      agentId: worker.id,
      payload: { ok: true },
    });
    await new Promise((r) => setTimeout(r, 2200));

    assert.equal(
      (await env.eventLog.query({ taskId, types: [TASK_EVENT_TYPES.nudged], limit: 10 })).length,
      0,
    );
  });
});

describe('Agent 重试耗尽 → 它手上的任务不能悬着（SPEC §6 监督）', () => {
  it('异常态 Agent 名下的在办任务全部转阻塞并进收件箱', async () => {
    const worker = await env.createAgent({ name: 'w1' });
    const idle = await delegate(worker.id, '任务甲');
    const running = await delegate(worker.id, '任务乙');
    await env.taskService.ack({
      taskId: running,
      actor: actorForAgent(worker.id),
      agentId: worker.id,
    });
    await env.agentStore.transitionState(worker.id, ['sleeping', 'active'], 'error', {
      lastError: '连续 3 次 resume 重试后仍无法运行',
    });

    monitor = makeMonitor();
    await monitor.blockTasksOfFailedAgent(worker.id);

    assert.equal((await env.taskService.get(idle)).status, 'blocked');
    assert.equal((await env.taskService.get(running)).status, 'blocked');
    const notes = await env.eventLog.query({
      types: [NOTIFICATION_TASK_EVENT_TYPES.blocked],
      limit: 10,
    });
    assert.equal(notes.length, 2);
    assert.match(String(notes[0]!.payload.detail), /resume 重试/, '要把根因说给人听');
    assert.match(String(notes[0]!.payload.hint), /agent logs/, '要给出从哪儿开始查');
  });

  it('已完成/已撤单的任务不受影响', async () => {
    const worker = await env.createAgent({ name: 'w1' });
    const cancelled = await delegate(worker.id, '不要了的');
    await env.taskService.cancel({ taskId: cancelled, actor: 'human', reason: '需求作废' });

    monitor = makeMonitor();
    await monitor.blockTasksOfFailedAgent(worker.id);
    assert.equal((await env.taskService.get(cancelled)).status, 'cancelled');
  });
});

describe('必填依赖的运行时闸（红线"必填或缺了 throw"，评审 P2-8）', () => {
  it('AgentMonitor 缺 quotaPools 时构造即炸，而不是等第一轮 sweep 才炸出 undefined 调用', () => {
    assert.throws(
      () =>
        // 模拟 JS 调用方绕过类型系统漏传——这正是运行时闸要兜的场景
        new AgentMonitor({
          supervisor: fakeSupervisor(),
          taskService: env.taskService,
          eventLog: env.eventLog,
          settings: {
            intervalMs: 0,
            taskAckTimeoutMs: 60_000,
            taskStallTimeoutMs: 300_000,
            maxNudges: 2,
          },
        } as unknown as AgentMonitorOptions),
      (error: unknown) => {
        assert.ok(error instanceof CoagentError, `实得 ${String(error)}`);
        assert.equal(error.code, 'internal');
        assert.match(error.message, /缺必填依赖 quotaPools/);
        return true;
      },
    );
  });
});

async function waitFor(
  predicate: () => Promise<boolean>,
  label: string,
  timeoutMs = 15_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await predicate()) return;
    if (Date.now() > deadline) assert.fail(`等待「${label}」超时`);
    await new Promise((r) => setTimeout(r, 50));
  }
}
