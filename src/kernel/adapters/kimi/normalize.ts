import fs from 'node:fs';
import path from 'node:path';
import type { NormalizedEvent } from '../types.js';

/**
 * Kimi Code CLI `kimi -p --output-format stream-json` 的归一化（SPEC §2 约束 3；14 号票）。
 *
 * ## 这份映射来自实测，不来自文档
 *
 * 权威依据是 13 号票实测报告 `wayfinder/research/kimi-jsonl-schema.md`（0.29.2），
 * 并经 14 号票前置实测 P2 在 0.31.1 上逐项复核**无漂移**（`.scratch/v1/probes/p2/`）。
 * stdout 的 stream-json 是一个"极简投影"，**只有 4 类行**（外加实验引擎首行
 * `system.version`）：
 *
 * ```
 * {"role":"assistant","content":"…"}                                  ← 纯文本一步
 * {"role":"assistant","tool_calls":[…]}（可同时带 content）            ← 调工具一步
 * {"role":"tool","tool_call_id":"…","content":"…"}                     ← 每个工具返回一条
 * {"role":"meta","type":"turn.step.retrying",…}                        ← LLM 请求失败将重试
 * {"role":"meta","type":"session.resume_hint","session_id":"…",…}      ← **正常结束的最后一行**
 * ```
 *
 * 四处与 Claude/Codex 的差别直接决定了这份实现的形状：
 *
 * 1. **stdout 上没有回合边界、没有用量、没有错误行**（错误只走 stderr）。回合跑没跑完的
 *    唯一 stdout 信号是末行 `session.resume_hint` 的**有无**——进程被 SIGTERM 时 stdout
 *    截断在最后一条完成的 tool 行，没有它。所以 `session.resume_hint` 同时承担
 *    session 事件与 turn_end 两个角色（报告 §9.1 同款映射）。
 * 2. **工具成败在 stdout 上被丢掉了**：`tool` 行的 `content` 是渲染后的人类可读文本，
 *    没有 `isError` 位（存档 wire.jsonl 里有，但那是增强通道，见文件尾）。
 *    {@link NormalizedEvent} 的 tool_result 要求布尔值，这里如实填 `false` 并在预览里
 *    保留原文——**不许用文本正则猜成败**：`"does not exist."` 这类文案会随版本变，
 *    猜错了比"不知道"更糟（报告 §9.3 风险 1）。
 * 3. **`function.arguments` 是转义后的 JSON 字符串**（OpenAI 兼容格式），必须二次
 *    `JSON.parse`，且要容忍解析失败（模型可能吐出非法 JSON）——失败时保留原串。
 * 4. **`status_code` 是可选字段**：连接层错误没有 HTTP 状态，`JSON.stringify` 会把
 *    `undefined` 键整个丢掉。限流判据必须把"没有 status_code"当正常形态处理。
 *
 * ## 为什么是"工厂 + 闭包"而不是纯函数
 *
 * `session.resume_hint` 产出的 turn_end 要带**本回合最终文本**，而最终文本在若干行
 * 之前的 `assistant` 行里；turn_end 还要带 session id。这些都是一段会话内的状态，
 * 所以与 Codex 同款：每段会话一个实例，状态不跨会话泄漏。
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
 * 会触发 CLI 内部退避重试的 HTTP 状态集。
 *
 * 照抄 kimi.exe 内嵌的重试判据（`packages/agent-core/src/loop/retry.ts`：
 * `[408, 409, 429, 500, 502, 503, 504, 529]`）。出现在 `turn.step.retrying` 里的
 * `status_code` 落在这个集合时归一化成 rate_limit 事件——SPEC §2 约束 2 要的
 * "可编程感知"信号，Kimi 侧就是这一条（报告 §4.7）。
 */
const RETRY_STATUS_CODES = new Set([408, 409, 429, 500, 502, 503, 504, 529]);

/**
 * 额度耗尽的第二种形态：403 + "usage limit" 文案。
 *
 * 2026-07-31 偶得实测（13 号报告记录在案）：额度耗尽时 provider 回的是 403 而不是
 * 429，凭据是错误文案里的 usage limit 字样。**这是两家共通的脆弱点**：厂商换文案
 * 就会失效。所以设计成失败即降级——匹配不上就退回普通的 notice，不会崩、也不会
 * 误判成冻结。真出现漂移时，事件日志里会看到"回合反复失败但从未冻结"。
 */
const USAGE_LIMIT_PATTERN = /usage limit/i;

