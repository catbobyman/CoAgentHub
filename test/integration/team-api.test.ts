import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createTaskTestEnv, type TaskTestEnv } from '../helpers/task-env.js';
import { TEST_AUTH, authFetch } from '../helpers/api-auth.js';
import { createApiServer, type ApiServer } from '../../src/kernel/api/server.js';
import { TEAM_EVENT_TYPES } from '../../src/kernel/teams/events.js';

/**
 * 团队资产的 REST 面（05 号票第 1、5 条；SPEC §13：CLI 与 GUI 共享同一套 Kernel API）。
 *
 * 钉住四件事：
 *   1. 人的编排面完整（建团队、增删成员、按模板实例化、看详情）；
 *   2. 沿用严格纪律：未知字段与未知查询参数一律报错；
 *   3. **没有整体改写团队的端点**——团队是文件资产，文件才是真相；
 *   4. 读不进来的团队目录**报出来而不是跳过**。
 */

let env: TaskTestEnv;
let api: ApiServer;
let baseUrl: string;

beforeEach(async () => {
  env = await createTaskTestEnv();
  api = createApiServer({
    auth: TEST_AUTH,
    eventLog: env.eventLog,
    version: 'test',
    taskService: env.taskService,
    projectService: env.projectService,
    spaceService: env.spaceService,
    teamService: env.teamService,
    lifecycle: env.lifecycle,
    agentStore: env.agentStore,
  });
  const address = await api.listen({ host: '127.0.0.1', port: 0 });
  baseUrl = `http://127.0.0.1:${address.port}`;
});

afterEach(async () => {
  await api?.close();
  await env?.close();
});

