import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createKimiNormalizer, enrichFromArchive } from '../../src/kernel/adapters/kimi/normalize.js';
import type { NormalizedEvent } from '../../src/kernel/adapters/types.js';

/**
 * Kimi `kimi -p --output-format stream-json` 输出的归一化（SPEC §2 约束 3；14 号票）。
 *
 * `test/fixtures/kimi/` 下的样本是**真 CLI 实跑留档的原样拷贝**：
 *   - `s1-new-session.stdout.jsonl`：0.31.1 P2 复测 S1（`.scratch/v1/probes/p2/s1/`），
 *     assistant + 末行 resume_hint，最简单的成功回合；
 *   - `s3-sigterm-truncated.stdout.jsonl`：P2 S3，被 SIGTERM 打断的回合——
 *     assistant（带 tool_calls）+ tool，**没有 resume_hint**；
 *   - `s6-retrying-no-status-code.stdout.jsonl`：13 号报告 §3.2(g) 的 s6 实测，
 *     连接层错误的 retrying 行——`status_code` 整个键被丢掉（没有 HTTP 状态）。
 * 归一化是函数式的：行进、厂商中立事件出，不碰进程、不碰数据库，因此可以密集测试
 * 而完全不烧订阅额度。
 */

const FIXTURES = path.resolve(fileURLToPath(import.meta.url), '../../../test/fixtures/kimi');

function fixture(name: string): string[] {
  return fs
    .readFileSync(path.join(FIXTURES, name), 'utf8')
    .split('\n')
    .filter((line) => line.trim().length > 0);
}

function run(lines: string[]): NormalizedEvent[] {
  const normalize = createKimiNormalizer();
  return lines.flatMap((line) => normalize(line));
}

