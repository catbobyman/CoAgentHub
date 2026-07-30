import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { renderDynamicLayer, type DynamicContext } from '../../src/kernel/prompts/dynamic.js';
import { buildDynamicContext, type DynamicFactSources } from '../../src/kernel/prompts/collect.js';
import {
  composeSystemPrompt,
  MANAGER_PROTOCOL_PROMPT,
  WORKER_PROTOCOL_PROMPT,
} from '../../src/kernel/prompts/protocol.js';

/**
 * 三层裁剪的第三层：动态层（SPEC §9.2；05 号票）。
 *
 * 这里验三件事：
 *   1. **组装顺序与完整性**：协议 → 身份 → 动态，一层都不能被谁吃掉；
 *   2. **没事实就不注入**：给独立 Worker 渲染一段"你的团队：（无）"只是白烧 token；
 *   3. **降级要留话**：任何一路事实查不到，都必须在提示词里说出来。
 *      一个"团队块凭空消失"的提示词会让 Agent 以为自己是独立 Worker，然后自己找活干。
 */

const emptyContext = (): DynamicContext => ({
  self: { name: 'w1', role: 'worker', cwd: '/tmp/x' },
  team: null,
  spaces: [],
  openTasks: [],
  notes: [],
});

const fullContext = (): DynamicContext => ({
  self: { name: 'coding-dev', role: 'worker', cwd: '/repo' },
  team: {
    name: 'coding',
    title: '编码小队',
    members: [
      {
        name: 'lead',
        role: 'leader',
        vendor: 'claude-code',
        description: '拆解与验收',
        agentName: null,
        state: null,
        isYou: false,
      },
      {
        name: 'dev',
        role: 'worker',
        vendor: 'claude-code',
        description: '实现主力',
        agentName: 'coding-dev',
        state: 'active',
        isYou: true,
      },
    ],
    repos: [
      { name: 'app', path: '/repo/app', exists: true },
      { name: 'gone', path: '/repo/gone', exists: false },
    ],
  },
  spaces: [
    { id: 'spc_1', title: '任务线程', kind: 'task_thread', status: 'active' },
    { id: 'spc_2', title: '老线程', kind: 'task_thread', status: 'frozen' },
  ],
  openTasks: [{ id: 'tsk_1', title: '把 X 做出来', status: 'assigned' }],
  notes: [],
});

describe('动态层渲染', () => {
  it('没有任何事实时返回 null —— 不渲染"（无）"白烧 token', () => {
    assert.equal(renderDynamicLayer(emptyContext()), null);
  });

  it('团队拓扑、成员名单、频道、手上的任务四样都在，且标出"就是你"', () => {
    const text = renderDynamicLayer(fullContext())!;
    assert.match(text, /编码小队/);
    assert.match(text, /lead.*leader\/claude-code/);
    assert.match(text, /尚未实例化/);
    assert.match(text, /就是你/);
    assert.match(text, /拆解与验收/);
    // 频道 = 可达性的判据（24 号票）
    assert.match(text, /spc_1/);
    assert.match(text, /frozen/);
    // 手上的活
    assert.match(text, /tsk_1/);
    assert.match(text, /把 X 做出来/);
    // 仓库注册表，且路径不存在要标出来
    assert.match(text, /\/repo\/app/);
    assert.match(text, /这个路径此刻不存在/);
  });

  it('明说"成员名单不代表可达性" —— 这是最容易被模型搞混的一条', () => {
    const text = renderDynamicLayer(fullContext())!;
    assert.match(text, /不代表可达性/);
    assert.match(text, /协作空间/);
  });

  it('明说"仓库注册表不等于你现在有权写这些目录"', () => {
    const text = renderDynamicLayer(fullContext())!;
    assert.match(text, /不等于你现在有权写/);
  });

  it('是"当下的事实快照"这句话必须在 —— 它是与会话历史冲突时的裁决规则', () => {
    const text = renderDynamicLayer(fullContext())!;
    assert.match(text, /当下的事实快照/);
    assert.match(text, /以这里为准/);
  });

  it('只有 notes 也要渲染出来 —— 查不到不等于没有', () => {
    const text = renderDynamicLayer({ ...emptyContext(), notes: ['团队资产读不进来'] })!;
    assert.ok(text !== null);
    assert.match(text, /团队资产读不进来/);
    assert.match(text, /别据此推断/);
  });
});

describe('三层组装（composeSystemPrompt）', () => {
  it('协议 → 身份 → 动态，顺序固定，三层都在', () => {
    const prompt = composeSystemPrompt('worker', '# 我是研究员', '# 处境\n\n队里有三个人')!;
    const protocolAt = prompt.indexOf('CoAgenthub 平台协议（Worker）');
    const identityAt = prompt.indexOf('我是研究员');
    const dynamicAt = prompt.indexOf('队里有三个人');
    assert.ok(protocolAt >= 0 && identityAt >= 0 && dynamicAt >= 0, '三层缺一');
    assert.ok(protocolAt < identityAt, '协议层必须在身份层之前');
    assert.ok(identityAt < dynamicAt, '动态层必须在最后（与会话历史冲突时它该胜出）');
  });

  it('缺哪一层就少哪一层，剩下的原样保留', () => {
    assert.equal(composeSystemPrompt('worker', null, null), WORKER_PROTOCOL_PROMPT);
    assert.equal(composeSystemPrompt('manager', null, null), MANAGER_PROTOCOL_PROMPT);
    // 空白身份层等同于没有：模板作者留了个空文件不该在提示词里长出一个空标题
    assert.equal(composeSystemPrompt('worker', '   ', null), WORKER_PROTOCOL_PROMPT);
    assert.equal(composeSystemPrompt('worker', '   ', '  '), WORKER_PROTOCOL_PROMPT);
    assert.equal(composeSystemPrompt('无此角色', null, null), null);
  });

  it('认不出的角色仍然拿得到身份层与动态层（不会整份变 null）', () => {
    const prompt = composeSystemPrompt('leader', '# 我是 Leader', '# 处境')!;
    assert.match(prompt, /我是 Leader/);
    assert.match(prompt, /处境/);
  });
});

