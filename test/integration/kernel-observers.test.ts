import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createTaskTestEnv, type TaskTestEnv } from '../helpers/task-env.js';
import { CoagentError } from '../../src/shared/errors.js';
import { taskDirLayout } from '../../src/kernel/tasks/directory.js';
import {
  OBSERVER_EVENT_TYPES,
  OBSERVER_NOTIFICATION_TYPES,
} from '../../src/kernel/observers/events.js';

/**
 * 内核观察者（09 号票；SPEC §8.2、§8.5）。
 *
 * 这里验的是**观察者的三件感知事在真链路上成立**：DAG 数据算得对、顾问式警告发得出
 * 且不拦截、strict 项目真的拦得住。以及任务目录所有权观察者在回合边界抓得到越权写。
 */

let env: TaskTestEnv;
let planDir: string;

const writePlan = (name: string, body: string): string => {
  const file = path.join(planDir, `${name}.md`);
  fs.writeFileSync(file, body, 'utf8');
  return file;
};

before(async () => {
  env = await createTaskTestEnv();
  planDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent-plans-'));
});

after(async () => {
  await env?.close();
  fs.rmSync(planDir, { recursive: true, force: true });
});

/** 建一个已启动的项目并挂上 plan.md。 */
async function projectWithPlan(
  name: string,
  plan: string,
  options: { strict?: boolean } = {},
): Promise<{ id: string; planPath: string }> {
  const planPath = writePlan(name, plan);
  const project = await env.projectService.createProject({
    name,
    createdBy: 'human',
    planPath,
    activate: true,
    ...(options.strict === true ? { strict: true } : {}),
  });
  return { id: project.id, planPath };
}

describe('DAG 数据与对账（SPEC §8.5 第 1、3 件感知事）', () => {
  it('节点、依赖、以及"这个节点挂着哪一单"都算得出来', async () => {
    const worker = await env.createAgent({ name: 'dag-w1', role: 'worker' });
    const { id: projectId } = await projectWithPlan(
      'dag-basic',
      ['- [x] `design` 出方案', '- [~] `build` 施工 depends_on: design'].join('\n'),
    );

    const task = await env.taskService.delegate({
      title: '施工',
      spec: '按方案做。验收：跑得起来。',
      assignee: worker.id,
      delegatedBy: 'human',
      projectId,
      planNodeId: 'build',
    });

    const dag = await env.dagObserver.view(projectId);
    assert.equal(dag.readState, 'ok');
    const build = dag.nodes.find((n) => n.id === 'build');
    assert.equal(build?.taskId, task.id, '节点↔task-id 对账要能查出来');
    assert.equal(build?.taskStatus, 'assigned');
    assert.deepEqual(build?.dependsOn, ['design']);
    assert.equal(build?.drift, false, '[~] 配 assigned 是合法写法之一，不该报漂移');
    assert.equal(dag.nodes.find((n) => n.id === 'design')?.taskId, null, '没派单的节点就是没派单');
  });

  it('Leader 整体重写 plan.md 后 DAG 立刻跟着变，不需要任何额外协议', async () => {
    const { id: projectId, planPath } = await projectWithPlan('dag-rewrite', '- [ ] `a` 原计划');
    assert.deepEqual((await env.dagObserver.view(projectId)).nodes.map((n) => n.id), ['a']);

    // SPEC §8.5：重写即重规划。加节点、拆节点、改依赖、弃分支都只是重写这一份文件。
    fs.writeFileSync(planPath, ['- [x] `a` 干完了', '- [ ] `b` 新拆出来的 depends_on: a'].join('\n'), 'utf8');

    const after = await env.dagObserver.view(projectId);
    assert.deepEqual(after.nodes.map((n) => n.id), ['a', 'b']);
    assert.equal(after.nodes.find((n) => n.id === 'a')?.mark, 'done');
  });

  it('计划里已经没有的节点，它那一单进 orphanTasks——弃分支不该让在跑的活凭空消失', async () => {
    const worker = await env.createAgent({ name: 'dag-w2', role: 'worker' });
    const { id: projectId, planPath } = await projectWithPlan('dag-orphan', '- [ ] `doomed` 会被弃掉');
    const task = await env.taskService.delegate({
      title: '注定被弃',
      spec: '做点什么。验收：做完。',
      assignee: worker.id,
      delegatedBy: 'human',
      projectId,
      planNodeId: 'doomed',
    });

    fs.writeFileSync(planPath, '- [ ] `other` 换了个方向', 'utf8');

    const dag = await env.dagObserver.view(projectId);
    assert.deepEqual(dag.orphanTasks, [
      { taskId: task.id, planNodeId: 'doomed', status: 'assigned' },
    ]);
  });

  it('没挂 plan.md 的项目返回 no_plan 而不是报错——无 DAG 的项目合法', async () => {
    const project = await env.projectService.createProject({ name: 'dag-none', createdBy: 'human' });
    const dag = await env.dagObserver.view(project.id);
    assert.equal(dag.readState, 'no_plan');
    assert.deepEqual(dag.nodes, []);
  });

  it('plan.md 读不出来时如实报 unreadable 并带原因，不吞也不炸', async () => {
    const { id: projectId, planPath } = await projectWithPlan('dag-missing', '- [ ] `x`');
    fs.rmSync(planPath);
    const dag = await env.dagObserver.view(projectId);
    assert.equal(dag.readState, 'unreadable');
    assert.ok((dag.readError ?? '').length > 0, '读失败的原因要带上，否则人不知道是删了还是没权限');
  });
});