describe('Kimi 归一化：4 类行（实测样本驱动）', () => {
  it('assistant 纯文本 → text', () => {
    const [event] = run(['{"role":"assistant","content":"PONG"}']);
    assert.equal(event?.kind, 'text');
    if (event?.kind !== 'text') return;
    assert.equal(event.text, 'PONG');
    assert.equal(event.parentToolUseId, null);
  });

  it('assistant 带 tool_calls → tool_use；arguments 是 JSON 字符串，要二次解析', () => {
    const [event] = run([
      '{"role":"assistant","tool_calls":[{"type":"function","id":"tool_XA4Rte2qGESlb0Wo2qAzvx9L","function":{"name":"Read","arguments":"{\\"path\\":\\"input.txt\\"}"}}]}',
    ]);
    assert.equal(event?.kind, 'tool_use');
    if (event?.kind !== 'tool_use') return;
    assert.equal(event.toolUseId, 'tool_XA4Rte2qGESlb0Wo2qAzvx9L');
    assert.equal(event.name, 'Read');
    assert.deepEqual(event.input, { path: 'input.txt' }, 'arguments 必须 JSON.parse 成对象');
  });

  it('同一行既说话又调工具 → text + tool_use 都出来', () => {
    const events = run([
      '{"role":"assistant","content":"我先读一下","tool_calls":[{"type":"function","id":"tool_1","function":{"name":"Read","arguments":"{\\"path\\":\\"a.txt\\"}"}}]}',
    ]);
    assert.deepEqual(
      events.map((e) => e.kind),
      ['text', 'tool_use'],
    );
  });

  it('arguments 是非法 JSON 时保留原串，不丢（模型会吐非法 JSON）', () => {
    const [event] = run([
      '{"role":"assistant","tool_calls":[{"type":"function","id":"tool_1","function":{"name":"Write","arguments":"{broken"}}]}',
    ]);
    assert.equal(event?.kind, 'tool_use');
    if (event?.kind !== 'tool_use') return;
    assert.deepEqual(event.input, { arguments: '{broken' }, '解析失败时 input 里留的是原串');
  });

  it('tool → tool_result；stdout 没有成败位，如实填 false，不许拿文案猜', () => {
    // 实测（13 号报告 §3.2(f)）：同一次工具失败，wire.jsonl 里带 isError:true，
    // stdout 上这个位被丢掉了——按 "does not exist." 这类文案正则猜会随版本漂移
    const [event] = run([
      '{"role":"tool","tool_call_id":"tool_7H6HpMJCOcN5BleW3aykitf4","content":"\\"./missing.txt\\" does not exist."}',
    ]);
    assert.equal(event?.kind, 'tool_result');
    if (event?.kind !== 'tool_result') return;
    assert.equal(event.toolUseId, 'tool_7H6HpMJCOcN5BleW3aykitf4');
    assert.equal(event.isError, false, 'stdout 判断不了成败，诚实填 false 而不是猜');
    assert.match(event.preview, /does not exist/);
  });

  it('session.resume_hint → session + turn_end 一对，turn_end 带最后一条助手文本', () => {
    const events = run(fixture('s1-new-session.stdout.jsonl'));
    assert.deepEqual(
      events.map((e) => e.kind),
      ['text', 'session', 'turn_end'],
    );
    const session = events[1];
    assert.equal(session?.kind, 'session');
    if (session?.kind === 'session') {
      assert.match(session.sessionId, /^session_[0-9a-f-]{36}$/);
      // stdout 上没有模型、cwd、工具名单。如实报，不编
      assert.equal(session.model, null);
      assert.equal(session.cwd, null);
      assert.deepEqual(session.tools, []);
    }
    const end = events[2];
    assert.equal(end?.kind, 'turn_end');
    if (end?.kind === 'turn_end') {
      assert.equal(end.ok, true);
      assert.equal(end.text, '收到', '最终文本取本回合最后一条 assistant 行');
      assert.equal(end.reason, 'completed');
      assert.equal(end.sessionId, (session as { sessionId: string }).sessionId);
      assert.equal(end.costUsd, null, 'stdout 没有用量与成本，编一个比留空更糟');
      assert.equal(end.numTurns, null);
    }
  });

  it('SIGTERM 截断样本：assistant + tool 正常映射，绝不产出 turn_end', () => {
    const terminals: boolean[] = [];
    const normalize = createKimiNormalizer({ onTurnTerminal: (ok) => terminals.push(ok) });
    const events = fixture('s3-sigterm-truncated.stdout.jsonl').flatMap((line) => normalize(line));

    assert.deepEqual(
      events.map((e) => e.kind),
      ['text', 'tool_use', 'tool_result'],
    );
    assert.deepEqual(terminals, [], '没有 resume_hint 就没有回合终结——适配器靠这个回调判崩溃');
    const use = events.find((e) => e.kind === 'tool_use');
    if (use?.kind === 'tool_use') {
      assert.equal(use.name, 'Bash');
      assert.deepEqual(use.input, { command: "printf '1' > f01.txt && sleep 2" });
    }
  });
});

