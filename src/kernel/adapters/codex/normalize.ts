import type { NormalizedEvent } from '../types.js';

/**
 * Codex `codex exec --json` 的归一化（SPEC §2 约束 3）。
 *
 * ## 这份映射来自实测，不来自文档
 *
 * codex-cli 0.145.0 的事件模型与 Claude Code 完全不同：**三层顶层事件 + 条目**。
 *
 * ```
 * {"type":"thread.started","thread_id":"019fac21-…"}      ← 会话 id 在这里，字段名是 thread_id
 * {"type":"turn.started"}
 * {"type":"item.started","item":{"id":"item_1","type":"command_execution",…}}
 * {"type":"item.completed","item":{"id":"item_1",…,"exit_code":0,"status":"completed"}}
 * {"type":"item.completed","item":{"id":"item_2","type":"agent_message","text":"DONE"}}
 * {"type":"turn.completed","usage":{"input_tokens":37987,…}}
 * ```
 *
 * 失败那条路是：
 *
 * ```
 * {"type":"item.completed","item":{"id":"item_0","type":"error","message":"Model metadata …"}}
 * {"type":"error","message":"{\"type\":\"error\",\"status\":400,…}"}
 * {"type":"turn.failed","error":{"message":"…"}}
 * ```
 *
 * 三处与 Claude 的差别直接决定了这份实现的形状：
 *
 * 1. **平台错误是一条普通条目**，只有 `item.type === "error"` 说了实话。按"有文本
 *    就是助手消息"处理，GUI 上就会出现"Agent 说：Model metadata not found…"——
 *    把平台故障伪装成 Agent 发言，用户会去调提示词而不是去修模型配置。
 * 2. **回合成败的权威字段是事件名**（`turn.completed` / `turn.failed`），命令成败的
 *    权威字段是 `status` 与 `exit_code`。`aggregated_output` 里可能是一段看着像
 *    正常输出的错误串（Windows 沙箱失败就是这个形状），一律不看文案。
 * 3. **事件流里没有 cwd、没有模型名、没有 MCP server 状态、没有额度信息**。
 *    如实报 null / 空数组：编一个出来会让上层的核对逻辑拿假数据比对而永远通过。
 *
 * ## 为什么是"工厂 + 闭包"而不是纯函数
 *
 * Claude 那家一行就能定成败（`result` 行自带 result 文本），Codex 的 `turn.completed`
 * **不带最终文本**——最终文本在若干行之前的 `agent_message` 条目里。同理，
 * `item.completed` 需要知道有没有见过对应的 `item.started` 才不会在日志里留下
 * "有果无因"的工具结果。这些都是**一段会话内的状态**，所以做成一次性工厂：
 * 每段会话一个实例，实例内部的状态不跨会话泄漏，测试照样零成本。
 */

/** 工具结果可能很长（跑了个大命令）。事件日志只留摘要。 */
const TOOL_RESULT_PREVIEW_LIMIT = 2000;
const TEXT_LIMIT = 100_000;