describe('顾问式警告：发事件，但不拦派单（SPEC §8.5）', () => {
  it('环依赖发一条 observer 事件，且同一个环不会每次观察都重发', async () => {
    const { id: projectId } = await projectWithPlan(
      'warn-cycle',
      ['- [ ] `a` depends_on: b', '- [ ] `b` depends_on: a'].join('\n'),
    );

    await env.dagObserver.observe(projectId);
    await env.dagObserver.observe(projectId);
    await env.dagObserver.observe(projectId);

    const events = await env.eventLog.query({
      projectId,
      types: [OBSERVER_EVENT_TYPES.cycleDetected],
    });
    assert.equal(events.length, 1, '同一个环重复观察只该报一次——警告刷屏等于没有警告');
    assert.deepEqual(events[0]!.payload.cycle, ['a', 'b']);
  });

  it('坏依赖（指向不存在的节点）单独一类事件，不混进环依赖', async () => {
    const { id: projectId } = await projectWithPlan('warn-broken', '- [ ] `x` depends_on: nowhere');
    await env.dagObserver.observe(projectId);
    const events = await env.eventLog.query({
      projectId,
      types: [OBSERVER_EVENT_TYPES.brokenDependency],
    });
    assert.equal(events.length, 1);
    assert.equal(events[0]!.payload.kind, 'unknown_dependency');
  });

  it('节点标记与任务状态不符时发漂移事件，事件挂在那一单上', async () => {
    const worker = await env.createAgent({ name: 'warn-w1', role: 'worker' });
    const { id: projectId } = await projectWithPlan('warn-drift', '- [x] `done-early` 提前标完成');
    const task = await env.taskService.delegate({
      title: '还没干完',
      spec: '做点事。验收：做完。',
      assignee: worker.id,
      delegatedBy: 'human',
      projectId,
      planNodeId: 'done-early',
    });

    await env.dagObserver.observe(projectId);

    const events = await env.eventLog.query({
      projectId,
      types: [OBSERVER_EVENT_TYPES.nodeStatusDrift],
    });
    assert.equal(events.length, 1);
    assert.equal(events[0]!.taskId, task.id, '漂移事件要挂在那一单上，否则任务线程里看不到');
    assert.match(String(events[0]!.payload.message), /assigned/);
  });

  it('非 strict 项目：依赖没就绪照样派得出去，只多一条警告', async () => {
    const worker = await env.createAgent({ name: 'warn-w2', role: 'worker' });
    const { id: projectId } = await projectWithPlan(
      'warn-loose',
      ['- [ ] `upstream` 还没干', '- [ ] `downstream` depends_on: upstream'].join('\n'),
    );

    const task = await env.taskService.delegate({
      title: '抢跑',
      spec: '先干起来。验收：干完。',
      assignee: worker.id,
      delegatedBy: 'human',
      projectId,
      planNodeId: 'downstream',
    });
    assert.equal(task.status, 'assigned', 'SPEC §8.5：警告不拦截');

    const events = await env.eventLog.query({
      projectId,
      types: [OBSERVER_EVENT_TYPES.dependencyNotReady],
    });
    assert.equal(events.length, 1);
    assert.equal(events[0]!.payload.blocked, false, '非 strict 下这条只是警告');
    assert.deepEqual(events[0]!.payload.unready, ['upstream']);
  });
});