describe('Kimi 归一化：限流双判据（设计文档 §二·2）', () => {
  it('status_code 429 → rate_limit，但 exhausted=false（CLI 正在自己退避重试）', () => {
    const [event] = run([
      '{"role":"meta","type":"turn.step.retrying","failed_attempt":1,"next_attempt":2,"max_attempts":10,"delay_ms":513.5,"error_name":"APIStatusError","error_message":"Too Many Requests","status_code":429}',
    ]);
    assert.equal(event?.kind, 'rate_limit');
    if (event?.kind !== 'rate_limit') return;
    assert.equal(event.reason, 'rate_limit');
    assert.equal(event.exhausted, false, '这是一次可重试的退避（也是回合还活着的心跳），不是停派信号');
    assert.equal(event.retryAfterMs, 514, 'delay_ms 是浮点毫秒，取整');
    assert.equal(event.quota, null, 'stdout 没有结构化额度字段，如实报 null');
  });

  it('重试集内的其余状态码（408/500/529 等）同样 → rate_limit', () => {
    for (const code of [408, 409, 500, 502, 503, 504, 529]) {
      const [event] = run([
        JSON.stringify({
          role: 'meta',
          type: 'turn.step.retrying',
          failed_attempt: 1,
          max_attempts: 10,
          delay_ms: 100,
          error_name: 'APIStatusError',
          error_message: 'boom',
          status_code: code,
        }),
      ]);
      assert.equal(event?.kind, 'rate_limit', `HTTP ${code} 没认出`);
      if (event?.kind === 'rate_limit') assert.equal(event.reason, `http_${code}`);
    }
  });

  it('403 + usage limit 文案 → rate_limit 且 exhausted=true（实测到的耗尽形态）', () => {
    const [event] = run([
      '{"role":"meta","type":"turn.step.retrying","failed_attempt":1,"max_attempts":10,"delay_ms":1000,"error_name":"APIStatusError","error_message":"Forbidden: usage limit exceeded for this account","status_code":403}',
    ]);
    assert.equal(event?.kind, 'rate_limit');
    if (event?.kind !== 'rate_limit') return;
    assert.equal(event.reason, 'usage_limit');
    assert.equal(event.exhausted, true, '403 + usage limit 是额度耗尽形态，该停派');
  });

  it('403 但没有 usage limit 文案 → 不是额度信号，落 notice（不误判冻结）', () => {
    const [event] = run([
      '{"role":"meta","type":"turn.step.retrying","failed_attempt":1,"max_attempts":10,"delay_ms":1000,"error_name":"APIStatusError","error_message":"Forbidden","status_code":403}',
    ]);
    assert.equal(event?.kind, 'notice', '403 不在重试集、文案不含 usage limit，不能当成额度事件');
  });

  it('连接层错误没有 status_code（整个键被丢掉）→ notice 心跳，不是 rate_limit', () => {
    const events = run(fixture('s6-retrying-no-status-code.stdout.jsonl'));
    assert.equal(events.length, 3);
    for (const event of events) {
      assert.equal(event.kind, 'notice');
      if (event.kind !== 'notice') return;
      assert.equal(event.severity, 'warning');
      assert.equal(event.code, 'turn.step.retrying');
      assert.match(event.text, /APIConnectionError/);
    }
  });

  it('retrying 行不是回合终结（适配器的崩溃判据不靠事件 kind 反推）', () => {
    const terminals: boolean[] = [];
    const normalize = createKimiNormalizer({ onTurnTerminal: (ok) => terminals.push(ok) });
    normalize('{"role":"meta","type":"turn.step.retrying","failed_attempt":1,"max_attempts":10,"delay_ms":100,"error_name":"APIStatusError","error_message":"x","status_code":429}');
    assert.deepEqual(terminals, []);
  });
});

describe('Kimi 归一化：回合终结的判据由显式回调给出', () => {
  it('resume_hint 才回调；时长由适配器计（stdout 没有任何时间戳）', () => {
    const terminals: boolean[] = [];
    const normalize = createKimiNormalizer({
      turnDurationMs: () => 4321,
      onTurnTerminal: (ok) => terminals.push(ok),
    });
    const events = normalize(
      '{"role":"meta","type":"session.resume_hint","session_id":"session_x","command":"kimi -r session_x","content":"…"}',
    );
    assert.deepEqual(terminals, [true]);
    const end = events.find((e) => e.kind === 'turn_end');
    if (end?.kind === 'turn_end') assert.equal(end.durationMs, 4321);
  });
});

