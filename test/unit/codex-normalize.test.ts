import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createCodexNormalizer } from '../../src/kernel/adapters/codex/normalize.js';
import type { NormalizedEvent } from '../../src/kernel/adapters/types.js';

/**
 * Codex `codex exec --json` 输出的归一化（SPEC §2 约束 3）。
 *
 * 下面每一条**样本行都是本机 codex-cli 0.145.0 实跑采集的原样**（见
 * test/integration/codex-real.test.ts 顶部关于真实调用预算的说明），不是照文档编的。
 * 归一化是纯函数式的：行进、厂商中立事件出，不碰进程、不碰数据库，因此可以密集测试
 * 而完全不烧订阅额度。
 */

function run(lines: string[]): NormalizedEvent[] {
  const normalize = createCodexNormalizer();
  return lines.flatMap((line) => normalize(line));
}

describe('Codex 归一化：会话与回合', () => {
  it('thread.started → session；字段名是 thread_id 而不是 session_id', () => {
    const [event] = run(['{"type":"thread.started","thread_id":"019fac21-d767-7a10-9fa0-29a4b1fe5bbd"}']);
    assert.equal(event?.kind, 'session');
    if (event?.kind !== 'session') return;
    assert.equal(event.sessionId, '019fac21-d767-7a10-9fa0-29a4b1fe5bbd');
    // 实测：Codex 的事件流里既没有 cwd 也没有模型名，更没有 MCP server 状态。
    // 如实报 null / 空数组，不许编造——上层的 cwd 核对会据此跳过而不是拿假数据比对。
    assert.equal(event.cwd, null);
    assert.equal(event.model, null);
    assert.deepEqual(event.mcpServers, []);
  });

  it('turn.started 没有协作语义，不产出事件', () => {
    assert.deepEqual(run(['{"type":"turn.started"}']), []);
  });

  it('turn.completed → turn_end(ok=true)，并带上本回合最后一条助手文本', () => {
    const events = run([
      '{"type":"thread.started","thread_id":"th_1"}',
      '{"type":"turn.started"}',
      '{"type":"item.completed","item":{"id":"item_0","type":"agent_message","text":"我先跑一下命令"}}',
      '{"type":"item.completed","item":{"id":"item_2","type":"agent_message","text":"DONE"}}',
      '{"type":"turn.completed","usage":{"input_tokens":37987,"cached_input_tokens":18176,"cache_write_input_tokens":0,"output_tokens":126,"reasoning_output_tokens":21}}',
    ]);
    const end = events.at(-1);
    assert.equal(end?.kind, 'turn_end');
    if (end?.kind !== 'turn_end') return;
    assert.equal(end.ok, true);
    assert.equal(end.text, 'DONE', '最终文本取本回合最后一条 agent_message');
    assert.equal(end.sessionId, 'th_1');
    assert.equal(end.reason, 'completed');
    // Codex 只报 token 数、不报金额；编一个出来比留空更糟
    assert.equal(end.costUsd, null);
  });

  it('turn.failed → turn_end(ok=false)：成败认事件名这个权威字段，不认文案', () => {
    const events = run([
      '{"type":"thread.started","thread_id":"th_1"}',
      '{"type":"item.completed","item":{"id":"item_0","type":"agent_message","text":"看起来一切正常"}}',
      '{"type":"turn.failed","error":{"message":"{\\"type\\":\\"error\\",\\"status\\":400,\\"error\\":{\\"message\\":\\"model not supported\\"}}"}}',
    ]);
    const end = events.at(-1);
    assert.equal(end?.kind, 'turn_end');
    if (end?.kind !== 'turn_end') return;
    assert.equal(end.ok, false, '助手说"一切正常"也不能盖过 turn.failed');
    assert.equal(end.reason, 'failed');
    assert.match(String(end.text), /model not supported/);
  });

  it('时长由适配器计（Codex 事件流不给）；numTurns 没有对应物就留 null', () => {
    const normalize = createCodexNormalizer({ turnDurationMs: () => 1234 });
    const events = normalize('{"type":"turn.completed","usage":{}}');
    const end = events[0];
    assert.equal(end?.kind, 'turn_end');
    if (end?.kind !== 'turn_end') return;
    assert.equal(end.durationMs, 1234);
    // Claude 的 num_turns 是"一次 run 里的模型回合数"，Codex 没有这个概念。
    // 拿别的数去填同名字段，会让跨厂商统计静默算错。
    assert.equal(end.numTurns, null);
  });

  /**
   * 适配器靠"见没见过回合终结行"判断进程退出是收尾还是崩了。这个判据**不能**从
   * 归一化事件的 kind 反推：`rate_limit` 既可能由 `turn.failed` 产出（是终结），
   * 也可能来自回合中途的一条错误行（不是终结）。反推的后果是：中途报一次额度告警，
   * 之后进程真崩了却被当成"正常结束"，`exited` 永不兑现，监督者从此不知道它没了。
   */
  describe('回合终结的判据由显式回调给出，不靠事件 kind 反推', () => {
    function terminals(lines: string[]): boolean[] {
      const seen: boolean[] = [];
      const normalize = createCodexNormalizer({ onTurnTerminal: (ok) => seen.push(ok) });
      for (const line of lines) normalize(line);
      return seen;
    }

    it('turn.completed / turn.failed 才回调', () => {
      assert.deepEqual(terminals(['{"type":"turn.completed","usage":{}}']), [true]);
      assert.deepEqual(terminals(['{"type":"turn.failed","error":{"message":"x"}}']), [false]);
    });

    it('turn.failed 命中额度时产出 rate_limit，但仍然是回合终结', () => {
      assert.deepEqual(
        terminals(['{"type":"turn.failed","error":{"message":"You\'ve hit your usage limit."}}']),
        [false],
      );
    });

    it('回合中途的错误行产出 rate_limit，但**不是**回合终结', () => {
      assert.deepEqual(terminals(['{"type":"error","message":"429 too many requests"}']), []);
      assert.deepEqual(
        terminals(['{"type":"item.completed","item":{"id":"i0","type":"error","message":"rate limit"}}']),
        [],
      );
    });
  });
});