describe('strict 项目：警告升级为派单拦截（SPEC §8.5）', () => {
  it('依赖未就绪的派单被结构化拒绝，且拦之前先留痕', async () => {
    const worker = await env.createAgent({ name: 'strict-w1', role: 'worker' });
    const { id: projectId } = await projectWithPlan(
      'strict-block',
      ['- [ ] `upstream` 还没干', '- [ ] `downstream` depends_on: upstream'].join('\n'),
      { strict: true },
    );

    await assert.rejects(
      env.taskService.delegate({
        title: '抢跑',
        spec: '先干起来。验收：干完。',
        assignee: worker.id,
        delegatedBy: 'human',
        projectId,
        planNodeId: 'downstream',
      }),
      (error: unknown) => {
        assert.ok(error instanceof CoagentError);
        // conflict 而不是 precondition_failed：22 号票的裁决是"对象自己的状态不允许
        // 这次操作"一律 conflict。依赖没干完是计划自己的状态，必须与紧挨着的
        // "项目暂停不接新任务"给脚本同一个退出码。
        assert.equal(error.code, 'conflict');
        assert.match(error.message, /upstream/);
        assert.match(error.message, /改计划是你的权限，绕过闸门不是/);
        return true;
      },
    );

    const events = await env.eventLog.query({
      projectId,
      types: [OBSERVER_EVENT_TYPES.dependencyNotReady],
    });
    assert.equal(events.length, 1, '拦截前必须先留痕——只报错不留痕，时间流里看不到有人试过');
    assert.equal(events[0]!.payload.blocked, true);

    assert.deepEqual(
      await env.taskService.list({ projectId }),
      [],
      '拦下的单必须零物化：任务记录、目录、空间一个都不该建出来',
    );
  });

  it('依赖就绪后同一单派得出去——闸门不是把项目锁死', async () => {
    const worker = await env.createAgent({ name: 'strict-w2', role: 'worker' });
    const { id: projectId } = await projectWithPlan(
      'strict-pass',
      ['- [x] `upstream` 干完了', '- [ ] `downstream` depends_on: upstream'].join('\n'),
      { strict: true },
    );
    const task = await env.taskService.delegate({
      title: '接着干',
      spec: '继续。验收：干完。',
      assignee: worker.id,
      delegatedBy: 'human',
      projectId,
      planNodeId: 'downstream',
    });
    assert.equal(task.planNodeId, 'downstream');
  });

  it('strict 项目不带 nodeId 直接拒绝——判不了就放行等于闸门不存在', async () => {
    const worker = await env.createAgent({ name: 'strict-w3', role: 'worker' });
    const { id: projectId } = await projectWithPlan('strict-nonode', '- [ ] `a` 随便', {
      strict: true,
    });
    await assert.rejects(
      env.taskService.delegate({
        title: '没说是哪个节点',
        spec: '做点事。验收：做完。',
        assignee: worker.id,
        delegatedBy: 'human',
        projectId,
      }),
      (error: unknown) => {
        assert.ok(error instanceof CoagentError);
        assert.equal(error.code, 'invalid_request');
        assert.match(error.message, /必须带上 nodeId/);
        return true;
      },
    );
  });

  it('strict 项目里节点名打错要当场炸，不能当成"依赖全就绪"放行', async () => {
    const worker = await env.createAgent({ name: 'strict-w4', role: 'worker' });
    const { id: projectId } = await projectWithPlan('strict-typo', '- [ ] `impl-core` 实现', {
      strict: true,
    });
    await assert.rejects(
      env.taskService.delegate({
        title: '打错了节点名',
        spec: '做点事。验收：做完。',
        assignee: worker.id,
        delegatedBy: 'human',
        projectId,
        planNodeId: 'impl-cor',
      }),
      (error: unknown) => {
        assert.ok(error instanceof CoagentError);
        assert.match(error.message, /没有节点 "impl-cor"/);
        assert.match(error.message, /impl-core/, '错误里要带上现有节点，否则人只能去翻文件');
        return true;
      },
    );
  });

  it('不挂项目却带 nodeId 直接报错，不静默忽略', async () => {
    const worker = await env.createAgent({ name: 'strict-w5', role: 'worker' });
    await assert.rejects(
      env.taskService.delegate({
        title: '散单带节点',
        spec: '做点事。验收：做完。',
        assignee: worker.id,
        delegatedBy: 'human',
        planNodeId: 'ghost',
      }),
      (error: unknown) => {
        assert.ok(error instanceof CoagentError);
        assert.match(error.message, /不属于任何项目/);
        return true;
      },
    );
  });
});