describe('Kimi 归一化：版本漂移是可见的', () => {
  it('system.version（实验引擎首行）→ notice', () => {
    const [event] = run(['{"role":"meta","type":"system.version","version":"0.29.2"}']);
    assert.equal(event?.kind, 'notice');
    if (event?.kind !== 'notice') return;
    assert.equal(event.code, 'system.version');
    assert.match(event.text, /0\.29\.2/);
  });

  it('未知 meta 类型 / 未知 role 落 unrecognized 并保留原文，不静默丢弃', () => {
    for (const line of [
      '{"role":"meta","type":"brand_new_meta_from_the_future","turn":1}',
      '{"role":"judge","content":"?"}',
    ]) {
      const [event] = run([line]);
      assert.equal(event?.kind, 'unrecognized', line);
    }
  });

  it('残缺的工具调用（缺 id 或缺 name）落 unrecognized，不硬凑', () => {
    const [event] = run(['{"role":"assistant","tool_calls":[{"type":"function","function":{"name":"Read","arguments":"{}"}}]}']);
    assert.equal(event?.kind, 'unrecognized');
  });

  it('非 JSON 行不炸整条流；空行忽略', () => {
    const [event] = run(['kimi is thinking...']);
    assert.equal(event?.kind, 'unrecognized');
    assert.deepEqual(run(['', '   ']), []);
  });
});

describe('wire.jsonl 存档增强（预留口：双协议分支，失败降级不阻塞）', () => {
  function writeWire(lines: string[]): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent-kimi-wire-'));
    const main = path.join(dir, 'agents', 'main');
    fs.mkdirSync(main, { recursive: true });
    fs.writeFileSync(path.join(main, 'wire.jsonl'), lines.join('\n') + '\n', 'utf8');
    return dir;
  }

  const METADATA_14 = '{"type":"metadata","protocol_version":"1.4","created_at":1785244058350}';
  const STEP_END =
    '{"type":"context.append_loop_event","event":{"type":"step.end","uuid":"u","turnId":"0","step":1,"usage":{"inputOther":2911,"output":65,"inputCacheRead":19200,"inputCacheCreation":0},"finishReason":"end_turn"},"time":1785244067260}';

  it('1.4：解析出协议版本、闭合步数与合计用量（形状照 13 号报告 §5.1 实测）', () => {
    const dir = writeWire([METADATA_14, STEP_END, STEP_END]);
    const enrichment = enrichFromArchive(dir);
    assert.ok(enrichment);
    assert.equal(enrichment.protocolVersion, '1.4');
    assert.equal(enrichment.closedSteps, 2);
    assert.deepEqual(enrichment.usage, {
      inputOther: 5822,
      output: 130,
      inputCacheRead: 38400,
      inputCacheCreation: 0,
    });
  });

  it('1.5（实验引擎）：同形解析，不写死 1.4', () => {
    const dir = writeWire(['{"type":"metadata","protocol_version":"1.5","created_at":1785244058350}', STEP_END]);
    const enrichment = enrichFromArchive(dir);
    assert.ok(enrichment);
    assert.equal(enrichment.protocolVersion, '1.5');
    assert.equal(enrichment.closedSteps, 1);
  });

  it('悬挂步与尾部丢失（SIGTERM 的存档形状）：半截 JSON 行跳过，不崩', () => {
    const dir = writeWire([
      METADATA_14,
      '{"type":"context.append_loop_event","event":{"type":"step.begin","uuid":"u","turnId":"0","step":7},"time":1}',
      '{"type":"llm.request","kind":"loop"',
    ]);
    const enrichment = enrichFromArchive(dir);
    assert.ok(enrichment);
    assert.equal(enrichment.closedSteps, 0, '悬挂步没有 step.end，不算闭合');
    assert.equal(enrichment.usage, null);
  });

  it('失败一律降级为 null：文件不存在 / 首行不是 metadata / 协议再升级 / 全是垃圾', () => {
    assert.equal(enrichFromArchive(path.join(os.tmpdir(), 'coagent-kimi-no-such-dir')), null);
    assert.equal(enrichFromArchive(writeWire(['{"type":"turn.prompt","input":[]}'])), null);
    assert.equal(enrichFromArchive(writeWire(['{"type":"metadata","protocol_version":"2.0"}'])), null);
    assert.equal(enrichFromArchive(writeWire(['not json at all'])), null);
  });
});