export interface KimiNormalizerOptions {
  /**
   * 本回合已跑了多久。
   *
   * Kimi 的 stdout 没有任何时间戳与时长（报告 §3.1"没有的东西"），而
   * {@link NormalizedEvent} 的 turn_end 有这个字段。适配器自己是起进程的人，
   * 由它注入，而不是在这里留空。
   */
  turnDurationMs?: () => number | null;
  /**
   * 见到**回合终结行**（`session.resume_hint`）时回调。
   *
   * 存在的理由与 Codex 的 onTurnTerminal 同款：适配器要靠"有没有见过终结事件"
   * 判断进程退出是正常收尾还是中途没了，而这个判据**不能靠归一化事件的 kind
   * 反推**——`rate_limit` 来自回合中途的 retrying 行，不是终结。
   */
  onTurnTerminal?: (ok: boolean) => void;
}

export type KimiNormalizer = (line: string) => NormalizedEvent[];

/** 建一个绑定到某段会话的归一化器。一段会话一个实例。 */
export function createKimiNormalizer(options: KimiNormalizerOptions = {}): KimiNormalizer {
  /** 本会话的 session id（turn_end 要带上，供上层持久化后 resume）。 */
  let sessionId: string | null = null;
  /** 本回合见过的最后一条助手文本——resume_hint 不带最终文本，只能这样攒。 */
  let lastText: string | null = null;

  return (line: string): NormalizedEvent[] => {
    const trimmed = line.trim();
    if (trimmed.length === 0) return [];

    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      // 真 CLI 会往 stdout 混非结构化输出。不能因此崩掉整条流。
      return [{ kind: 'unrecognized', raw: trimmed }];
    }

    const record = asRecord(parsed);
    if (record === null) return [{ kind: 'unrecognized', raw: trimmed }];

    switch (record.role) {
      case 'assistant': {
        const events: NormalizedEvent[] = [];
        const content = asString(record.content);
        if (content !== null && content.length > 0) {
          lastText = content;
          events.push({ kind: 'text', text: truncate(content, TEXT_LIMIT), parentToolUseId: null });
        }
        // tool_calls 是 OpenAI 兼容格式：[{type:"function", id, function:{name, arguments}}]
        const toolCalls = Array.isArray(record.tool_calls) ? record.tool_calls : [];
        for (const call of toolCalls) {
          const entry = asRecord(call);
          const fn = asRecord(entry?.function);
          const id = asString(entry?.id);
          const name = asString(fn?.name);
          if (entry === null || id === null || name === null) {
            // 半个工具调用：保留原文进日志，别静默吞掉（SPEC §2 约束 6）
            events.push({ kind: 'unrecognized', raw: trimmed });
            continue;
          }
          events.push({
            kind: 'tool_use',
            toolUseId: id,
            name,
            input: parseToolArguments(fn?.arguments),
            parentToolUseId: null,
          });
        }
        if (events.length === 0) return [{ kind: 'unrecognized', raw: trimmed }];
        return events;
      }
      case 'tool': {
        const toolCallId = asString(record.tool_call_id);
        const content = asString(record.content) ?? '';
        if (toolCallId === null) return [{ kind: 'unrecognized', raw: trimmed }];
        return [
          {
            kind: 'tool_result',
            toolUseId: toolCallId,
            // stdout 上没有成败位（见文件头第 2 条）。如实填 false、保留原文，
            // 不许拿文案猜。存档增强（enrichFromArchive）是补上 isError 的预留通道。
            isError: false,
            preview: truncate(content, TOOL_RESULT_PREVIEW_LIMIT),
            parentToolUseId: null,
          },
        ];
      }
      case 'meta': {
        switch (record.type) {
          case 'session.resume_hint': {
            const id = asString(record.session_id);
            if (id === null) return [{ kind: 'unrecognized', raw: trimmed }];
            sessionId = id;
            // 这一行是**回合终结行**：正常结束时 stdout 的最后一行（报告 §3.2(h)：
            // 被 SIGTERM 时没有它）。session 与 turn_end 两个事件都由它产出（§9.1）。
            options.onTurnTerminal?.(true);
            return [
              {
                kind: 'session',
                sessionId: id,
                // 以下四项 Kimi 的 stdout 一概不给。如实报，不编。
                model: null,
                cwd: null,
                tools: [],
                mcpServers: [],
              },
              {
                kind: 'turn_end',
                ok: true,
                text: lastText !== null ? truncate(lastText, TEXT_LIMIT) : null,
                sessionId,
                // Kimi 的 stdout 没有用量与成本（只在存档里）。编一个比留空更糟。
                costUsd: null,
                durationMs: options.turnDurationMs?.() ?? null,
                // Kimi 没有"一次 run 里的模型回合数"这个概念，如实留空
                numTurns: null,
                reason: 'completed',
              },
            ];
          }
          case 'turn.step.retrying': {
            return [normalizeRetrying(trimmed, record)];
          }
          case 'system.version': {
            // 仅实验引擎（KIMI_CODE_EXPERIMENTAL_FLAG）的首行。当作带外提示记下来，
            // 版本升级时它就是"事件流里出现了没见过的形状"之外的另一条对照线索。
            const version = asString(record.version) ?? '未知';
            return [
              {
                kind: 'notice',
                severity: 'info',
                code: 'system.version',
                text: `kimi-code 实验引擎版本 ${version}`,
              },
            ];
          }
          default:
            return [{ kind: 'unrecognized', raw: trimmed }];
        }
      }
      default:
        return [{ kind: 'unrecognized', raw: trimmed }];
    }
  };
}