describe('任务目录所有权观察者（SPEC §8.2：警告，不阻止）', () => {
  it('Worker 改 spec.md：产生一条进收件箱的警告，而文件改动本身保留', async () => {
    const worker = await env.createAgent({ name: 'own-w1', role: 'worker' });
    const task = await env.taskService.delegate({
      title: '会去改需求的活',
      spec: '原始需求。验收：按原始需求做完。',
      assignee: worker.id,
      delegatedBy: 'human',
    });
    const layout = taskDirLayout(task.dir);

    await env.ownershipObserver.onTurnStart(worker.id);
    // Worker 在自己的回合里动了派单方的文件
    fs.writeFileSync(layout.spec, '我把需求改成我想做的了', 'utf8');
    const violations = await env.ownershipObserver.onTurnEnd(worker.id);

    assert.equal(violations.length, 1);
    assert.deepEqual(violations[0]!.paths, ['spec.md']);
    assert.equal(violations[0]!.role, 'assignee');
    assert.equal(violations[0]!.owner, 'delegator');

    assert.equal(
      fs.readFileSync(layout.spec, 'utf8'),
      '我把需求改成我想做的了',
      'SPEC §8.2 明说不阻止写入——观察者只记账',
    );

    const notices = await env.eventLog.query({
      taskId: task.id,
      types: [OBSERVER_NOTIFICATION_TYPES.ownershipViolation],
    });
    assert.equal(notices.length, 1);
    assert.equal(notices[0]!.actor, 'kernel', '这是内核的观测，不是那个 Agent 自己承认的');
    const pending = await env.taskService.inboxProjection().pendingForTask(task.id);
    assert.ok(
      pending.some((item) => item.type === OBSERVER_NOTIFICATION_TYPES.ownershipViolation),
      '提示词里对模型许过诺：越权写会出现在人的收件箱里',
    );
  });

  it('Worker 写自己的 plan.md / progress/ 不报警——那是它的协议义务', async () => {
    const worker = await env.createAgent({ name: 'own-w2', role: 'worker' });
    const task = await env.taskService.delegate({
      title: '正常干活',
      spec: '需求。验收：做完。',
      assignee: worker.id,
      delegatedBy: 'human',
    });
    const layout = taskDirLayout(task.dir);

    await env.ownershipObserver.onTurnStart(worker.id);
    fs.writeFileSync(layout.plan, '我的计划', 'utf8');
    fs.writeFileSync(path.join(layout.progress, '01.md'), '干到哪儿了', 'utf8');
    fs.writeFileSync(layout.result, '状态：SUCCESS\n\n干完了。', 'utf8');
    assert.deepEqual(await env.ownershipObserver.onTurnEnd(worker.id), []);
  });

  it('谁都不许改 worktree.md：它是内核唯一写者的只读投影', async () => {
    const worker = await env.createAgent({ name: 'own-w3', role: 'worker' });
    const task = await env.taskService.delegate({
      title: '手痒改清单',
      spec: '需求。验收：做完。',
      assignee: worker.id,
      delegatedBy: 'human',
    });

    await env.ownershipObserver.onTurnStart(worker.id);
    fs.writeFileSync(taskDirLayout(task.dir).worktree, '我编的现场清单', 'utf8');
    const violations = await env.ownershipObserver.onTurnEnd(worker.id);
    assert.equal(violations[0]?.owner, 'kernel');
  });

  it('派单方替 Worker 改 plan.md 同样报警——越权是双向的', async () => {
    const leader = await env.createAgent({ name: 'own-leader', role: 'leader' });
    const worker = await env.createAgent({ name: 'own-w4', role: 'worker' });
    const task = await env.taskService.delegate({
      title: 'Leader 手痒',
      spec: '需求。验收：做完。',
      assignee: worker.id,
      delegatedBy: `agent:${leader.id}`,
    });

    await env.ownershipObserver.onTurnStart(leader.id);
    fs.writeFileSync(taskDirLayout(task.dir).plan, 'Leader 替它写的计划', 'utf8');
    const violations = await env.ownershipObserver.onTurnEnd(leader.id);

    assert.equal(violations.length, 1);
    assert.equal(violations[0]!.role, 'delegator');
    assert.equal(violations[0]!.owner, 'assignee');
  });

  it('没拍开始快照就结束回合时不猜、不误报', async () => {
    const worker = await env.createAgent({ name: 'own-w5', role: 'worker' });
    assert.deepEqual(await env.ownershipObserver.onTurnEnd(worker.id), []);
  });
});

