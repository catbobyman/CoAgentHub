import type { NormalizedEvent, ParentToolUseId, RateLimitQuota } from '../types.js';

/**
 * Claude Code `--output-format stream-json` 的归一化（SPEC §2 约束 3）。
 *
 * **这是一个纯函数**：一行 NDJSON 进，零到多条厂商中立事件出，不碰进程、不碰数据库。
 * 这样做的直接好处是它可以被密集测试而完全不烧订阅额度（SPEC §2 约束 2：额度是
 * 一等故障态，不该花在测试上）。12/14 号票请照此形态实现自家的 normalize。
 *
 * 兼容策略：认得的映射，认不得的一律落 `unrecognized` 并保留原文，绝不静默丢弃——
 * CLI 升级加新事件类型是必然的（SPEC §2 约束 6），我们需要在日志里看见它。
 */

/** 工具结果可能有几十 MB（读了个大文件）。事件日志只留摘要，全文在 CLI 自己的转录里。 */
const TOOL_RESULT_PREVIEW_LIMIT = 2000;
/** 文本块同理设个上限，防单条事件把 JSONB 撑爆。 */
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

/** 把 tool_result 的 content 收敛成一段文本：它可能是字符串，也可能是内容块数组。 */
function flattenToolResultContent(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((block) => {
        const record = asRecord(block);
        if (!record) return typeof block === 'string' ? block : '';
        return asString(record.text) ?? '';
      })
      .filter((s) => s.length > 0)
      .join('\n');
  }
  return content === undefined || content === null ? '' : JSON.stringify(content);
}

/**
 * 订阅额度耗尽的识别。
 *
 * Claude Code 在订阅额度打满时最终结果文本形如 `Claude AI usage limit reached|1900000000`，
 * 竖线后是解冻时刻的 epoch 秒——这正是 11 号票"记录重置时间"要的数据。
 *
 * 这是**按文案匹配**，因此是三家里最脆的一处：CLI 换文案就会失效。所以设计成
 * 失败即降级——匹配不上就退回普通的 turn_end(ok=false)，不会崩、也不会误判成冻结。
 * 真出现漂移时，事件日志里会看到"回合失败但从未冻结"，那就是该更新这里的信号。
 */
const USAGE_LIMIT_PATTERN = /usage limit reached(?:\s*\|\s*(\d{9,13}))?/i;

function detectExhaustedQuota(text: string | null): NormalizedEvent | null {
  if (!text) return null;
  const match = USAGE_LIMIT_PATTERN.exec(text);
  if (!match) return null;
  const rawEpoch = match[1] === undefined ? null : Number(match[1]);
  // CLI 有时给毫秒有时给秒，按位数判定，统一收敛成秒
  const resetAtEpochSec =
    rawEpoch === null ? null : rawEpoch > 1e11 ? Math.floor(rawEpoch / 1000) : rawEpoch;
  return {
    kind: 'rate_limit',
    reason: 'usage_limit_reached',
    resetAtEpochSec,
    retryAfterMs: null,
    exhausted: true,
    // 按文案匹配的路径拿不到结构化快照，如实写 null（别编造）
    quota: null,
    detail: truncate(text, 500),
  };
}

/**
 * 「这类事件我们认得，但内容读不出来」的哨兵分类。
 *
 * 平台合成的值，不是厂商给的。存在的理由是它可被精确断言：真 CLI 的用例只要
 * 断言"没有任何 rate_limit 事件的 reason 是它"，就能在字段漂移的第一时间报警，
 * 而不必去猜 detail 文案。用 `exhausted` 或 `quota === null` 代替是不行的——
 * 额度耗尽那条按文案匹配的路径（{@link detectExhaustedQuota}）本来就没有 quota，
 * 拿它当漂移信号会在**真的额度耗尽时**误报，而那正是最不该误报的时刻。
 */
export const RATE_LIMIT_UNPARSED = 'rate_limit_event_unparsed';