function truncate(text: string, limit: number): string {
  return text.length <= limit ? text : `${text.slice(0, limit)}…（已截断，原长 ${text.length} 字符）`;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function asString(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}

function asNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/**
 * "动作类"条目：有开始有结束，映射成 tool_use / tool_result 这一对。
 *
 * 取自 codex.exe 0.145.0 的条目类型表（agent_message / reasoning / error 之外的全部）。
 * 表外的类型一律落 unrecognized——Codex 每个小版本都在加条目类型，
 * 静默吞掉等于把"平台看不懂新版本"这件事藏起来（SPEC §2 约束 6）。
 */
const ACTION_ITEM_TYPES = new Set([
  'command_execution',
  'mcp_tool_call',
  'file_change',
  'web_search',
  'collab_tool_call',
  'todo_list',
]);

/**
 * 额度信号的识别。
 *
 * 判据直接照抄 Codex 自己在二进制里带的那一行判断
 * （`return "429" in msg or "rate limit" in msg or "too many requests" in msg`），
 * 外加它自带的用户提示串 "You've hit your usage limit" / "Usage limit reached"。
 *
 * **这是三家里同样最脆的一处**：厂商换文案就会失效。所以设计成失败即降级——
 * 匹配不上就退回普通的 error / turn_end(ok=false)，不会崩、也不会误判成冻结。
 * 真出现漂移时，事件日志里会看到"回合反复失败但从未冻结"，那就是该更新这里。
 */
const RATE_LIMIT_PATTERN =
  /\b429\b|rate[ _-]?limit|too many requests|usage limit (reached|hit)|hit your usage limit|reached your usage limit|insufficient[_ ]quota/i;

/** 解冻时刻：Codex 在额度信息里用 `resets_at`（epoch 秒），退而求其次认 retry-after。 */
function extractResetAt(text: string): { resetAtEpochSec: number | null; retryAfterMs: number | null } {
  const resets = /"?resets?_at"?\s*[:=]\s*"?(\d{9,13})/i.exec(text);
  if (resets) {
    const raw = Number(resets[1]);
    return {
      resetAtEpochSec: raw > 1e11 ? Math.floor(raw / 1000) : raw,
      retryAfterMs: null,
    };
  }
  const retry = /retry[- _]?after"?\s*[:=]?\s*"?(\d+)/i.exec(text);
  if (retry) return { resetAtEpochSec: null, retryAfterMs: Number(retry[1]) * 1000 };
  return { resetAtEpochSec: null, retryAfterMs: null };
}

function toRateLimit(message: string): NormalizedEvent | null {
  if (!RATE_LIMIT_PATTERN.test(message)) return null;
  const { resetAtEpochSec, retryAfterMs } = extractResetAt(message);
  return {
    kind: 'rate_limit',
    reason: 'usage_limit_reached',
    resetAtEpochSec,
    retryAfterMs,
    // Codex 在流里报出额度错误时，它自己的退避重试已经跑完了——再派单只会再撞一次。
    // 因此一律按"已耗尽"处理（停派），而不是当成一次可重试的退避。
    exhausted: true,
    // Codex 的 --json 流里没有任何结构化额度字段（本条是从错误文案正则匹配出来的），
    // 如实报 null。11 号票据此知道这一家只能退到探测模式，不要去读窗口类型。
    quota: null,
    detail: truncate(message, 500),
  };
}

/** 一条动作条目的入参摘要：不同条目类型的载荷字段完全不同，挑有语义的那几个。 */
function actionInput(item: Record<string, unknown>): Record<string, unknown> {
  const input: Record<string, unknown> = {};
  for (const key of ['command', 'server', 'tool', 'query', 'path', 'changes', 'items', 'arguments']) {
    if (item[key] !== undefined) input[key] = item[key];
  }
  return input;
}

/**
 * 一条动作条目算不算失败。
 *
 * **只认 `status` 与 `exit_code` 这两个权威字段。** 实测里 Windows 沙箱起不来时，
 * `aggregated_output` 是 `execution error: Io(Custom { … })` 这样一段看着像
 * 正常输出的文本——按文案判会漏判。
 */
function actionFailed(item: Record<string, unknown>): boolean {
  const status = asString(item.status);
  if (status === 'failed' || status === 'errored') return true;
  const exitCode = asNumber(item.exit_code);
  return exitCode !== null && exitCode !== 0;
}

function actionPreview(item: Record<string, unknown>): string {
  const output = asString(item.aggregated_output);
  if (output !== null) return truncate(output, TOOL_RESULT_PREVIEW_LIMIT);
  const result = item.result ?? item.changes ?? item.items ?? item.status;
  return truncate(result === undefined ? '' : JSON.stringify(result), TOOL_RESULT_PREVIEW_LIMIT);
}

export interface CodexNormalizerOptions {
  /**
   * 本回合已跑了多久。
   *
   * Codex 的 `turn.completed` 只给 token 用量，不给时长——而 {@link NormalizedEvent}
   * 的 turn_end 有这个字段。适配器自己是知道的（它就是那个起进程的人），
   * 所以由它注入，而不是在这里留空。
   *
   * 刻意**没有** numTurns：Claude 的 `num_turns` 是"一次 run 里的模型回合数"，
   * Codex 没有对应物。拿"这个会话对象跑过几个进程"去填同一个字段，会让同名字段
   * 跨厂商不同义（而且休眠唤醒后还会归零），比留 null 更糟。
   */
  turnDurationMs?: () => number | null;
  /**
   * 见到**回合终结行**（`turn.completed` / `turn.failed`）时回调。
   *
   * 存在的理由：适配器要靠"有没有见过终结事件"判断进程退出是正常收尾还是崩了，
   * 而这个判据**不能靠归一化事件的 kind 反推**——`turn.failed` 命中额度时产出的是
   * `rate_limit`，可 `rate_limit` 也可能来自回合**中途**的一条错误行。把中途的
   * rate_limit 当成终结，之后进程真崩了就会被当成"正常结束"，`exited` 永不兑现，
   * 监督者从此不知道这个 Agent 已经没了。
   */
  onTurnTerminal?: (ok: boolean) => void;
}

export type CodexNormalizer = (line: string) => NormalizedEvent[];

/**
 * 建一个绑定到某段会话的归一化器。一段会话一个实例。
 */
export function createCodexNormalizer(options: CodexNormalizerOptions = {}): CodexNormalizer {
  /** 本会话的 thread id（turn_end 要带上，供上层持久化后 resume）。 */
  let threadId: string | null = null;
  /** 本回合见过的最后一条助手文本——`turn.completed` 不带最终文本，只能这样攒。 */
  let lastText: string | null = null;
  /** 见过 item.started 的条目 id，用来判断 completed 要不要补一条 tool_use。 */
  const startedItems = new Set<string>();

  const turnEnd = (ok: boolean, reason: string, text: string | null): NormalizedEvent => ({
    kind: 'turn_end',
    ok,
    text,
    sessionId: threadId,
    // Codex 只报 token 数，不报金额。编一个换算出来比留空更糟。
    costUsd: null,
    durationMs: options.turnDurationMs?.() ?? null,
    // Codex 没有"一次 run 里的模型回合数"这个概念，如实留空（见 CodexNormalizerOptions）
    numTurns: null,
    reason,
  });

  const normalizeItem = (envelope: string, item: Record<string, unknown>, phase: string): NormalizedEvent[] => {
    const id = asString(item.id) ?? '';
    const type = asString(item.type);

    switch (type) {
      case 'agent_message': {
        if (phase !== 'item.completed') return [];
        const text = asString(item.text) ?? '';
        if (text.length === 0) return [];
        lastText = text;
        return [{ kind: 'text', text: truncate(text, TEXT_LIMIT), parentToolUseId: null }];
      }
      case 'reasoning': {
        if (phase !== 'item.completed') return [];
        const text = asString(item.text) ?? asString(item.summary) ?? '';
        if (text.length === 0) return [];
        return [{ kind: 'thinking', text: truncate(text, TEXT_LIMIT), parentToolUseId: null }];
      }
      case 'error': {
        // 平台故障伪装成条目的那一条（见文件头注释）。先看是不是额度问题。
        const message = asString(item.message) ?? asString(item.text) ?? envelope;
        const quota = toRateLimit(message);
        if (quota) return [quota];
        return [{ kind: 'error', message: truncate(message, 2000), detail: 'codex_error_item' }];
      }
      default:
        break;
    }

    if (type === null || !ACTION_ITEM_TYPES.has(type)) {
      // 认不得的条目类型：保留原文进日志，别静默吞掉（SPEC §2 约束 6）
      return [{ kind: 'unrecognized', raw: envelope }];
    }

    if (phase === 'item.started') {
      startedItems.add(id);
      return [{ kind: 'tool_use', toolUseId: id, name: type, input: actionInput(item), parentToolUseId: null }];
    }
    if (phase !== 'item.completed') {
      // item.updated 是同一条目的中途刷新。再产一条事件会让一次命令在时间流上
      // 刷出好几行，且没有任何增量语义。
      return [];
    }

    const events: NormalizedEvent[] = [];
    if (!startedItems.has(id)) {
      // 有果无因的工具结果在事件日志里没法读。补一条调用，代价只是多一行。
      events.push({ kind: 'tool_use', toolUseId: id, name: type, input: actionInput(item), parentToolUseId: null });
    }
    startedItems.delete(id);
    events.push({
      kind: 'tool_result',
      toolUseId: id,
      isError: actionFailed(item),
      preview: actionPreview(item),
      parentToolUseId: null,
    });
    return events;
  };

  return (line: string): NormalizedEvent[] => {
    const trimmed = line.trim();
    if (trimmed.length === 0) return [];

    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      // 真 CLI 会往 stdout 混非结构化输出（"Reading prompt from stdin..." 之类）。
      // 不能因此崩掉整条流。
      return [{ kind: 'unrecognized', raw: trimmed }];
    }

    const record = asRecord(parsed);
    if (record === null) return [{ kind: 'unrecognized', raw: trimmed }];

    switch (record.type) {
      case 'thread.started': {
        const id = asString(record.thread_id);
        if (id === null) return [{ kind: 'unrecognized', raw: trimmed }];
        threadId = id;
        return [
          {
            kind: 'session',
            sessionId: id,
            // 以下四项 Codex 的事件流一概不给。如实报，不编。
            model: null,
            cwd: null,
            tools: [],
            mcpServers: [],
          },
        ];
      }
      case 'turn.started':
        lastText = null;
        return [];
      case 'turn.completed':
        options.onTurnTerminal?.(true);
        return [turnEnd(true, 'completed', lastText)];
      case 'turn.failed': {
        // 无论下面产出的是 turn_end 还是 rate_limit，**这一行都是回合终结行**。
        // 适配器靠这个回调判"进程退出是收尾还是崩了"，不能靠事件 kind 反推。
        options.onTurnTerminal?.(false);
        const message =
          asString(asRecord(record.error)?.message) ?? asString(record.message) ?? '(Codex 未给出失败原因)';
        const quota = toRateLimit(message);
        // 额度耗尽优先：它是一等故障态，上层要据此冻结整个厂商池（SPEC §2 约束 2），
        // 而不是当成"这个 Agent 这一轮没干成"。
        return quota ? [quota] : [turnEnd(false, 'failed', truncate(message, TEXT_LIMIT))];
      }
      case 'item.started':
      case 'item.updated':
      case 'item.completed': {
        const item = asRecord(record.item);
        if (item === null) return [{ kind: 'unrecognized', raw: trimmed }];
        return normalizeItem(trimmed, item, String(record.type));
      }
      case 'error': {
        const message = asString(record.message) ?? trimmed;
        const quota = toRateLimit(message);
        if (quota) return [quota];
        return [{ kind: 'error', message: truncate(message, 2000), detail: 'codex_stream_error' }];
      }
      default:
        return [{ kind: 'unrecognized', raw: trimmed }];
    }
  };
}