describe('收件箱 dismiss：只对观察者提醒开放', () => {
  it('观察者提醒可以划掉，划掉后不再出现在收件箱里', async () => {
    const worker = await env.createAgent({ name: 'dismiss-w1', role: 'worker' });
    const task = await env.taskService.delegate({
      title: '要被划掉的警告',
      spec: '需求。验收：做完。',
      assignee: worker.id,
      delegatedBy: 'human',
    });
    await env.ownershipObserver.onTurnStart(worker.id);
    fs.writeFileSync(taskDirLayout(task.dir).spec, '又改需求', 'utf8');
    await env.ownershipObserver.onTurnEnd(worker.id);

    const before = (await env.taskService.inboxProjection().pendingForTask(task.id)).filter(
      (item) => item.type === OBSERVER_NOTIFICATION_TYPES.ownershipViolation,
    );
    assert.equal(before.length, 1);

    await env.taskService.dismissInboxItem({ itemRef: before[0]!.id });

    const after = (await env.taskService.inboxProjection().pendingForTask(task.id)).filter(
      (item) => item.type === OBSERVER_NOTIFICATION_TYPES.ownershipViolation,
    );
    assert.equal(after.length, 0);
  });

  it('待验收的任务不能被划掉——那会让一个还等着人放行的任务从收件箱里消失', async () => {
    const worker = await env.createAgent({ name: 'dismiss-w2', role: 'worker' });
    const task = await env.taskService.delegate({
      title: '等人验收',
      spec: '需求。验收：做完。',
      assignee: worker.id,
      delegatedBy: 'human',
      requiresHumanAcceptance: true,
    });
    await env.taskService.ack({ taskId: task.id, agentId: worker.id, actor: `agent:${worker.id}` });
    fs.writeFileSync(taskDirLayout(task.dir).result, '状态：SUCCESS\n\n干完了。', 'utf8');
    await env.taskService.submit({
      taskId: task.id,
      agentId: worker.id,
      actor: `agent:${worker.id}`,
    });

    const pending = await env.taskService.inboxProjection().pendingForTask(task.id);
    assert.ok(pending.length > 0);
    await assert.rejects(
      env.taskService.dismissInboxItem({ itemRef: pending[0]!.id }),
      (error: unknown) => {
        assert.ok(error instanceof CoagentError);
        assert.equal(error.code, 'invalid_request');
        assert.match(error.message, /approve/);
        return true;
      },
    );
  });
});

