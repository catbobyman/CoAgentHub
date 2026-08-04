/**
 * Agent 归一化事件 → 内核事件的关联字段（28 号票三档 3C）。
 *
 * 钉死的是一条**产品语义**而不只是字段拷贝：工具调用要出现在任务房间的
 * 时间流里，模型的中间文本不要。任务房间的订阅是 `{taskId}` 精确过滤
 * （gui/src/room/room-logic.ts:39-49），所以"进不进任务流"完全等价于
 * "挂不挂 taskId"——这张表一改，GUI 那边的可见性就跟着变，故在此逐类写死。
 *
 * 背景：3C 之前所有 Agent 事件都不挂 taskId，实测一个真任务产生 42 条工具
 * 事件、它的时间流里 0 条，人在 GUI 里问"它在干什么"界面答不出来。
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { toKernelEventInput, type TurnContext } from '../../src/kernel/agents/events.js';
import type { AgentRecord } from '../../src/kernel/agents/types.js';
import type { NormalizedEvent } from '../../src/kernel/adapters/types.js';

const AGENT: AgentRecord = {
  id: 'agt_x',
  name: 'worker-1',
  vendor: 'claude-code',
  role: 'worker',
  state: 'active',
  cwd: 'C:\\work',
  model: null,
  systemPrompt: null,
  teamId: 'coding',
  projectId: 'prj_1',
  resumeAttempts: 0,
  lastError: null,
} as AgentRecord;

const TURN: TurnContext = { taskId: 'tsk_1', conversationId: 'cnv_1' };

const TOOL_USE: NormalizedEvent = {
  kind: 'tool_use',
  toolUseId: 'tu_1',
  name: 'Edit',
  input: { path: 'a.ts' },
  parentToolUseId: null,
} as NormalizedEvent;

const TOOL_RESULT: NormalizedEvent = {
  kind: 'tool_result',
  toolUseId: 'tu_1',
  isError: false,
  preview: 'ok',
  parentToolUseId: null,
} as NormalizedEvent;

const TEXT: NormalizedEvent = {
  kind: 'text',
  text: '我先读一下 spec。',
  parentToolUseId: null,
} as NormalizedEvent;

describe('Agent 事件的任务关联（3C）', () => {
  it('工具调用与结果都挂上当前回合的 taskId —— 否则任务房间一条都收不到', () => {
    for (const event of [TOOL_USE, TOOL_RESULT]) {
      const input = toKernelEventInput(AGENT, event, TURN);
      assert.equal(input.taskId, 'tsk_1', `${event.kind} 必须挂 taskId`);
      assert.equal(input.conversationId, 'cnv_1');
      // 原有关联一个都不能丢
      assert.equal(input.agentId, 'agt_x');
      assert.equal(input.teamId, 'coding');
      assert.equal(input.projectId, 'prj_1');
    }
  });

  it('文本与思考刻意不挂 —— 内心独白不进任务时间流（要看全量走 agent 日志）', () => {
    const input = toKernelEventInput(AGENT, TEXT, TURN);
    assert.equal(input.taskId, undefined);
    assert.equal(input.conversationId, undefined);
    assert.equal(input.agentId, 'agt_x');
  });

  it('没有回合上下文时退回旧行为：一个关联都不挂', () => {
    const input = toKernelEventInput(AGENT, TOOL_USE, null);
    assert.equal(input.taskId, undefined);
    assert.equal(input.conversationId, undefined);
  });

  it('回合上下文里的 taskId 为 null（如人机会话回合）时如实挂 null，不伪造', () => {
    const input = toKernelEventInput(AGENT, TOOL_USE, { taskId: null, conversationId: 'cnv_9' });
    assert.equal(input.taskId, null);
    assert.equal(input.conversationId, 'cnv_9');
  });

  it('payload 形状不受关联改动影响（GUI 的聚合卡按 toolUseId 配对）', () => {
    const invoked = toKernelEventInput(AGENT, TOOL_USE, TURN);
    assert.deepEqual(invoked.payload, {
      toolUseId: 'tu_1',
      name: 'Edit',
      input: { path: 'a.ts' },
      parentToolUseId: null,
    });
    const result = toKernelEventInput(AGENT, TOOL_RESULT, TURN);
    // result 侧**没有** name：聚合卡要显示工具名只能按 toolUseId 回查 invoked
    assert.deepEqual(result.payload, {
      toolUseId: 'tu_1',
      isError: false,
      preview: 'ok',
      parentToolUseId: null,
    });
  });
});