/**
 * 可编程的额度事件（SPEC §2 约束 2 说的那一个；11 号票整张票建立在解析它之上）。
 *
 * 真实原始行（2.1.220，**已登录**状态下每回合播报一次）：
 *
 * ```json
 * {"type":"rate_limit_event","rate_limit_info":{"status":"allowed","resetsAt":1785316800,
 *  "rateLimitType":"five_hour","overageStatus":"rejected",
 *  "overageDisabledReason":"out_of_credits","isUsingOverage":false},"uuid":"…","session_id":"…"}
 * ```
 *
 * 两处容易想当然、而想错了后果很重的地方：
 *
 * 1. **外层类型是 `rate_limit_event`，内层字段在 `rate_limit_info` 里**，两者名字不同。
 *    按 `type:"rate_limit"` 去匹配是匹配不上的。
 * 2. **它绝大多数时候是"一切正常"的播报**（`status: "allowed"`）。把本事件一律当成
 *    "耗尽了"会让平台在额度充足时集体停派。该不该停派只看 `status === "rejected"`。
 *
 * 未登录时这一行压根不出现——这正是"未登录状态下的真实验证具有误导性"的实例。
 */
function normalizeRateLimitEvent(record: Record<string, unknown>): NormalizedEvent[] {
  const info = asRecord(record.rate_limit_info);
  if (info === null) {
    // 认得这类事件、但读不出内容。仍然产出 rate_limit（而不是 unrecognized）：
    // 落成 unrecognized 会让 11 号票以为"这家没有额度事件"，而事实是字段漂移了。
    return [
      {
        kind: 'rate_limit',
        reason: RATE_LIMIT_UNPARSED,
        resetAtEpochSec: null,
        retryAfterMs: null,
        exhausted: false,
        detail: `额度事件缺少 rate_limit_info 字段（CLI 可能已改字段名）：${truncate(JSON.stringify(record), 500)}`,
        quota: null,
      },
    ];
  }

  const status = asString(info.status);
  const windowType = asString(info.rateLimitType);
  const quota: RateLimitQuota = {
    windowType,
    status,
    overageStatus: asString(info.overageStatus),
    overageDisabledReason: asString(info.overageDisabledReason),
    usingOverage: typeof info.isUsingOverage === 'boolean' ? info.isUsingOverage : null,
  };

  return [
    {
      kind: 'rate_limit',
      // 分类取窗口类型：11 号票是按"哪个窗口打满了"决定冻多久的
      reason: windowType ?? 'rate_limit',
      resetAtEpochSec: asNumber(info.resetsAt),
      retryAfterMs: null,
      // 只有明确被拒才算耗尽。allowed / allowed_warning 都还能派。
      exhausted: status === 'rejected',
      detail:
        `额度窗口 ${windowType ?? '未知'}：${status ?? '未知'}` +
        `；超额包 ${quota.overageStatus ?? '未知'}` +
        (quota.overageDisabledReason ? `（${quota.overageDisabledReason}）` : ''),
      quota,
    },
  ];
}

/**
 * `system/notification`：CLI 的带外提示。
 *
 * 真实原始行（2.1.220）：
 *
 * ```json
 * {"type":"system","subtype":"notification","key":"stop-hook-error",
 *  "text":"Stop hook error occurred · ctrl+o to see","priority":"immediate","uuid":"…","session_id":"…"}
 * ```
 *
 * 严重度按 `key` 上的关键词判定，判不出就退到 info。**故意做成"宁可低报"**：
 * 把升级提醒误报成 error 会让人对错误事件脱敏，而真正的错误（hook 失败）
 * 本来就带着 error/fail 字样。
 */
const NOTICE_ERROR_PATTERN = /error|fail|denied|expired/i;
const NOTICE_WARNING_PATTERN = /warn|deprecat|limit/i;

function normalizeNotification(record: Record<string, unknown>, raw: string): NormalizedEvent[] {
  const text = asString(record.text);
  if (text === null) return [{ kind: 'unrecognized', raw }];
  const code = asString(record.key);
  const probe = code ?? text;
  const severity = NOTICE_ERROR_PATTERN.test(probe)
    ? 'error'
    : NOTICE_WARNING_PATTERN.test(probe)
      ? 'warning'
      : 'info';
  return [{ kind: 'notice', severity, code, text: truncate(text, 2000) }];
}