describe('收件箱 approve/reject：对观察者提醒关闭（与 dismiss 反方向的同一扇闸门）', () => {
  it('观察者提醒不能被 approve/reject——它挂着的任务状态必须原封不动', async () => {
    const worker = await env.createAgent({ name: 'gate-w1', role: 'worker' });
    const task = await env.taskService.delegate({
      title: '别被顺手关单',
      spec: '需求。验收：做完。',
      assignee: worker.id,
      delegatedBy: 'human',
      requiresHumanAcceptance: true,
    });
    await env.taskService.ack({ taskId: task.id, agentId: worker.id, actor: `agent:${worker.id}` });
    fs.writeFileSync(taskDirLayout(task.dir).result, '状态：SUCCESS\n\n干完了。', 'utf8');
    await env.taskService.submit({
      taskId: task.id,
      agentId: worker.id,
      actor: `agent:${worker.id}`,
    });

    // 任务停在 submitted 等人放行，同一个任务上再挂一条越权写提醒
    await env.ownershipObserver.onTurnStart(worker.id);
    fs.writeFileSync(taskDirLayout(task.dir).spec, '顺手把需求也改了', 'utf8');
    await env.ownershipObserver.onTurnEnd(worker.id);
    const violation = (await env.taskService.inboxProjection().pendingForTask(task.id)).find(
      (item) => item.type === OBSERVER_NOTIFICATION_TYPES.ownershipViolation,
    );
    assert.ok(violation, '前提：越权写提醒已经在收件箱里');

    // 观察者提醒是带 taskId 的，闸门缺了这一半的话 approve 会一路走到 accept()：
    // 人以为自己只是处理掉一条提醒，实际把那单验收关掉了。
    await assert.rejects(
      env.taskService.approveInboxItem({ itemRef: violation.id }),
      (error: unknown) => {
        assert.ok(error instanceof CoagentError);
        assert.equal(error.code, 'invalid_request');
        assert.match(error.message, /dismiss/);
        return true;
      },
    );
    assert.equal(
      (await env.taskService.get(task.id)).status,
      'submitted',
      '被拒的 approve 一步状态机都不许推',
    );

    await assert.rejects(
      env.taskService.rejectInboxItem({ itemRef: violation.id, reason: '不要这条提醒了' }),
      (error: unknown) => {
        assert.ok(error instanceof CoagentError);
        assert.equal(error.code, 'invalid_request');
        assert.match(error.message, /dismiss/);
        return true;
      },
    );
    assert.equal(
      (await env.taskService.get(task.id)).status,
      'submitted',
      '被拒的 reject 同样不许把任务打回重做',
    );

    // 被拒的动作不算处理：提醒还在，且 dismiss 依旧是它唯一的出路
    const stillPending = await env.taskService.inboxProjection().pendingForTask(task.id);
    assert.ok(
      stillPending.some((item) => item.id === violation.id),
      '拒了 approve/reject 却把提醒标成已处理，等于换个方式把它弄没了',
    );
    await env.taskService.dismissInboxItem({ itemRef: violation.id });
    const afterDismiss = await env.taskService.inboxProjection().pendingForTask(task.id);
    assert.ok(!afterDismiss.some((item) => item.id === violation.id));
    assert.equal(
      (await env.taskService.get(task.id)).status,
      'submitted',
      '划掉提醒之后任务照旧等人放行',
    );
  });
});

/**
 * 下面这一组全部来自 09 号票实现后的对抗性审查（2026-08-02）。每一条都对应一个
 * **审查发现、当场修掉**的缺陷；留在这里是为了它们不能悄悄回来。
 */