describe('Codex 归一化：条目', () => {
  it('agent_message → text；reasoning → thinking', () => {
    const events = run([
      '{"type":"item.completed","item":{"id":"i0","type":"agent_message","text":"你好"}}',
      '{"type":"item.completed","item":{"id":"i1","type":"reasoning","text":"先想想"}}',
    ]);
    assert.deepEqual(
      events.map((e) => e.kind),
      ['text', 'thinking'],
    );
  });

  it('command_execution：started → tool_use，completed → tool_result', () => {
    const events = run([
      '{"type":"item.started","item":{"id":"item_1","type":"command_execution","command":"\\"powershell.exe\\" -Command \'echo hi\'","aggregated_output":"","exit_code":null,"status":"in_progress"}}',
      '{"type":"item.completed","item":{"id":"item_1","type":"command_execution","command":"\\"powershell.exe\\" -Command \'echo hi\'","aggregated_output":"hi","exit_code":0,"status":"completed"}}',
    ]);
    assert.equal(events[0]?.kind, 'tool_use');
    if (events[0]?.kind === 'tool_use') {
      assert.equal(events[0].toolUseId, 'item_1');
      assert.equal(events[0].name, 'command_execution');
      assert.match(String(events[0].input.command), /powershell/);
    }
    assert.equal(events[1]?.kind, 'tool_result');
    if (events[1]?.kind === 'tool_result') {
      assert.equal(events[1].toolUseId, 'item_1', '结果必须能对回那次调用');
      assert.equal(events[1].isError, false);
      assert.equal(events[1].preview, 'hi');
    }
  });

  it('命令失败认 status/exit_code 这两个权威字段，不认输出文案', () => {
    // 实测：Windows 上沙箱起不来时，命令会以 status=failed / exit_code=-1 收尾，
    // 而 aggregated_output 里是一段看着像正常输出的 Rust 错误串。
    const events = run([
      '{"type":"item.completed","item":{"id":"i1","type":"command_execution","command":"x","aggregated_output":"execution error: Io(Custom { kind: Other, error: \\"windows sandbox: orchestrator_helper_launch_canceled\\" })","exit_code":-1,"status":"failed"}}',
    ]);
    // 没见过 started，所以是补出来的 tool_use + tool_result 一对
    const result = events.at(-1);
    assert.equal(result?.kind, 'tool_result');
    if (result?.kind !== 'tool_result') return;
    assert.equal(result.isError, true);
  });

  it('只见到 completed（没见过 started）时补一条 tool_use，免得日志里有果无因', () => {
    const events = run([
      '{"type":"item.completed","item":{"id":"i9","type":"mcp_tool_call","server":"coagenthub","tool":"submit_task","status":"completed"}}',
    ]);
    assert.deepEqual(
      events.map((e) => e.kind),
      ['tool_use', 'tool_result'],
    );
  });

  it('item.updated 不重复产出事件（否则一次命令会刷出好几条）', () => {
    const events = run([
      '{"type":"item.started","item":{"id":"i1","type":"command_execution","command":"x","status":"in_progress"}}',
      '{"type":"item.updated","item":{"id":"i1","type":"command_execution","command":"x","aggregated_output":"部分输出","status":"in_progress"}}',
    ]);
    assert.deepEqual(
      events.map((e) => e.kind),
      ['tool_use'],
    );
  });
});