function normalizeMessageContent(
  content: unknown,
  parentToolUseId: ParentToolUseId,
): NormalizedEvent[] {
  if (!Array.isArray(content)) return [];
  const events: NormalizedEvent[] = [];

  for (const block of content) {
    const record = asRecord(block);
    if (!record) continue;

    switch (record.type) {
      case 'text': {
        const text = asString(record.text);
        if (text !== null && text.length > 0) {
          events.push({ kind: 'text', text: truncate(text, TEXT_LIMIT), parentToolUseId });
        }
        break;
      }
      case 'thinking': {
        const text = asString(record.thinking) ?? asString(record.text);
        if (text !== null && text.length > 0) {
          events.push({ kind: 'thinking', text: truncate(text, TEXT_LIMIT), parentToolUseId });
        }
        break;
      }
      case 'tool_use': {
        events.push({
          kind: 'tool_use',
          toolUseId: asString(record.id) ?? '',
          name: asString(record.name) ?? '(未知工具)',
          input: asRecord(record.input) ?? {},
          parentToolUseId,
        });
        break;
      }
      case 'tool_result': {
        events.push({
          kind: 'tool_result',
          toolUseId: asString(record.tool_use_id) ?? '',
          isError: record.is_error === true,
          preview: truncate(flattenToolResultContent(record.content), TOOL_RESULT_PREVIEW_LIMIT),
          parentToolUseId,
        });
        break;
      }
      default:
        // 图片、文档等非文本块对协作语义没有增量信息，忽略而不是当作未识别行——
        // 未识别应当保留给"整行都看不懂"的情况，否则噪声会淹没真正的版本漂移信号。
        break;
    }
  }
  return events;
}

function normalizeSystem(record: Record<string, unknown>, raw: string): NormalizedEvent[] {
  switch (record.subtype) {
    case 'init': {
      const sessionId = asString(record.session_id);
      if (sessionId === null) return [{ kind: 'unrecognized', raw }];
      // 实测：每个 MCP server 带 status（pending / connected / failed）。
      // 只统计 connected 的——把 pending/failed 也算上，会让"工具面已就绪"的
      // 判断在 MCP 其实没连上时也成立（见 adapter.ts 的注入校验）。
      const servers = Array.isArray(record.mcp_servers)
        ? record.mcp_servers
            .filter((s) => asRecord(s)?.status === 'connected')
            .map((s) => asString(asRecord(s)?.name))
            .filter((s): s is string => s !== null)
        : [];
      return [
        {
          kind: 'session',
          sessionId,
          model: asString(record.model),
          cwd: asString(record.cwd),
          tools: Array.isArray(record.tools)
            ? record.tools.filter((t): t is string => typeof t === 'string')
            : [],
          mcpServers: servers,
        },
      ];
    }
    case 'api_retry': {
      // 退避重试：还没到"停派"的程度，但 11 号票可据此提前预警。
      const reason = asString(record.error) ?? 'unknown';
      return [
        {
          kind: 'rate_limit',
          reason,
          resetAtEpochSec: null,
          retryAfterMs: asNumber(record.delayMs) ?? asNumber(record.delay_ms),
          exhausted: false,
          quota: null,
          detail: `第 ${asNumber(record.attempt) ?? 1} 次退避重试（${reason}）`,
        },
      ];
    }
    case 'notification':
      return normalizeNotification(record, raw);
    case 'thinking_tokens':
      // 思考 token 的实时计数（每几百毫秒一条，实测单回合十几条）。
      //
      // 丢弃与保留的判据是**下游有没有人要**，不是条数多少：这条计数没有任何
      // 消费者（成本已由 result 行的 total_cost_usd 给出），而 rate_limit_event
      // 虽然同样每回合都来，却是 11 号票冻结判定与解冻时刻的唯一来源，必须留。
      //
      // 顺带一个更要紧的理由：它会稀释 `unrecognized` 的信号价值——那一族事件
      // 存在的意义是"CLI 升级了、该改适配器了"的早期预警（SPEC §2 约束 6），
      // 混进几十条例行计数之后就没人会去看了。
      return [];
    default:
      return [{ kind: 'unrecognized', raw }];
  }
}

