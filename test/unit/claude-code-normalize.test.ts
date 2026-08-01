import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  normalizeClaudeCodeLine,
  RATE_LIMIT_UNPARSED,
} from '../../src/kernel/adapters/claude-code/normalize.js';
import type { NormalizedEvent } from '../../src/kernel/adapters/types.js';

/**
 * Claude Code stream-json → 归一化事件（SPEC §2 约束 3）。
 *
 * 这是三家 CLI 归一化的第一块，也是整条链上唯一的纯函数——输入一行 NDJSON，
 * 输出零到多条厂商中立事件，没有任何 I/O。所以这里的用例可以密集覆盖各种
 * 真实输出形态，而不必起进程、不必烧一分钱额度。
 *
 * 样本行取自 Claude Code 2.1.x 的 `-p --output-format stream-json --verbose` 实际输出形状。
 */

function one(line: string): NormalizedEvent {
  const events = normalizeClaudeCodeLine(line);
  assert.equal(events.length, 1, `期望恰好一条归一化事件，实得 ${events.length} 条`);
  return events[0]!;
}

describe('Claude Code stream-json 归一化', () => {
  it('system/init → session 事件，带 sessionId / model / cwd', () => {
    const event = one(
      JSON.stringify({
        type: 'system',
        subtype: 'init',
        cwd: 'D:\\work\\repo',
        session_id: '2f8b1c4e-0000-4000-8000-000000000001',
        tools: ['Bash', 'Read'],
        mcp_servers: [{ name: 'coagenthub', status: 'connected' }],
        model: 'claude-opus-5',
        permissionMode: 'acceptEdits',
      }),
    );
    assert.equal(event.kind, 'session');
    assert.partialDeepStrictEqual(event, {
      kind: 'session',
      sessionId: '2f8b1c4e-0000-4000-8000-000000000001',
      model: 'claude-opus-5',
      cwd: 'D:\\work\\repo',
      tools: ['Bash', 'Read'],
      mcpServers: ['coagenthub'],
    });
  });

  it('assistant 文本消息 → text 事件', () => {
    const event = one(
      JSON.stringify({
        type: 'assistant',
        message: { role: 'assistant', content: [{ type: 'text', text: '我开始干活了' }] },
        parent_tool_use_id: null,
        session_id: 's1',
      }),
    );
    assert.deepEqual(event, { kind: 'text', text: '我开始干活了', parentToolUseId: null });
  });

  it('assistant 多内容块 → 按顺序展开成多条事件', () => {
    const events = normalizeClaudeCodeLine(
      JSON.stringify({
        type: 'assistant',
        message: {
          role: 'assistant',
          content: [
            { type: 'thinking', thinking: '先看看文件' },
            { type: 'text', text: '这就读文件' },
            { type: 'tool_use', id: 'toolu_01', name: 'Read', input: { file_path: '/a.ts' } },
          ],
        },
        parent_tool_use_id: null,
        session_id: 's1',
      }),
    );
    assert.deepEqual(
      events.map((e) => e.kind),
      ['thinking', 'text', 'tool_use'],
    );
    assert.partialDeepStrictEqual(events[2], {
      kind: 'tool_use',
      toolUseId: 'toolu_01',
      name: 'Read',
      input: { file_path: '/a.ts' },
    });
  });

  it('子代理消息带 parentToolUseId（可与主回合区分）', () => {
    const event = one(
      JSON.stringify({
        type: 'assistant',
        message: { role: 'assistant', content: [{ type: 'text', text: '子代理在说话' }] },
        parent_tool_use_id: 'toolu_parent',
        session_id: 's1',
      }),
    );
    assert.partialDeepStrictEqual(event, { kind: 'text', parentToolUseId: 'toolu_parent' });
  });

  it('user 消息里的 tool_result → tool_result 事件，长结果被截断', () => {
    const event = one(
      JSON.stringify({
        type: 'user',
        message: {
          role: 'user',
          content: [
            { type: 'tool_result', tool_use_id: 'toolu_01', content: 'x'.repeat(10_000), is_error: false },
          ],
        },
        parent_tool_use_id: null,
        session_id: 's1',
      }),
    );
    assert.equal(event.kind, 'tool_result');
    if (event.kind !== 'tool_result') return;
    assert.equal(event.toolUseId, 'toolu_01');
    assert.equal(event.isError, false);
    assert.ok(
      event.preview.length < 10_000,
      `工具结果必须截断后再进事件日志，实得 ${event.preview.length} 字符`,
    );
  });

  it('tool_result 的 content 为块数组时也能取到文本', () => {
    const event = one(
      JSON.stringify({
        type: 'user',
        message: {
          role: 'user',
          content: [
            {
              type: 'tool_result',
              tool_use_id: 'toolu_02',
              content: [{ type: 'text', text: '文件内容若干' }],
              is_error: true,
            },
          ],
        },
        session_id: 's1',
      }),
    );
    assert.partialDeepStrictEqual(event, {
      kind: 'tool_result',
      toolUseId: 'toolu_02',
      isError: true,
      preview: '文件内容若干',
    });
  });

  it('result 成功行 → turn_end(ok=true)，带成本与会话 id', () => {
    const event = one(
      JSON.stringify({
        type: 'result',
        subtype: 'success',
        is_error: false,
        duration_ms: 4200,
        num_turns: 3,
        result: '任务完成',
        session_id: 's1',
        total_cost_usd: 0.0123,
      }),
    );
    assert.deepEqual(event, {
      kind: 'turn_end',
      ok: true,
      text: '任务完成',
      sessionId: 's1',
      costUsd: 0.0123,
      durationMs: 4200,
      numTurns: 3,
      reason: 'success',
    });
  });

  it('result 失败行 → turn_end(ok=false) 而不是 error（回合结了，进程没死）', () => {
    const event = one(
      JSON.stringify({
        type: 'result',
        subtype: 'error_max_turns',
        is_error: true,
        duration_ms: 100,
        session_id: 's1',
      }),
    );
    assert.partialDeepStrictEqual(event, { kind: 'turn_end', ok: false, reason: 'error_max_turns' });
  });

  it('system/api_retry(rate_limit) → rate_limit 事件，可重试故未判定耗尽', () => {
    const event = one(
      JSON.stringify({
        type: 'system',
        subtype: 'api_retry',
        error: 'rate_limit',
        attempt: 2,
        delayMs: 8000,
        session_id: 's1',
      }),
    );
    assert.partialDeepStrictEqual(event, {
      kind: 'rate_limit',
      reason: 'rate_limit',
      retryAfterMs: 8000,
      exhausted: false,
    });
  });

  it('system/api_retry(overloaded) 同样归一化为 rate_limit，reason 保留分类', () => {
    const event = one(
      JSON.stringify({ type: 'system', subtype: 'api_retry', error: 'overloaded', attempt: 1 }),
    );
    assert.partialDeepStrictEqual(event, { kind: 'rate_limit', reason: 'overloaded', exhausted: false });
  });

  it('订阅额度耗尽（usage limit reached|<epoch>）→ rate_limit(exhausted) 且解析出解冻时刻', () => {
    // 订阅用户额度打满时 Claude Code 的最终结果就是这个形状，
    // 里头的 epoch 秒正是 11 号票"记录重置时间"所需。
    const event = one(
      JSON.stringify({
        type: 'result',
        subtype: 'error_during_execution',
        is_error: true,
        result: 'Claude AI usage limit reached|1900000000',
        session_id: 's1',
      }),
    );
    assert.partialDeepStrictEqual(event, {
      kind: 'rate_limit',
      exhausted: true,
      resetAtEpochSec: 1900000000,
    });
  });

  it('未知类型的行 → unrecognized 并原样保留（不静默吞掉新版本事件）', () => {
    const raw = JSON.stringify({ type: 'brand_new_event_from_the_future', foo: 1 });
    assert.deepEqual(one(raw), { kind: 'unrecognized', raw });
  });

  it('非 JSON 行 → unrecognized 而不是抛异常（CLI 偶尔混入非结构化输出）', () => {
    assert.deepEqual(one('这不是 JSON'), { kind: 'unrecognized', raw: '这不是 JSON' });
  });

  /**
   * 以下三条来自 Claude Code 2.1.220 的**真实输出**（本机实跑一次采集）。
   * 它们纠正了三处按文档想当然的假设，都是会静默产生错误语义的那种。
   */
  describe('真实输出采样纠正的假设', () => {
    it('result 的 subtype 可能是 "success" 而 is_error 为 true —— 成败只认 is_error', () => {
      // 实测：认证失败的那一行 subtype 仍是 "success"，terminal_reason 才说了实话。
      const event = one(
        JSON.stringify({
          is_error: true,
          num_turns: 1,
          session_id: 's1',
          total_cost_usd: 0,
          terminal_reason: 'api_error',
          subtype: 'success',
          result: 'Failed to authenticate: OAuth session expired and could not be refreshed',
          type: 'result',
          duration_ms: 701,
        }),
      );
      assert.partialDeepStrictEqual(event, { kind: 'turn_end', ok: false });
      if (event.kind !== 'turn_end') return;
      assert.equal(
        event.reason,
        'api_error',
        'reason 必须取 terminal_reason，取 subtype 会得到自相矛盾的 "success"',
      );
    });

    it('assistant 的 API 错误消息 → error 事件，不能当成 Agent 说的话', () => {
      // 实测：认证失败/额度问题会以 model="<synthetic>" 的助手消息形态出现，
      // 带 is_api_error_message:true。当成普通文本入库的话，时间流上会显示
      // "Agent 说：Failed to authenticate…"，把平台故障伪装成 Agent 发言。
      const event = one(
        JSON.stringify({
          type: 'assistant',
          message: {
            model: '<synthetic>',
            role: 'assistant',
            content: [{ type: 'text', text: 'Failed to authenticate: OAuth session expired' }],
          },
          parent_tool_use_id: null,
          session_id: 's1',
          error: 'authentication_failed',
          is_api_error_message: true,
        }),
      );
      assert.partialDeepStrictEqual(event, {
        kind: 'error',
        message: 'Failed to authenticate: OAuth session expired',
        detail: 'authentication_failed',
      });
    });

    it('assistant 的 API 错误消息若是额度类 → rate_limit 而不是普通 error', () => {
      const event = one(
        JSON.stringify({
          type: 'assistant',
          message: {
            model: '<synthetic>',
            role: 'assistant',
            content: [{ type: 'text', text: 'Claude AI usage limit reached|1900000000' }],
          },
          session_id: 's1',
          error: 'rate_limit_error',
          is_api_error_message: true,
        }),
      );
      assert.partialDeepStrictEqual(event, {
        kind: 'rate_limit',
        exhausted: true,
        resetAtEpochSec: 1900000000,
      });
    });

    /**
     * 以下两条是**已登录**（Max 订阅）状态下真跑一次采集到的原始行。
     *
     * 未登录时它们压根不出现——这正是"未登录的真实验证具有误导性"的实例：
     * 早先在未登录状态下测出的「零条 unrecognized」掩盖了这个缺口。
     */
    it('rate_limit_event → rate_limit 事件，带上 11 号票要的窗口类型/解冻时刻/超额包状态', () => {
      // 真实原始行（字段名照抄，勿凭想象改写）：外层 rate_limit_event，内层 rate_limit_info
      const event = one(
        JSON.stringify({
          type: 'rate_limit_event',
          rate_limit_info: {
            status: 'allowed',
            resetsAt: 1785316800,
            rateLimitType: 'five_hour',
            overageStatus: 'rejected',
            overageDisabledReason: 'out_of_credits',
            isUsingOverage: false,
          },
          uuid: 'b1a0f0c2-0000-4000-8000-000000000009',
          session_id: 's1',
        }),
      );
      assert.equal(event.kind, 'rate_limit');
      if (event.kind !== 'rate_limit') return;
      assert.equal(event.reason, 'five_hour');
      assert.equal(event.resetAtEpochSec, 1785316800);
      assert.equal(event.exhausted, false, 'status=allowed 说明还能派，不该当成耗尽');
      assert.deepEqual(event.quota, {
        windowType: 'five_hour',
        status: 'allowed',
        overageStatus: 'rejected',
        overageDisabledReason: 'out_of_credits',
        usingOverage: false,
      });
    });

    it('rate_limit_event 的 status=rejected → exhausted，11 号票据此冻结厂商池', () => {
      const event = one(
        JSON.stringify({
          type: 'rate_limit_event',
          rate_limit_info: {
            status: 'rejected',
            resetsAt: 1785316800,
            rateLimitType: 'seven_day',
            overageStatus: 'rejected',
            overageDisabledReason: 'out_of_credits',
            isUsingOverage: true,
          },
          session_id: 's1',
        }),
      );
      assert.partialDeepStrictEqual(event, {
        kind: 'rate_limit',
        reason: 'seven_day',
        exhausted: true,
        resetAtEpochSec: 1785316800,
      });
    });

    it('rate_limit_event 缺了 rate_limit_info → 仍不落 unrecognized，但如实报告字段缺失', () => {
      // 厂商改字段名时要能一眼看出是"这类事件我们认得、但内容读不出来"，
      // 而不是退化成一条什么都说明不了的 unrecognized。
      const event = one(JSON.stringify({ type: 'rate_limit_event', session_id: 's1' }));
      assert.partialDeepStrictEqual(event, {
        kind: 'rate_limit',
        // 哨兵分类：真 CLI 的用例据此在字段漂移的第一时间报警
        reason: RATE_LIMIT_UNPARSED,
        exhausted: false,
        resetAtEpochSec: null,
        quota: null,
      });
    });

    it('假 CLI 的 emitRateLimitEvent 播报形状与归一化期望逐字段对齐（11 号票）', () => {
      // test/helpers/fake-claude-cli.mjs 的 emitRateLimitEvent 行为开关发的就是这行——
      // 冻结/解冻集成测试整条链都建立在"假 CLI 发的"与"normalize 认的"是同一个形状上。
      // 这里照抄假 CLI 的实现逐字段钉住：任何一边改字段名，这条测试先红，
      // 而不是集成测试在超时报一句"没等到冻结"。
      const event = one(
        JSON.stringify({
          type: 'rate_limit_event',
          rate_limit_info: {
            status: 'rejected',
            resetsAt: 1900000000,
            rateLimitType: 'five_hour',
            overageStatus: 'rejected',
            overageDisabledReason: 'out_of_credits',
            isUsingOverage: false,
          },
          uuid: 'b1a0f0c2-0000-4000-8000-000000000010',
          session_id: 's1',
        }),
      );
      assert.equal(event.kind, 'rate_limit');
      if (event.kind !== 'rate_limit') return;
      assert.equal(event.exhausted, true, '假 CLI 的 rejected 播报必须被判定为耗尽，池才冻得上');
      assert.equal(event.resetAtEpochSec, 1900000000, '解冻时刻来自 resetsAt，池靠它自动解冻');
      assert.equal(event.reason, 'five_hour');
      assert.deepEqual(event.quota, {
        windowType: 'five_hour',
        status: 'rejected',
        overageStatus: 'rejected',
        overageDisabledReason: 'out_of_credits',
        usingOverage: false,
      });
    });

    it('额度耗尽（文案匹配那条路）不带 quota，且**不能**被当成字段漂移', () => {
      // 这两条路必须能分开：拿"没有 quota"当漂移信号，会在真正额度耗尽的
      // 那一刻误报——而那正是 11 号票最需要信号可信的时刻。
      const event = one(
        JSON.stringify({
          type: 'result',
          subtype: 'error_during_execution',
          is_error: true,
          result: 'Claude AI usage limit reached|1900000000',
          session_id: 's1',
        }),
      );
      assert.partialDeepStrictEqual(event, {
        kind: 'rate_limit',
        reason: 'usage_limit_reached',
        exhausted: true,
        quota: null,
      });
      assert.notEqual((event as { reason: string }).reason, RATE_LIMIT_UNPARSED);
    });

    it('system/notification(stop-hook-error) → notice(error)，不再落 unrecognized', () => {
      // 真实原始行。这条正是"Worker 的 Stop hook 出错了"的唯一可编程信号，
      // 吞掉它等于把用户全局 hooks 造成的故障藏起来。
      const event = one(
        JSON.stringify({
          type: 'system',
          subtype: 'notification',
          key: 'stop-hook-error',
          text: 'Stop hook error occurred · ctrl+o to see',
          priority: 'immediate',
          uuid: 'b1a0f0c2-0000-4000-8000-00000000000a',
          session_id: 's1',
        }),
      );
      assert.deepEqual(event, {
        kind: 'notice',
        severity: 'error',
        code: 'stop-hook-error',
        text: 'Stop hook error occurred · ctrl+o to see',
      });
    });

    it('普通 system/notification → notice(info)，不虚报成错误', () => {
      const event = one(
        JSON.stringify({
          type: 'system',
          subtype: 'notification',
          key: 'new-version-available',
          text: '有新版本可用',
          priority: 'low',
          session_id: 's1',
        }),
      );
      assert.partialDeepStrictEqual(event, { kind: 'notice', severity: 'info', code: 'new-version-available' });
    });

    it('init 的 mcp_servers 带 status，只有 connected 才算真的接上了', () => {
      // 实测：刚启动时状态是 pending，失败时是 failed。只看"名字在不在"
      // 会把"MCP 没连上"误判成"工具面已就绪"。
      const event = one(
        JSON.stringify({
          type: 'system',
          subtype: 'init',
          session_id: 's1',
          cwd: 'C:\\tmp',
          tools: [],
          mcp_servers: [
            { name: 'coagenthub', status: 'connected' },
            { name: 'playwright', status: 'failed' },
          ],
          model: 'claude-haiku-4-5-20251001',
        }),
      );
      assert.partialDeepStrictEqual(event, { kind: 'session', mcpServers: ['coagenthub'] });
    });
  });

  it('空行与纯空白行被忽略', () => {
    assert.deepEqual(normalizeClaudeCodeLine(''), []);
    assert.deepEqual(normalizeClaudeCodeLine('   \t '), []);
  });

  it('system/thinking_tokens 计数被丢弃（真实输出里每回合几十条，会淹掉未识别信号）', () => {
    assert.deepEqual(
      normalizeClaudeCodeLine(
        JSON.stringify({
          type: 'system',
          subtype: 'thinking_tokens',
          estimated_tokens: 126,
          estimated_tokens_delta: 76,
          session_id: 's1',
        }),
      ),
      [],
    );
  });

  it('stream_event 增量分片被丢弃（token 级增量不进事件日志）', () => {
    // --include-partial-messages 才会有；即便有也不该逐 token 写库。
    assert.deepEqual(
      normalizeClaudeCodeLine(JSON.stringify({ type: 'stream_event', event: { type: 'content_block_delta' } })),
      [],
    );
  });
});