/** `function.arguments` 是 JSON 字符串；解析失败时保留原串，不丢。 */
function parseToolArguments(raw: unknown): Record<string, unknown> {
  const text = asString(raw);
  if (text === null) return {};
  try {
    const parsed: unknown = JSON.parse(text);
    return asRecord(parsed) ?? { arguments: text };
  } catch {
    // 模型吐出了非法 JSON（实测会发生）。原串留下，排错时还能看到。
    return { arguments: text };
  }
}

/**
 * `turn.step.retrying` 的归一化（限流双判据，设计文档 §二·2）。
 *
 * 三种结局：
 * - `status_code` 在重试集内（含 429）→ **rate_limit**。注意 `exhausted: false`：
 *   这一行的含义是 CLI **正在自己退避重试**（默认 10 次、约 2.5 分钟耗尽），
 *   不是"额度已经没了"。它是回合还活着的心跳——看门狗据此不该判卡死
 *   （单步超时阈值必须大于退避总时长，报告 §10.1·5）。
 * - 403 + "usage limit" 文案 → **rate_limit 且 `exhausted: true`**：这是实测到的
 *   额度耗尽形态，该停派了。
 * - 其余（连接层错误没有 status_code 等）→ notice。它不是额度信号，
 *   但"provider 在重试"这件事值得进日志，且同样起心跳作用。
 */
function normalizeRetrying(raw: string, record: Record<string, unknown>): NormalizedEvent {
  const statusCode = asNumber(record.status_code);
  const errorName = asString(record.error_name) ?? '未知错误';
  const errorMessage = asString(record.error_message) ?? '';
  const delayMs = asNumber(record.delay_ms);
  const failedAttempt = asNumber(record.failed_attempt);
  const maxAttempts = asNumber(record.max_attempts);
  const attemptText =
    failedAttempt !== null && maxAttempts !== null ? `第 ${failedAttempt}/${maxAttempts} 次尝试` : '重试中';

  if (statusCode === 403 && USAGE_LIMIT_PATTERN.test(errorMessage)) {
    return {
      kind: 'rate_limit',
      reason: 'usage_limit',
      resetAtEpochSec: null,
      retryAfterMs: delayMs !== null ? Math.round(delayMs) : null,
      // 403 + usage limit 是实测到的**耗尽**形态（设计文档 §二·2）：该停派。
      exhausted: true,
      // Kimi 的 stdout 没有任何结构化额度字段，如实报 null——11 号票据此知道
      // 这一家只能按事件判定，不要去读窗口类型。
      quota: null,
      detail: truncate(`${errorName}: ${errorMessage}（${attemptText}）`, 500),
    };
  }

  if (statusCode !== null && RETRY_STATUS_CODES.has(statusCode)) {
    return {
      kind: 'rate_limit',
      reason: statusCode === 429 ? 'rate_limit' : `http_${statusCode}`,
      resetAtEpochSec: null,
      retryAfterMs: delayMs !== null ? Math.round(delayMs) : null,
      // CLI 正在自己退避重试，还没耗尽——这是一次可重试的退避，不是停派信号。
      exhausted: false,
      quota: null,
      detail: truncate(`${errorName}: ${errorMessage}（${attemptText}，HTTP ${statusCode}）`, 500),
    };
  }

  return {
    kind: 'notice',
    severity: 'warning',
    code: 'turn.step.retrying',
    text: truncate(
      `Kimi 正在重试一次失败的模型请求：${errorName}: ${errorMessage}（${attemptText}）`,
      500,
    ),
  };
}