function normalizeResult(record: Record<string, unknown>): NormalizedEvent[] {
  const text = asString(record.result);
  const isError = record.is_error === true;

  // 额度耗尽优先于普通失败：它是一等故障态，上层要据此冻结整个厂商池，
  // 而不是当成"这个 Agent 这一轮没干成"。
  if (isError) {
    const quota = detectExhaustedQuota(text);
    if (quota) return [quota];
  }

  return [
    {
      kind: 'turn_end',
      ok: !isError,
      text,
      sessionId: asString(record.session_id),
      costUsd: asNumber(record.total_cost_usd),
      durationMs: asNumber(record.duration_ms),
      numTurns: asNumber(record.num_turns),
      // 实测（2.1.220）：认证失败那一行 is_error=true 但 subtype 仍是 "success"，
      // 只有 terminal_reason 说了实话。所以优先取 terminal_reason，subtype 只作兜底。
      reason: asString(record.terminal_reason) ?? asString(record.subtype),
    },
  ];
}

/**
 * 平台侧错误伪装成的助手消息。
 *
 * 实测（2.1.220）：认证失败、额度问题等会以 `model: "<synthetic>"` 的助手消息形态
 * 出现，带 `is_api_error_message: true`。若按普通文本入库，GUI 时间流上就会显示
 * "Agent 说：Failed to authenticate…"——把平台故障伪装成 Agent 的发言，
 * 用户会去调提示词而不是去修登录态。所以这类消息单独归一化。
 */
function normalizeApiErrorMessage(record: Record<string, unknown>): NormalizedEvent[] {
  const content = asRecord(record.message)?.content;
  const text = Array.isArray(content)
    ? content
        .map((block) => asString(asRecord(block)?.text) ?? '')
        .filter((s) => s.length > 0)
        .join('\n')
    : '';
  const errorKind = asString(record.error);

  // 额度类错误要走 rate_limit 通道，11 号票据此冻结厂商池
  const quota = detectExhaustedQuota(text);
  if (quota) return [quota];
  if (errorKind !== null && /rate.?limit|quota|usage.?limit/i.test(errorKind)) {
    return [
      {
        kind: 'rate_limit',
        reason: errorKind,
        resetAtEpochSec: null,
        retryAfterMs: null,
        exhausted: true,
        quota: null,
        detail: truncate(text, 500),
      },
    ];
  }

  return [{ kind: 'error', message: truncate(text, 2000), detail: errorKind }];
}

/**
 * 归一化一行 stream-json 输出。
 *
 * 返回空数组表示"这行没有协作语义"（空行、token 级增量分片），
 * 返回多条表示一条助手消息里含多个内容块。
 */
export function normalizeClaudeCodeLine(line: string): NormalizedEvent[] {
  const trimmed = line.trim();
  if (trimmed.length === 0) return [];

  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    // CLI 偶尔会混入非结构化输出（告警、升级提示）。不能因此崩掉整条流。
    return [{ kind: 'unrecognized', raw: trimmed }];
  }

  const record = asRecord(parsed);
  if (record === null) return [{ kind: 'unrecognized', raw: trimmed }];

  const parentToolUseId = asString(record.parent_tool_use_id);

  switch (record.type) {
    case 'system':
      return normalizeSystem(record, trimmed);
    case 'assistant':
      // 平台错误伪装成的助手消息要先拦下来，别当成 Agent 的发言
      if (record.is_api_error_message === true) return normalizeApiErrorMessage(record);
      return normalizeMessageContent(asRecord(record.message)?.content, parentToolUseId);
    case 'user':
      return normalizeMessageContent(asRecord(record.message)?.content, parentToolUseId);
    case 'result':
      return normalizeResult(record);
    case 'rate_limit_event':
      return normalizeRateLimitEvent(record);
    case 'stream_event':
      // token 级增量（--include-partial-messages）。逐 token 写事件日志毫无意义
      // 且会把库撑爆；GUI 要打字机效果的话应当另开一条不落库的实时通道。
      return [];
    case 'control_response':
    case 'control_request':
      // 双向流式控制帧（打断、审批握手）由适配器自己消费，不进协作事件流。
      return [];
    default:
      return [{ kind: 'unrecognized', raw: trimmed }];
  }
}