describe('Codex 归一化：平台故障不许伪装成 Agent 的发言', () => {
  /**
   * 实测最要命的一条：Codex 把平台错误做成一条**普通条目**，只有 `item.type`
   * 说了实话。若按"条目里有文本就当助手消息"处理，GUI 时间流上就会出现
   * "Agent 说：Model metadata for `x` not found…"——用户会去调提示词，
   * 而真正该修的是模型配置。
   */
  it('item.type === "error" → error 事件，而不是 text', () => {
    const events = run([
      '{"type":"item.completed","item":{"id":"item_0","type":"error","message":"Model metadata for `x` not found. Defaulting to fallback metadata."}}',
    ]);
    assert.equal(events[0]?.kind, 'error');
    if (events[0]?.kind !== 'error') return;
    assert.match(events[0].message, /Model metadata/);
  });

  it('顶层 {"type":"error"} → error 事件', () => {
    const events = run(['{"type":"error","message":"boom"}']);
    assert.equal(events[0]?.kind, 'error');
  });

  it('额度类错误走 rate_limit 通道而不是 error（SPEC §2 约束 2：一等故障态）', () => {
    // 文案取自 codex.exe 自带的用户提示串
    const events = run(['{"type":"turn.failed","error":{"message":"You\'ve hit your usage limit. Upgrade to Pro"}}']);
    const quota = events.find((e) => e.kind === 'rate_limit');
    assert.ok(quota, `应产出 rate_limit，实得 ${events.map((e) => e.kind).join(',')}`);
    if (quota?.kind !== 'rate_limit') return;
    assert.equal(quota.exhausted, true);
  });

  it('429 / rate limit / too many requests 三种说法都认（照 Codex 自己的判据）', () => {
    for (const message of [
      '{"type":"error","status":429,"error":{"message":"Too Many Requests"}}',
      'stream error: rate limit exceeded',
      'too many requests, please retry',
    ]) {
      const events = run([JSON.stringify({ type: 'error', message })]);
      assert.equal(events[0]?.kind, 'rate_limit', `没认出额度信号：${message}`);
    }
  });

  it('能算出解冻时刻就带上（11 号票的冻结窗口靠它）', () => {
    const events = run([
      JSON.stringify({
        type: 'turn.failed',
        error: { message: 'You\'ve hit your usage limit. {"resets_at":1785903999}' },
      }),
    ]);
    const quota = events.find((e) => e.kind === 'rate_limit');
    assert.equal(quota?.kind, 'rate_limit');
    if (quota?.kind !== 'rate_limit') return;
    assert.equal(quota.resetAtEpochSec, 1785903999);
  });
});

describe('Codex 归一化：版本漂移是可见的', () => {
  it('未知事件类型落 unrecognized 并保留原文，不静默丢弃', () => {
    const events = run(['{"type":"brand_new_event_from_the_future","x":1}']);
    assert.equal(events[0]?.kind, 'unrecognized');
    if (events[0]?.kind !== 'unrecognized') return;
    assert.match(events[0].raw, /brand_new_event_from_the_future/);
  });

  it('未知条目类型也落 unrecognized（Codex 每个版本都在加条目类型）', () => {
    const events = run(['{"type":"item.completed","item":{"id":"i1","type":"holographic_render"}}']);
    assert.equal(events[0]?.kind, 'unrecognized');
  });

  it('非 JSON 行（升级提示一类）不炸整条流', () => {
    const events = run(['Reading prompt from stdin...']);
    assert.equal(events[0]?.kind, 'unrecognized');
  });

  it('空行忽略', () => {
    assert.deepEqual(run(['', '   ']), []);
  });
});