// ---------------------------------------------------------------------------
// 事实收集
// ---------------------------------------------------------------------------

const agent = { id: 'agt_1', name: 'coding-dev', role: 'worker', cwd: '/repo', teamId: 'coding' };

function sources(overrides: Partial<DynamicFactSources> = {}): DynamicFactSources {
  return {
    teams: {
      roster: async () => ({
        team: { name: 'coding', title: '编码小队', repos: [] },
        members: [
          {
            member: { name: 'dev', role: 'worker', vendor: 'claude-code', description: null },
            instances: [{ id: 'agt_1', name: 'coding-dev', state: 'active' }],
          },
        ],
        unmatched: [],
      }),
    },
    spaces: { spacesForMember: async () => [] },
    tasks: { list: async () => [] },
    ...overrides,
  };
}

describe('动态层事实收集（buildDynamicContext）', () => {
  it('没有团队、没有空间、没有任务、也没出错 → undefined（这一层根本不注入）', async () => {
    const context = await buildDynamicContext(
      { ...agent, teamId: null },
      sources(),
    );
    assert.equal(context, undefined);
  });

  it('团队资产读不进来时**不静默丢掉团队块**，而是把原因写进 notes', async () => {
    const context = await buildDynamicContext(
      agent,
      sources({ teams: { roster: async () => { throw new Error('team.yaml 第 3 行写错了'); } } }),
    );
    assert.ok(context !== undefined);
    assert.equal(context.team, null);
    assert.equal(context.notes.length, 1);
    assert.match(context.notes[0]!, /coding/);
    assert.match(context.notes[0]!, /team\.yaml 第 3 行写错了/);
    assert.match(context.notes[0]!, /你仍然属于这个团队/);
  });

  it('空间查询失败只让那一段降级，团队与任务照常', async () => {
    const context = await buildDynamicContext(
      agent,
      sources({
        spaces: { spacesForMember: async () => { throw new Error('库连不上'); } },
        tasks: { list: async () => [{ id: 'tsk_1', title: 'X', status: 'assigned' }] },
      }),
    );
    assert.ok(context !== undefined);
    assert.equal(context.team?.name, 'coding');
    assert.equal(context.openTasks.length, 1);
    assert.match(context.notes.join('\n'), /库连不上/);
  });

  it('列表截断如实说出来 —— 拿一页当全部是本项目栽过四次的坑', async () => {
    const many = Array.from({ length: 30 }, (_, i) => ({
      id: `spc_${i}`,
      title: `空间${i}`,
      kind: 'conversation',
      status: 'active',
    }));
    const context = await buildDynamicContext(
      agent,
      sources({ spaces: { spacesForMember: async (_m, o) => many.slice(0, o.limit) } }),
    );
    assert.equal(context!.spaces.length, 20);
    assert.match(context!.notes.join('\n'), /超过 20 个/);
  });

  it('恰好等于上限时不误报截断（多问一条才判断得了）', async () => {
    const exactly = Array.from({ length: 20 }, (_, i) => ({
      id: `spc_${i}`,
      title: `空间${i}`,
      kind: 'conversation',
      status: 'active',
    }));
    const context = await buildDynamicContext(
      agent,
      sources({ spaces: { spacesForMember: async (_m, o) => exactly.slice(0, o.limit) } }),
    );
    assert.equal(context!.spaces.length, 20);
    assert.equal(context!.notes.length, 0);
  });

  it('未收尾任务含 submitted，且按 asc 取（卡住的多半是老的）', async () => {
    let seen: { statuses: readonly string[]; order: string } | null = null;
    await buildDynamicContext(
      agent,
      sources({
        tasks: {
          list: async (filter) => {
            seen = { statuses: filter.statuses, order: filter.order };
            return [];
          },
        },
      }),
    );
    assert.ok(seen !== null);
    const captured = seen as unknown as { statuses: readonly string[]; order: string };
    // 少了 submitted 的话，刚提交完就被重启的 Worker 会看到"你手上没活"，
    // 然后把同一件事再做一遍
    assert.ok(captured.statuses.includes('submitted'));
    assert.ok(captured.statuses.includes('assigned'));
    assert.ok(!captured.statuses.includes('completed'));
    assert.equal(captured.order, 'asc');
  });

  it('对不上模板成员位的团队 Agent 会被点名，不藏起来', async () => {
    const context = await buildDynamicContext(
      agent,
      sources({
        teams: {
          roster: async () => ({
            team: { name: 'coding', title: '编码小队', repos: [] },
            members: [
              {
                member: { name: 'dev', role: 'worker', vendor: 'claude-code', description: null },
                instances: [{ id: 'agt_1', name: 'coding-dev', state: 'active' }],
              },
            ],
            unmatched: [{ id: 'agt_9', name: '临时工', state: 'active' }],
          }),
        },
      }),
    );
    assert.match(context!.notes.join('\n'), /临时工/);
  });
});