describe('审查发现的回归（09 号票，2026-08-02）', () => {
  it('先建后派也过闸门：strict 项目不能靠 create + assign 两步绕过去', async () => {
    const worker = await env.createAgent({ name: 'bypass-w1', role: 'worker' });
    const { id: projectId } = await projectWithPlan(
      'bypass-two-step',
      ['- [ ] `up` 还没干', '- [ ] `down` depends_on: up'].join('\n'),
      { strict: true },
    );

    const task = await env.taskService.create({
      title: '分两步走',
      spec: '需求。验收：做完。',
      delegatedBy: 'human',
      projectId,
      planNodeId: 'down',
    });

    await assert.rejects(
      env.taskService.assign({ taskId: task.id, assignee: worker.id, actor: 'human' }),
      (error: unknown) => {
        assert.ok(error instanceof CoagentError);
        assert.equal(error.code, 'conflict');
        assert.match(error.message, /up/);
        return true;
      },
    );
    assert.equal(
      (await env.taskService.get(task.id)).status,
      'unassigned',
      '拦下来之后任务要留在原状态，不能半迁移',
    );
  });

  it('同一节点派了两单时，第二单出现在 orphanTasks 里，而不是从视图里消失', async () => {
    const worker = await env.createAgent({ name: 'dup-w1', role: 'worker' });
    const { id: projectId } = await projectWithPlan('dup-node', '- [ ] `only` 唯一节点');
    const first = await env.taskService.delegate({
      title: '第一单',
      spec: '需求。验收：做完。',
      assignee: worker.id,
      delegatedBy: 'human',
      projectId,
      planNodeId: 'only',
    });
    const second = await env.taskService.delegate({
      title: '第二单',
      spec: '需求。验收：做完。',
      assignee: worker.id,
      delegatedBy: 'human',
      projectId,
      planNodeId: 'only',
    });

    const dag = await env.dagObserver.view(projectId);
    assert.equal(dag.nodes.find((n) => n.id === 'only')?.taskId, first.id, '节点认最早那一单');
    assert.deepEqual(
      dag.orphanTasks.map((o) => o.taskId),
      [second.id],
      '第二单既不在 nodes 也不在 orphanTasks 的话，它就从整个对账里消失了',
    );
  });

  it('两个回合窗口重叠时放弃归因：Worker 写自己的文件不能算到 Leader 头上', async () => {
    const leader = await env.createAgent({ name: 'overlap-leader', role: 'leader' });
    const worker = await env.createAgent({ name: 'overlap-worker', role: 'worker' });
    const task = await env.taskService.delegate({
      title: '重叠回合',
      spec: '需求。验收：做完。',
      assignee: worker.id,
      delegatedBy: `agent:${leader.id}`,
    });

    // Leader 的回合开着，Worker 在自己的回合里干正事——这是完全正常的并发局面
    await env.ownershipObserver.onTurnStart(leader.id);
    await env.ownershipObserver.onTurnStart(worker.id);
    fs.writeFileSync(taskDirLayout(task.dir).result, '状态：SUCCESS\n\n干完了。', 'utf8');
    const workerViolations = await env.ownershipObserver.onTurnEnd(worker.id);
    const leaderViolations = await env.ownershipObserver.onTurnEnd(leader.id);

    assert.deepEqual(workerViolations, [], 'Worker 写自己的 result.md 本来就合法');
    assert.deepEqual(
      leaderViolations,
      [],
      '正常路径上的假警报最伤——人被误报几次就整族地不看这些提醒了',
    );
    const notices = await env.eventLog.query({
      taskId: task.id,
      types: [OBSERVER_NOTIFICATION_TYPES.ownershipViolation],
    });
    assert.equal(notices.length, 0);
  });

  it('删掉派单方的 input/ 也要报——那比改它更狠，验收直接没了对照物', async () => {
    const worker = await env.createAgent({ name: 'del-w1', role: 'worker' });
    const task = await env.taskService.delegate({
      title: '删基线',
      spec: '需求。验收：做完。',
      assignee: worker.id,
      delegatedBy: 'human',
    });
    const baselineFile = path.join(taskDirLayout(task.dir).input, 'baseline.csv');
    fs.writeFileSync(baselineFile, 'a,b,c', 'utf8');

    await env.ownershipObserver.onTurnStart(worker.id);
    fs.rmSync(baselineFile);
    const violations = await env.ownershipObserver.onTurnEnd(worker.id);

    assert.equal(violations.length, 1);
    assert.deepEqual(violations[0]!.paths, ['input/baseline.csv']);
  });

  it('任务目录被整个清掉时不报——那是内核干的，逐个文件报会变成一串假警报', async () => {
    const worker = await env.createAgent({ name: 'del-w2', role: 'worker' });
    const task = await env.taskService.delegate({
      title: '整个清掉',
      spec: '需求。验收：做完。',
      assignee: worker.id,
      delegatedBy: 'human',
    });
    await env.ownershipObserver.onTurnStart(worker.id);
    fs.rmSync(task.dir, { recursive: true, force: true });
    assert.deepEqual(await env.ownershipObserver.onTurnEnd(worker.id), []);
  });

  it('派单方在自己回合里改了 result.md 又当场验收，照样报', async () => {
    const leader = await env.createAgent({ name: 'settle-leader', role: 'leader' });
    const worker = await env.createAgent({ name: 'settle-worker', role: 'worker' });
    const task = await env.taskService.delegate({
      title: '改完就验收',
      spec: '需求。验收：做完。',
      assignee: worker.id,
      delegatedBy: `agent:${leader.id}`,
    });
    await env.taskService.ack({ taskId: task.id, agentId: worker.id, actor: `agent:${worker.id}` });
    fs.writeFileSync(taskDirLayout(task.dir).result, '状态：SUCCESS\n\n干完了。', 'utf8');
    await env.taskService.submit({
      taskId: task.id,
      agentId: worker.id,
      actor: `agent:${worker.id}`,
    });

    await env.ownershipObserver.onTurnStart(leader.id);
    fs.writeFileSync(taskDirLayout(task.dir).result, '状态：SUCCESS\n\n我替它改成成功了。', 'utf8');
    // 同一回合里把它验收掉：任务从此不在"还在办"的状态集合里
    await env.taskService.accept({ taskId: task.id, actor: `agent:${leader.id}` });
    const violations = await env.ownershipObserver.onTurnEnd(leader.id);

    assert.equal(
      violations.length,
      1,
      '回合结束时重新捞"还在办的任务"就会漏掉它——而这正是"验收成了自问自答"那条要防的',
    );
    assert.deepEqual(violations[0]!.paths, ['result.md']);
  });

  it('越权写警告不会被任务验收顺手扫掉——它只能被显式 dismiss', async () => {
    const worker = await env.createAgent({ name: 'sweep-w1', role: 'worker' });
    const task = await env.taskService.delegate({
      title: '警告别被扫掉',
      spec: '需求。验收：做完。',
      assignee: worker.id,
      delegatedBy: 'human',
    });
    await env.ownershipObserver.onTurnStart(worker.id);
    fs.writeFileSync(taskDirLayout(task.dir).spec, '我改了需求', 'utf8');
    await env.ownershipObserver.onTurnEnd(worker.id);

    await env.taskService.ack({ taskId: task.id, agentId: worker.id, actor: `agent:${worker.id}` });
    fs.writeFileSync(taskDirLayout(task.dir).result, '状态：SUCCESS\n\n干完了。', 'utf8');
    await env.taskService.submit({
      taskId: task.id,
      agentId: worker.id,
      actor: `agent:${worker.id}`,
    });
    await env.taskService.accept({ taskId: task.id, actor: 'human' });

    const still = (await env.taskService.inboxProjection().pendingForTask(task.id)).filter(
      (item) => item.type === OBSERVER_NOTIFICATION_TYPES.ownershipViolation,
    );
    assert.equal(
      still.length,
      1,
      '跟着任务一起被 resolve 掉的话，人验收一单就再也看不到这条警告了——' +
        '那就否掉了让它进收件箱的全部理由',
    );
  });

  it('非 strict 项目里 nodeId 打错也留一条痕，不是完全无声', async () => {
    const worker = await env.createAgent({ name: 'typo-w1', role: 'worker' });
    const { id: projectId } = await projectWithPlan('typo-loose', '- [ ] `impl-core` 实现');
    await env.taskService.delegate({
      title: '打错节点名',
      spec: '需求。验收：做完。',
      assignee: worker.id,
      delegatedBy: 'human',
      projectId,
      planNodeId: 'impl-cor',
    });
    const events = await env.eventLog.query({
      projectId,
      types: [OBSERVER_EVENT_TYPES.brokenDependency],
    });
    assert.equal(events.length, 1);
    assert.equal(events[0]!.payload.kind, 'unknown_node');
  });

  it('同一个坏依赖在计划重写、行号变化后不重复报', async () => {
    const { id: projectId, planPath } = await projectWithPlan(
      'dedup-lines',
      '- [ ] `b` depends_on: zzz',
    );
    await env.dagObserver.observe(projectId);
    // Leader 在上面插一个节点——SPEC §8.5 明许的"整体重写"，b 的行号从 1 变成 2
    fs.writeFileSync(planPath, ['- [ ] `a` 新插的', '- [ ] `b` depends_on: zzz'].join('\n'), 'utf8');
    await env.dagObserver.observe(projectId);

    const events = await env.eventLog.query({
      projectId,
      types: [OBSERVER_EVENT_TYPES.brokenDependency],
    });
    assert.equal(events.length, 1, '指纹里混进行号的话，每重写一次计划就再报一遍同一个问题');
  });
});