async function call(
  method: string,
  route: string,
  body?: unknown,
): Promise<{ status: number; body: any }> {
  const response = await authFetch(`${baseUrl}${route}`, {
    method,
    ...(body === undefined
      ? {}
      : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
  });
  const text = await response.text();
  return { status: response.status, body: text === '' ? undefined : JSON.parse(text) };
}

describe('建团队与查团队', () => {
  it('POST /api/teams 建出目录骨架：team.yaml + 每人一份身份提示词骨架', async () => {
    const created = await call('POST', '/api/teams', {
      name: 'research',
      title: '调研小队',
      members: [
        { name: 'lead', role: 'leader' },
        { name: 'digger', role: 'worker', vendor: 'codex', description: '找一手资料' },
      ],
    });
    assert.equal(created.status, 201);
    assert.equal(created.body.name, 'research');
    assert.equal(created.body.memberCount, 2);

    // 落到盘上的是真文件，而且**自己读得回来**
    assert.ok(fs.existsSync(path.join(env.teamsRoot, 'research', 'team.yaml')));
    assert.ok(fs.existsSync(path.join(env.teamsRoot, 'research', 'prompts', 'digger.md')));
    // 身份提示词是骨架，但不是空的——它得告诉模板作者该写什么
    const stub = fs.readFileSync(
      path.join(env.teamsRoot, 'research', 'prompts', 'digger.md'),
      'utf8',
    );
    assert.match(stub, /专长/);
    assert.match(stub, /平台协议层/);

    const events = await env.eventLog.query({ types: [TEAM_EVENT_TYPES.assetCreated] });
    assert.equal(events.length, 1);
    assert.equal(events[0]!.teamId, 'research');
  });

  it('同名团队再建一次 → 409，且明说"不覆盖你的内容"', async () => {
    await call('POST', '/api/teams', { name: 'research' });
    const again = await call('POST', '/api/teams', { name: 'research' });
    assert.equal(again.status, 409);
    assert.match(again.body.error.message, /已经存在/);
    assert.match(again.body.error.message, /不覆盖/);
  });

  it('团队名不合法 → 400，并说清"它同时是目录名"', async () => {
    const bad = await call('POST', '/api/teams', { name: 'a/b' });
    assert.equal(bad.status, 400);
    assert.match(bad.body.error.message, /目录名/);
  });

  it('GET /api/teams/:name 带身份提示词全文；列表不带但给字数', async () => {
    await call('POST', '/api/teams', { name: 'research', members: [{ name: 'digger' }] });

    const detail = await call('GET', '/api/teams/research');
    assert.equal(detail.status, 200);
    assert.ok(typeof detail.body.members[0].identityPrompt === 'string');
    assert.ok(detail.body.members[0].promptChars > 0);
    assert.deepEqual(detail.body.files.reposYaml, null);

    const list = await call('GET', '/api/teams');
    assert.equal(list.body.count, 1);
    // 列表不带全文：几个团队 × 每人几 KB 会把一次 list 撑成几十 KB
    assert.equal(list.body.teams[0].members[0].identityPrompt, undefined);
    assert.ok(list.body.teams[0].members[0].promptChars > 0);
  });

  it('手改文件即生效：改 team.yaml 之后下一次 GET 就是新值', async () => {
    await call('POST', '/api/teams', { name: 'research', members: [{ name: 'digger' }] });
    assert.equal((await call('GET', '/api/teams/research')).body.members[0].vendor, 'claude-code');

    fs.writeFileSync(
      path.join(env.teamsRoot, 'research', 'team.yaml'),
      ['title: 我改过了', 'members:', '  - name: digger', '    role: worker', '    vendor: codex'].join('\n'),
      'utf8',
    );

    const after = await call('GET', '/api/teams/research');
    assert.equal(after.body.title, '我改过了');
    assert.equal(after.body.members[0].vendor, 'codex');
  });

  it('读不进来的团队目录出现在 broken 里，不被静默跳过', async () => {
    await call('POST', '/api/teams', { name: 'good', members: [{ name: 'a' }] });
    env.writeTeam('bad', { 'team.yaml': 'members:\n  - name: x\n    role: worker\n    vender: codex\n' });

    const list = await call('GET', '/api/teams');
    assert.equal(list.body.count, 1);
    assert.equal(list.body.broken.length, 1);
    assert.equal(list.body.broken[0].name, 'bad');
    assert.match(list.body.broken[0].message, /vender/);
  });

  it('团队不存在 → 404', async () => {
    const missing = await call('GET', '/api/teams/nope');
    assert.equal(missing.status, 404);
    assert.match(missing.body.error.message, /找不到团队/);
  });
});

describe('成员增删', () => {
  beforeEach(async () => {
    await call('POST', '/api/teams', { name: 'research', members: [{ name: 'digger' }] });
  });

  it('POST /members 改名单并写一份身份提示词骨架', async () => {
    const added = await call('POST', '/api/teams/research/members', {
      name: 'writer',
      vendor: 'codex',
      description: '把材料写成结论',
    });
    assert.equal(added.status, 201);
    assert.equal(added.body.promptCreated, true);
    assert.equal(added.body.team.memberCount, 2);
    assert.ok(fs.existsSync(path.join(env.teamsRoot, 'research', 'prompts', 'writer.md')));

    // 改动确实落进了文件，而不是只在内存里
    const yaml = fs.readFileSync(path.join(env.teamsRoot, 'research', 'team.yaml'), 'utf8');
    assert.match(yaml, /writer/);
    assert.match(yaml, /codex/);

    const events = await env.eventLog.query({ types: [TEAM_EVENT_TYPES.memberAdded] });
    assert.equal(events.length, 1);
    assert.equal(events[0]!.payload.member, 'writer');
  });

  it('身份提示词文件本来就有时一个字都不动，并如实回报 promptCreated: false', async () => {
    fs.writeFileSync(
      path.join(env.teamsRoot, 'research', 'prompts', 'writer.md'),
      '# 我早就写好了\n',
      'utf8',
    );
    const added = await call('POST', '/api/teams/research/members', { name: 'writer' });
    assert.equal(added.body.promptCreated, false);
    assert.equal(
      fs.readFileSync(path.join(env.teamsRoot, 'research', 'prompts', 'writer.md'), 'utf8'),
      '# 我早就写好了\n',
    );
  });

  it('重名成员 → 409；第二个 leader → 409', async () => {
    const dup = await call('POST', '/api/teams/research/members', { name: 'digger' });
    assert.equal(dup.status, 409);

    await call('POST', '/api/teams/research/members', { name: 'l1', role: 'leader' });
    const secondLeader = await call('POST', '/api/teams/research/members', {
      name: 'l2',
      role: 'leader',
    });
    assert.equal(secondLeader.status, 409);
    assert.match(secondLeader.body.error.message, /只能有一个 Leader|已经有 Leader/);
  });

  it('DELETE /members/:member 只改名单，身份提示词文件保留', async () => {
    await call('POST', '/api/teams/research/members', { name: 'writer' });
    const removed = await call('DELETE', '/api/teams/research/members/writer');
    assert.equal(removed.status, 200);
    assert.equal(removed.body.removed, 'writer');
    assert.equal(removed.body.promptFileKept, 'prompts/writer.md');
    // 那是模板作者写的内容，内核不删用户的文字
    assert.ok(fs.existsSync(path.join(env.teamsRoot, 'research', 'prompts', 'writer.md')));
    assert.equal(removed.body.team.memberCount, 1);
  });

  it('移除最后一个成员 → 400，并指出"要弃用整个团队请自己删目录"', async () => {
    const last = await call('DELETE', '/api/teams/research/members/digger');
    assert.equal(last.status, 400);
    assert.match(last.body.error.message, /最后一个成员/);
    assert.match(last.body.error.message, /平台不替你删/);
  });

  it('移除成员时如实报出"按它起出来的 Agent 仍在"', async () => {
    await call('POST', '/api/teams/research/instantiate', {
      member: 'digger',
      cwd: env.tasksRoot,
    });
    await call('POST', '/api/teams/research/members', { name: 'writer' });

    const removed = await call('DELETE', '/api/teams/research/members/digger');
    assert.equal(removed.status, 200);
    assert.equal(removed.body.liveInstances.length, 1);
    assert.equal(removed.body.liveInstances[0].name, 'research-digger');
  });

  it('移除不存在的成员 → 404，并列出现有成员', async () => {
    const missing = await call('DELETE', '/api/teams/research/members/nope');
    assert.equal(missing.status, 404);
    assert.match(missing.body.error.message, /digger/);
  });
});

describe('按模板实例化（人这一侧）', () => {
  beforeEach(async () => {
    await call('POST', '/api/teams', {
      name: 'research',
      members: [
        { name: 'lead', role: 'leader' },
        { name: 'digger', vendor: 'codex' },
      ],
    });
  });

  it('POST /instantiate 起一个 Agent，身份来自模板文件', async () => {
    fs.writeFileSync(
      path.join(env.teamsRoot, 'research', 'prompts', 'digger.md'),
      '# 我是检索员\n',
      'utf8',
    );
    const created = await call('POST', '/api/teams/research/instantiate', {
      member: 'digger',
      cwd: env.tasksRoot,
    });
    assert.equal(created.status, 201);
    assert.equal(created.body.agent.name, 'research-digger');
    assert.equal(created.body.agent.vendor, 'codex');

    const agent = await env.agentStore.resolve('research-digger');
    assert.equal(agent.systemPrompt, '# 我是检索员\n');
    assert.equal(agent.teamId, 'research');

    // 详情里能看出这个成员位已经有人了
    const detail = await call('GET', '/api/teams/research');
    const digger = detail.body.members.find((m: { name: string }) => m.name === 'digger');
    assert.equal(digger.instances.length, 1);
    assert.equal(digger.instances[0].name, 'research-digger');
  });

  it('leader 成员在 06 号票解锁：起得出来，角色落成 leader', async () => {
    // 05 号票在这里拒绝过 leader（理由是平台协议层还没出厂）。06 号票补上
    // LEADER_PROTOCOL_PROMPT 之后那个前提消失，这条路必须真的通——
    // 拒绝留着的话，三层里最中间那一层永远起不出来。
    const created = await call('POST', '/api/teams/research/instantiate', {
      member: 'lead',
      cwd: env.tasksRoot,
    });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    assert.equal(created.body.agent.name, 'research-lead');
    assert.equal(created.body.agent.role, 'leader');
    assert.equal((await env.agentStore.resolve('research-lead')).teamId, 'research');
  });

  it('第二个活着的 Leader → 409，并说清怎么换人（SPEC §5：一个团队一个 Leader）', async () => {
    await call('POST', '/api/teams/research/instantiate', { member: 'lead', cwd: env.tasksRoot });
    // 换个 Agent 名绕过唯一名约束，正是这道闸门要挡的那条路
    const second = await call('POST', '/api/teams/research/instantiate', {
      member: 'lead',
      name: 'research-lead-2',
      cwd: env.tasksRoot,
    });
    assert.equal(second.status, 409, JSON.stringify(second.body));
    assert.match(second.body.error.message, /plan\.md/);
    assert.match(second.body.error.message, /agent disable/);
    assert.equal(second.body.error.details.liveLeaders.length, 1);
  });

  it('停用现有 Leader 之后可以换人——闸门是"防重复"不是"锁死"', async () => {
    await call('POST', '/api/teams/research/instantiate', { member: 'lead', cwd: env.tasksRoot });
    const existing = await env.agentStore.resolve('research-lead');
    assert.ok(
      await env.agentStore.transitionState(existing.id, [existing.state], 'disabled'),
      '停用应当成功',
    );
    const replacement = await call('POST', '/api/teams/research/instantiate', {
      member: 'lead',
      name: 'research-lead-2',
      cwd: env.tasksRoot,
    });
    assert.equal(replacement.status, 201, JSON.stringify(replacement.body));
  });

  /**
   * 起 Leader 有三条互不相交的路，三条都得受同一条不变量约束（迁移 009 的唯一索引）。
   * 只守住"按模板实例化"那一条的话，另外两条会安静地造出第二个活着的 Leader。
   */
  it('人的直接控制面（POST /api/agents 带 role: leader）也受同一条闸门约束', async () => {
    await call('POST', '/api/teams/research/instantiate', { member: 'lead', cwd: env.tasksRoot });
    // 这条路根本不经团队服务：它连模板都不看，直接建一个 Agent 记录
    await assert.rejects(
      () =>
        env.agentStore.create({
          name: '临时统筹',
          vendor: 'claude-code',
          cwd: env.tasksRoot,
          role: 'leader',
          teamId: 'research',
          sessionId: 'sess-x',
        }),
      /只能有一个 Leader/,
    );
  });

  it('把停用的 Leader 重新启用也被挡住——这条路是错误信息自己教出来的', async () => {
    // 序列：disable L1 → 起 L2 → **enable L1**。前两步正是冲突信息里写的建议，
    // 第三步走完就是两个活着的 Leader，而它们会各维护一份 plan.md。
    await call('POST', '/api/teams/research/instantiate', { member: 'lead', cwd: env.tasksRoot });
    const first = await env.agentStore.resolve('research-lead');
    await env.agentStore.transitionState(first.id, [first.state], 'disabled');
    await call('POST', '/api/teams/research/instantiate', {
      member: 'lead',
      name: 'research-lead-2',
      cwd: env.tasksRoot,
    });

    await assert.rejects(
      () => env.agentStore.transitionState(first.id, ['disabled'], 'sleeping'),
      // 报的必须是人话，不是一句 duplicate key value violates unique constraint
      (error: Error) => /只能有一个 Leader/.test(error.message) && /research-lead-2/.test(error.message),
    );
    // 反向确认：把新的那个也停掉，老的就能启用回来（闸门仍然不是锁死）
    const second = await env.agentStore.resolve('research-lead-2');
    await env.agentStore.transitionState(second.id, [second.state], 'disabled');
    assert.ok(await env.agentStore.transitionState(first.id, ['disabled'], 'sleeping'));
  });

  it('不属于任何团队的 leader 角色 Agent 互不冲突（约束只管团队内部）', async () => {
    for (const name of ['独立统筹一', '独立统筹二']) {
      await env.agentStore.create({
        name,
        vendor: 'claude-code',
        cwd: env.tasksRoot,
        role: 'leader',
        teamId: null,
        sessionId: `sess-${name}`,
      });
    }
    assert.equal((await env.agentStore.list({ role: 'leader' })).length, 2);
  });

  /**
   * cwd 是这个实例的会话锚点：它在 supervisor 的 `path.resolve(input.cwd)` 处定型后落库，
   * 而 Agent 的 cwd **没有更新通道**。放行一个要借守护进程状态才解析得出的路径，
   * 症状不是这次调用失败，是这个 Agent 此后每次 resume 都回错目录、且一路不报错。
   *
   * 所以判据取 `isFullyQualifiedAbsolutePath`（与团队域其余路径字段、GUI 前置校验同档），
   * 而不是 `path.isAbsolute`——后者在 Windows 上会放过 `\repo` 这类仍继承当前驱动器的写法。
   */
  describe('cwd 必须是完整绝对路径', () => {
    const rejected: Array<[string, string]> = [
      ['repos/site', '裸相对路径：按守护进程的目录解析，与调用者毫无关系'],
      ['./site', '显式当前目录相对'],
      ['../site', '往上跳的相对路径'],
      [
        '\\site',
        // Windows：path.isAbsolute 判 true，但它仍继承守护进程的当前驱动器，
        // 正是弱档判据漏掉的那一半。POSIX：根本不是绝对路径。两边都必须 400。
        '根相对（Windows 下继承当前驱动器）',
      ],
    ];

    for (const [cwd, why] of rejected) {
      it(`${JSON.stringify(cwd)} → 400 —— ${why}`, async () => {
        const bad = await call('POST', '/api/teams/research/instantiate', {
          member: 'digger',
          cwd,
        });
        assert.equal(bad.status, 400, JSON.stringify(bad.body));
        assert.equal(bad.body.error.code, 'invalid_request');
        // 说得出是哪个字段、以及要改成什么形状——否则 curl 直调的人只能靠猜
        assert.match(bad.body.error.message, /cwd/);
        assert.match(bad.body.error.message, /绝对路径/);
        assert.deepEqual(
          bad.body.error.details.issues.map((i: { field: string }) => i.field),
          ['cwd'],
        );
      });
    }

    it('被拒时一个 Agent 都没建出来——校验挡在落库之前，不是建完再回滚', async () => {
      const bad = await call('POST', '/api/teams/research/instantiate', {
        member: 'digger',
        cwd: 'repos/site',
      });
      assert.equal(bad.status, 400);
      assert.equal((await env.agentStore.list()).length, 0);
      // 团队详情里那个成员位也仍然是空的
      const detail = await call('GET', '/api/teams/research');
      const digger = detail.body.members.find((m: { name: string }) => m.name === 'digger');
      assert.equal(digger.instances.length, 0);
    });

    it('完整绝对路径照常放行——这道闸是挡漂移的，不是把 cwd 锁死', async () => {
      const ok = await call('POST', '/api/teams/research/instantiate', {
        member: 'digger',
        cwd: env.tasksRoot,
      });
      assert.equal(ok.status, 201, JSON.stringify(ok.body));
    });
  });

  it('对不上任何成员位的团队 Agent 会出现在 unmatchedInstances 里，不被藏起来', async () => {
    await env.agentStore.create({
      name: '临时工',
      vendor: 'claude-code',
      cwd: env.tasksRoot,
      role: 'worker',
      teamId: 'research',
      sessionId: 'sess-x',
    });
    const detail = await call('GET', '/api/teams/research');
    assert.equal(detail.body.unmatchedInstances.length, 1);
    assert.equal(detail.body.unmatchedInstances[0].name, '临时工');
  });
});

describe('严格纪律与红线', () => {
  it('未知字段报错，不静默忽略', async () => {
    const bad = await call('POST', '/api/teams', { name: 'x', titel: '拼错了' });
    assert.equal(bad.status, 400);
    assert.match(bad.body.error.message, /titel/);
  });

  it('未知查询参数报错', async () => {
    const bad = await call('GET', '/api/teams?limit=10');
    assert.equal(bad.status, 400);
    assert.match(bad.body.error.message, /limit/);
  });

  it('成员里的未知字段同样报错', async () => {
    const bad = await call('POST', '/api/teams', {
      name: 'x',
      members: [{ name: 'a', vender: 'codex' }],
    });
    assert.equal(bad.status, 400);
    assert.match(bad.body.error.message, /vender/);
  });

  it('PUT/PATCH 团队 → 明确拒绝并指向"直接改文件"，不是 404', async () => {
    await call('POST', '/api/teams', { name: 'research', members: [{ name: 'a' }] });
    for (const method of ['PUT', 'PATCH']) {
      const refused = await call(method, '/api/teams/research', { title: 'x' });
      // 404 读起来像"这个功能还没做"，于是下一个人就会去把它做出来，
      // 而那会造出第二个权威
      assert.equal(refused.status, 400, method);
      assert.match(refused.body.error.message, /文件才是真相/);
      assert.match(refused.body.error.message, /team\.yaml/);
    }
  });
});