// ---------------------------------------------------------------------------
// wire.jsonl 存档增强（预留口，v1 不强依赖——13 号报告 §10.3 的建议）
// ---------------------------------------------------------------------------

/**
 * 从会话存档里读出来的增强信息。
 *
 * stdout 是主依据，但它是"极简投影"：没有 token 用量、没有工具成败、没有步骤边界
 * （报告 §3.1）。这些只存在于 `~/.kimi-code/sessions/<wd>/<session>/agents/main/wire.jsonl`。
 * v1 的消费方（成本核算、按 isError 自动重试）都还没落地，所以这里只做成预留口：
 * 解析实现与双协议分支是真实的、有测试钉住的，但适配器拿到结果只用于日志，
 * 不参与回合成败判定。
 */
export interface ArchiveEnrichment {
  /** 存档协议版本（`metadata.protocol_version`，实测见过 "1.4" / "1.5"）。 */
  protocolVersion: string;
  /** 本存档里闭合的步数（见过 `step.end` 的条数）。 */
  closedSteps: number;
  /** 各步 usage 的合计；一步都没有为 null。 */
  usage: {
    inputOther: number;
    output: number;
    inputCacheRead: number;
    inputCacheCreation: number;
  } | null;
}

/**
 * 读取并解析一个会话目录的 `agents/main/wire.jsonl`。
 *
 * ## 失败一律返回 null，绝不抛
 *
 * 这是增强通道，不是主依据：存档可能悬挂步（被 SIGTERM 打断时最后一个 step 没有
 * `step.end`）、可能尾部丢失（报告 §5.4）、可能协议再升级。任何一种都不能让它
 * 阻塞或打挂回合——调用方拿到 null 记一条日志就继续。
 *
 * ## 按 `metadata.protocol_version` 双分支，不写死
 *
 * 文件首行恒为 `{"type":"metadata","protocol_version":"1.4"|"1.5",…}`。
 * 已知的差异在别处（state.json 的 schema、1.5 用 `profile.bind` 取代 `config.update`），
 * loop 事件包装（`context.append_loop_event`）两版同形；但 1.5 是实验引擎，
 * 没做行为验证，所以 1.5 分支解析不出任何东西时同样按 null 降级，而不是硬猜。
 */
export function enrichFromArchive(sessionDir: string): ArchiveEnrichment | null {
  let content: string;
  try {
    content = fs.readFileSync(path.join(sessionDir, 'agents', 'main', 'wire.jsonl'), 'utf8');
  } catch {
    return null;
  }

  const lines = content.split('\n').filter((line) => line.trim().length > 0);
  if (lines.length === 0) return null;

  let metadata: unknown;
  try {
    metadata = JSON.parse(lines[0]!);
  } catch {
    return null;
  }
  const metaRecord = asRecord(metadata);
  const protocolVersion = asString(metaRecord?.protocol_version);
  if (metaRecord?.type !== 'metadata' || protocolVersion === null) return null;
  // 只认实测见过的两版；再升级按"不认识"降级，而不是拿旧 schema 硬套
  if (protocolVersion !== '1.4' && protocolVersion !== '1.5') return null;

  let closedSteps = 0;
  let usage: NonNullable<ArchiveEnrichment['usage']> | null = null;
  for (const line of lines.slice(1)) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      // 尾部丢失时最后一行可能是半行 JSON（报告 §5.4）。跳过，不崩。
      continue;
    }
    const record = asRecord(parsed);
    if (record?.type !== 'context.append_loop_event') continue;
    const event = asRecord(record.event);
    if (event?.type !== 'step.end') continue;
    closedSteps += 1;
    const stepUsage = asRecord(event.usage);
    if (stepUsage !== null) {
      const prev: NonNullable<ArchiveEnrichment['usage']> = usage ?? {
        inputOther: 0,
        output: 0,
        inputCacheRead: 0,
        inputCacheCreation: 0,
      };
      usage = {
        inputOther: prev.inputOther + (asNumber(stepUsage.inputOther) ?? 0),
        output: prev.output + (asNumber(stepUsage.output) ?? 0),
        inputCacheRead: prev.inputCacheRead + (asNumber(stepUsage.inputCacheRead) ?? 0),
        inputCacheCreation: prev.inputCacheCreation + (asNumber(stepUsage.inputCacheCreation) ?? 0),
      };
    }
  }

  return { protocolVersion, closedSteps, usage };
}
