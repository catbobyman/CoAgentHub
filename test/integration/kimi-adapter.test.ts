import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ChildProcess } from 'node:child_process';
import {
  buildPermissionArgs,
  createKimiAdapter,
  kimiCapabilities,
  kimiNoSandboxRefusal,
  parseKimiVersion,
  type KimiAdapterOptions,
} from '../../src/kernel/adapters/kimi/adapter.js';
import { removeTempDir } from '../helpers/tmpdir.js';
import type { AgentSession, AgentSpawnSpec, NormalizedEvent } from '../../src/kernel/adapters/types.js';
import { CoagentError } from '../../src/shared/errors.js';

/**
 * Kimi 适配器：一次性进程形态、消息注入、resume 续接、优雅终止、能力缺口如实声明。
 *
 * 全部打在**假 CLI** 上（test/helpers/fake-kimi-cli.mjs）。本机的 `kimi` 是登录着的
 * （OAuth），每跑一次真的都在烧用户的额度（SPEC §2 约束 2），而这里要验的东西
 * （崩溃重启、SIGTERM 截断、限流事件、强杀升级）恰恰要反复跑几十次。
 *
 * 真 CLI 的验证另见 kimi-real.test.ts（默认跳过，只在显式开关下跑）。
 */

const ROOT = path.resolve(fileURLToPath(import.meta.url), '../../..');
const FAKE_CLI = path.join(ROOT, 'test', 'helpers', 'fake-kimi-cli.mjs');

let workDir: string;
let scratchDir: string;
let kimiHome: string;
let recordFile: string;
let stateFile: string;
/** 每个用例开出去的会话都登记在这，afterEach 精确清理——绝不批量杀进程。 */
let openSessions: AgentSession[] = [];

beforeEach(() => {
  workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent-kimi-cwd-'));
  scratchDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent-kimi-scratch-'));
  kimiHome = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent-kimi-home-'));
  recordFile = path.join(scratchDir, 'invocations.jsonl');
  stateFile = path.join(scratchDir, 'state.json');
  openSessions = [];
});

afterEach(async () => {
  for (const session of openSessions) {
    await session.stop({ timeoutMs: 1000 }).catch(() => undefined);
  }
  openSessions = [];
  removeTempDir(workDir);
  removeTempDir(scratchDir);
  removeTempDir(kimiHome);
});

interface Behavior {
  crashOnStart?: boolean;
  crashOnTurn?: number;
  alwaysCrash?: boolean;
  emitTool?: boolean;
  emitRetrying?: number | boolean;
  emitUsageLimit?: boolean;
  emitUnknownLine?: boolean;
  failWith?: string;
  ignoreSigterm?: boolean;
  holdTurnMs?: number;
}

/**
 * @param overrides 无沙箱档位的注入口。
 *
 * **默认显式写 `noSandbox: 'accept-risk'`**：这一项的默认档是"拒绝创建 Kimi Agent"
 * （sandbox=none 且 07 的 worktree 弱隔离未落地），而本文件绝大多数用例要验的是
 * 一次性进程形态（排队、resume、崩溃重试、强杀），与沙箱无关——不显式放权的话
 * 它们会被那道闸门整片挡下。闸门本身的用例在「无沙箱默认拒建」那一节，
 * 那里反过来显式不给这一项。
 */
function adapterWith(behavior: Behavior = {}, overrides: Partial<KimiAdapterOptions> = {}) {
  return createKimiAdapter({
    command: process.execPath,
    commandArgs: [FAKE_CLI],
    noSandbox: 'accept-risk',
    kimiHome,
    env: {
      ...process.env,
      COAGENT_FAKE_KIMI_BEHAVIOR: JSON.stringify({ recordFile, stateFile, kimiHome, ...behavior }),
    },
    ...overrides,
  });
}

function spec(overrides: Partial<AgentSpawnSpec> = {}): AgentSpawnSpec {
  return {
    agentId: 'agt_kimi',
    cwd: workDir,
    session: { mode: 'new' },
    permission: { mode: 'accept-edits' },
    ...overrides,
  };
}

function collector() {
  const events: NormalizedEvent[] = [];
  const waiters: Array<{ match: (e: NormalizedEvent) => boolean; resolve: (e: NormalizedEvent) => void }> = [];

  const sink = (event: NormalizedEvent): void => {
    events.push(event);
    for (let i = waiters.length - 1; i >= 0; i--) {
      if (waiters[i]!.match(event)) {
        waiters[i]!.resolve(event);
        waiters.splice(i, 1);
      }
    }
  };

  const waitFor = (
    match: (e: NormalizedEvent) => boolean,
    label: string,
    timeoutMs = 15_000,
  ): Promise<NormalizedEvent> => {
    const existing = events.find(match);
    if (existing) return Promise.resolve(existing);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error(`等待「${label}」超时；已收到：${events.map((e) => e.kind).join(',')}`)),
        timeoutMs,
      );
      waiters.push({
        match,
        resolve: (event) => {
          clearTimeout(timer);
          resolve(event);
        },
      });
    });
  };

  const countOf = (kind: NormalizedEvent['kind']): number => events.filter((e) => e.kind === kind).length;
  return { events, sink, waitFor, countOf };
}

function readRecords(): Array<Record<string, any>> {
  if (!fs.existsSync(recordFile)) return [];
  return fs
    .readFileSync(recordFile, 'utf8')
    .split('\n')
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line));
}

// ---------------------------------------------------------------------------

describe('Kimi 能力声明：缺口必须说出来（SPEC §2 约束 1/5）', () => {
  it('一次性进程 + 无逐操作审批 + 无打断 + 无沙箱（照设计文档 §四）', () => {
    const capabilities = kimiCapabilities();
    assert.equal(capabilities.processModel, 'oneshot', 'Kimi 没有 stdin 输入通道，只能按需 spawn');
    assert.equal(capabilities.perOperationApproval, false, 'SPEC §2 约束 5：只有 Claude Code 有');
    assert.equal(capabilities.interrupt, false);
    assert.equal(capabilities.resume, 'session-id');
    assert.equal(capabilities.sessionScopedToCwd, true, '跨目录 resume 被 CLI 直接拒绝');
    assert.equal(capabilities.sandbox, 'none', '任何平台上都没有 OS 沙箱');
    assert.equal(capabilities.rateLimitSignal, 'events', 'retrying 行就是额度信号');
    assert.equal(capabilities.mcpInjection, 'config-file', '实测 <cwd>/.kimi-code/mcp.json 会加载');
    assert.equal(capabilities.subagentAttribution, false, 'stdout 上子代理完全不可见');
    assert.equal(capabilities.additionalDirectories, 'flag', '--add-dir 实测可用');
  });

  it('版本号解析认得 `0.31.1` 的真实形状', () => {
    assert.equal(parseKimiVersion('0.31.1\n'), '0.31.1');
    assert.equal(parseKimiVersion('乱七八糟'), null);
  });
});

describe('Kimi 探测：不烧额度；无沙箱默认拒建（07 落地前的闸门）', () => {
  it('显式放行后 probe 认出真的 Kimi 并报出版本号', async () => {
    const probe = await adapterWith().probe();
    assert.equal(probe.available, true, probe.reason ?? '');
    assert.equal(probe.version, '0.31.1');
  });

  it('探测**不产生任何调起记录**：它不该跑掉一个回合（SPEC §2 约束 2）', async () => {
    await adapterWith().probe();
    assert.deepEqual(readRecords(), [], '探测把回合计数搅浑过一次，这条就是为它加的');
  });

  it('默认档就是拒绝：判据只看 noSandbox 配置', () => {
    assert.equal(kimiNoSandboxRefusal({ noSandbox: 'refuse-create' }) !== null, true);
    assert.equal(kimiNoSandboxRefusal({ noSandbox: 'accept-risk' }), null);
  });

  it('默认档下 probe 判为不可用，理由给出两条出路并说清为什么没有沙箱', async () => {
    const probe = await adapterWith({}, { noSandbox: undefined }).probe();

    assert.equal(probe.available, false, '默认档下不该放行——放行就等于悄悄给一个无沙箱的 shell');
    const reason = String(probe.reason);
    // 出路一：显式承认风险
    assert.match(reason, /noSandbox/, '要指名是哪个配置项');
    assert.match(reason, /accept-risk/, '要给出该写什么值');
    assert.match(reason, /COAGENTHUB_KIMI_NO_SANDBOX/, '环境变量那条路同样要给');
    // 出路二：换一家
    assert.match(reason, /claude-code/, '要给出"换用 Claude Code"这条出路');
    // 为什么没有沙箱、闸门何时会撤
    assert.match(reason, /auto/, '要说清无头强制 auto');
    // 07 落地后（2026-08-01 裁决闸门不撤）这句要说清的变成了"补偿手段有了、剩下的敞口是什么"
    assert.match(reason, /worktree/, '要说清 worktree 补偿的边界，否则读者无从判断这道闸门为何还在');
  });

  it('probe 的拒绝不去起任何进程——它是策略判断，与 CLI 装没装无关', async () => {
    await adapterWith({}, { noSandbox: undefined }).probe();
    assert.deepEqual(readRecords(), [], '策略拒绝不该有任何调起记录');
  });

  it('start 也拦得住：autoStart=false 建的 Agent 被唤醒时不许静默放行', async () => {
    const { sink } = collector();
    await assert.rejects(
      () => adapterWith({}, { noSandbox: undefined }).start(spec(), sink),
      (error: any) => {
        assert.equal(error.code, 'precondition_failed');
        assert.match(String(error.message), /noSandbox/);
        return true;
      },
    );
  });

  it('两个执法点判据一致：probe 拒的那套配置，参数拼装也一定拒', () => {
    // 与 codex 同款回归：闸门必须排在所有 return 之前，两个执法点共用一个判据函数。
    const divergences: string[] = [];
    for (const noSandbox of ['refuse-create', 'accept-risk'] as const) {
      for (const mode of ['default', 'accept-edits', 'plan', 'bypass'] as const) {
        const probeRefuses = kimiNoSandboxRefusal({ noSandbox }) !== null;
        let argsRefuse = false;
        try {
          buildPermissionArgs({ mode }, { noSandbox });
        } catch {
          argsRefuse = true;
        }
        if (argsRefuse !== probeRefuses) {
          divergences.push(`noSandbox=${noSandbox} / mode=${mode}：probe拒=${probeRefuses} 参数拼装拒=${argsRefuse}`);
        }
      }
    }
    assert.deepEqual(
      divergences,
      [],
      `probe 与参数拼装给出了不同答案，共 ${divergences.length} 组分叉：\n${divergences.join('\n')}`,
    );
  });
});

describe('Kimi 审批策略 → 旗标（SPEC §2 约束 5/6）', () => {
  it('无头强制 auto：四档都不产生任何旗标，但非 bypass 档的降级必须可见', () => {
    for (const mode of ['default', 'accept-edits', 'plan'] as const) {
      const result = buildPermissionArgs({ mode }, { noSandbox: 'accept-risk' });
      assert.deepEqual(result.args, [], `${mode} 不该下传任何旗标（-p 与 --auto/--yolo 互斥）`);
      assert.match(String(result.degradation), /auto/, `${mode} 的降级说明要说出实际跑的是什么`);
    }
    const bypass = buildPermissionArgs({ mode: 'bypass' }, { noSandbox: 'accept-risk' });
    assert.deepEqual(bypass.args, []);
    assert.equal(bypass.degradation, null, 'bypass 在语义上恰好等于无头 auto，不算降级');
  });

  it('绝不传 --auto/--yolo（与 -p 互斥，实测报错文本逐字符一致）', () => {
    for (const mode of ['default', 'accept-edits', 'plan', 'bypass'] as const) {
      const { args } = buildPermissionArgs({ mode }, { noSandbox: 'accept-risk' });
      assert.ok(!args.includes('--auto'), `${mode} 用到了 --auto`);
      assert.ok(!args.includes('--yolo') && !args.includes('-y'), `${mode} 用到了 --yolo`);
    }
  });

  it('声明了 Kimi 不支持的策略字段要被点名，不许静默忽略', () => {
    const result = buildPermissionArgs(
      { mode: 'accept-edits', disallowedTools: ['Bash'], allowedTools: ['Read'] },
      { noSandbox: 'accept-risk' },
    );
    assert.ok(result.unsupported.some((s) => s.includes('disallowedTools')));
    assert.ok(result.unsupported.some((s) => s.includes('allowedTools')));
  });

  /**
   * 15 号票的第二个执法点：approvalTool 直接拒绝拉起（与 Codex 同款结构）。
   * 判据与主执法点共用 decideApprovalTool，文案共用 approvalRefusalError。
   */
  it('approvalTool 不再进"已忽略"名单，而是直接拒绝拉起（15 号票）', () => {
    assert.throws(
      () =>
        buildPermissionArgs(
          { mode: 'accept-edits', approvalTool: 'mcp__coagenthub__approval_prompt' },
          { noSandbox: 'accept-risk' },
        ),
      (error: any) => {
        assert.equal(error.code, 'precondition_failed');
        assert.equal(error.details.reason, 'per_operation_approval_unsupported');
        assert.match(String(error.message), /perOperationApproval = false/);
        // 文案要自带出路：说不清怎么改就等于说不清
        assert.match(String(error.message), /where-supported/);
        return true;
      },
    );
  });
});

describe('Kimi 一次性进程形态（SPEC §6 退化路径）', () => {
  it('start 不起进程；第一条消息才起，回合结束后进程消失', async () => {
    const { sink, waitFor } = collector();
    const session = await adapterWith().start(spec(), sink);
    openSessions.push(session);

    assert.equal(session.pid, null, '一次性形态下 start 不该起进程');
    assert.equal(session.sessionId, null, 'session id 要等 resume_hint 报出来');

    await session.send({ text: '第一条' });
    await waitFor((e) => e.kind === 'turn_end', '第一回合结束');

    assert.equal(readRecords().length, 1, '一个回合起一次 CLI');
    // 回合间隙 pid 为 null 是合法的（adapters/types.ts 的明文约定）
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(session.pid, null);
  });

  it('会话 id 从 resume_hint 学来（Kimi 指定不了，传进来的要被忽略）', async () => {
    const { sink, waitFor } = collector();
    const session = await adapterWith().start(
      spec({ session: { mode: 'new', sessionId: '内核编的-uuid' } }),
      sink,
    );
    openSessions.push(session);

    await session.send({ text: '你好' });
    const event = await waitFor((e) => e.kind === 'session', 'session 事件');
    assert.equal(event.kind, 'session');
    if (event.kind !== 'session') return;
    assert.notEqual(event.sessionId, '内核编的-uuid', 'Kimi 的 session id 由它自己生成');
    assert.match(event.sessionId, /^session_/);
    assert.equal(session.sessionId, event.sessionId);
  });

  it('第二个回合一律 -r 续接，且回同一个 cwd（SPEC §2 约束 4）', async () => {
    const { sink, waitFor, countOf } = collector();
    const session = await adapterWith().start(spec(), sink);
    openSessions.push(session);

    await session.send({ text: '一' });
    await waitFor((e) => e.kind === 'turn_end', '第一回合');
    await session.send({ text: '二' });
    await waitFor(() => countOf('turn_end') === 2, '第二回合');

    const records = readRecords();
    assert.equal(records.length, 2);
    assert.equal(records[0]!.resumed, false, '首轮开新会话');
    assert.equal(records[1]!.resumed, true, '第二轮必须 resume');
    assert.equal(records[0]!.sessionId, records[1]!.sessionId, '两轮必须是同一段会话');
    assert.ok(records[1]!.argv.includes('-r'), `实得 argv=${JSON.stringify(records[1]!.argv)}`);
    for (const record of records) {
      assert.equal(fs.realpathSync(record.cwd), fs.realpathSync(workDir), '每一轮都必须在原 cwd 里跑');
      assert.ok(record.argv.includes('--output-format'), '必须始终是 stream-json');
      assert.ok(!record.argv.includes('--auto') && !record.argv.includes('--yolo'), '互斥旗标不许出现');
      assert.ok(!record.argv.includes('--resume') && !record.argv.includes('-c'), '只用实测过的 -r 短形式');
    }
  });

  it('提示词经 argv（-p）而不是 stdin——Kimi 没有 stdin 通道', async () => {
    const { sink, waitFor } = collector();
    const session = await adapterWith().start(spec(), sink);
    openSessions.push(session);

    const tricky = '把 100% 的 A&B 写进 report.md | 完事';
    await session.send({ text: tricky });
    await waitFor((e) => e.kind === 'turn_end', '回合结束');

    const record = readRecords()[0]!;
    assert.equal(record.prompt, tricky, '提示词必须一字不差地经 -p 抵达');
    const pIndex = record.argv.indexOf('-p');
    assert.ok(pIndex >= 0 && record.argv[pIndex + 1] === tricky, `提示词必须是 -p 的值：${JSON.stringify(record.argv)}`);
  });

  it('平台协议层拼进首个回合的 prompt（Kimi 没有 --append-system-prompt），续接时不重发', async () => {
    const { sink, waitFor, countOf } = collector();
    const session = await adapterWith().start(spec({ appendSystemPrompt: 'CoAgenthub 平台协议（Worker）' }), sink);
    openSessions.push(session);

    await session.send({ text: '干活' });
    await waitFor((e) => e.kind === 'turn_end', '第一回合');
    await session.send({ text: '继续' });
    await waitFor(() => countOf('turn_end') === 2, '第二回合');

    const records = readRecords();
    assert.match(records[0]!.prompt, /CoAgenthub 平台协议（Worker）/, '首轮必须带上协议层');
    assert.match(records[0]!.prompt, /干活/);
    assert.ok(
      !/CoAgenthub 平台协议/.test(records[1]!.prompt),
      'resume 之后协议层已在会话上下文里，重发只是白烧 token',
    );
  });

  it('prompt 超过 24000 字符时落盘到会话目录，argv 里只放文件路径', async () => {
    const { sink, waitFor } = collector();
    const session = await adapterWith().start(spec(), sink);
    openSessions.push(session);

    const longText = `任务本体${'长'.repeat(25000)}`;
    await session.send({ text: longText });
    await waitFor((e) => e.kind === 'turn_end', '回合结束');

    const record = readRecords()[0]!;
    assert.ok(record.prompt.length < 1000, `argv 里的 prompt 必须是指针而不是正文：实长 ${record.prompt.length}`);
    const match = /文件 (.+?) 里/.exec(record.prompt);
    assert.ok(match, `指针 prompt 要给出文件路径：${record.prompt}`);
    const promptFile = match[1]!;
    assert.ok(promptFile.startsWith(workDir), '落盘位置必须在 Agent 自己的 cwd 下（Read 工具才读得到）');
    assert.equal(fs.readFileSync(promptFile, 'utf8'), longText, '文件内容必须是完整原文');
  });

  it('注入消息不等这一回合跑完就返回（空闲态）', async () => {
    const { sink, waitFor, events } = collector();
    const session = await adapterWith({ holdTurnMs: 4000 }).start(spec(), sink);
    openSessions.push(session);

    const before = Date.now();
    await session.send({ text: '一' });
    const injectMs = Date.now() - before;

    assert.ok(injectMs < 1500, `注入耗时 ${injectMs}ms，说明 send 在等整个回合`);
    assert.ok(
      !events.some((e) => e.kind === 'turn_end'),
      'send 兑现时这一回合还没结束——这正是要守的性质',
    );
    await waitFor((e) => e.kind === 'turn_end', '回合结束', 20_000);
  });

  it('回合正在跑时到来的消息**入队即受理**，不把调用方挂在那儿等', async () => {
    const { sink, waitFor } = collector();
    const session = await adapterWith({ holdTurnMs: 4000 }).start(spec(), sink);
    openSessions.push(session);

    await session.send({ text: '一' });
    const before = Date.now();
    await session.send({ text: '二' });
    const queuedMs = Date.now() - before;
    assert.ok(queuedMs < 1500, `排队消息等了 ${queuedMs}ms，说明它在等前一个回合跑完`);

    await waitFor(
      (e) => e.kind === 'text' && e.text.includes('二'),
      '第二条真的被投递了',
      30_000,
    );
  });

  it('排队的消息串行执行，绝不并发起第二个进程写坏同一份会话存档（§4.9 实测坑）', async () => {
    const { sink, waitFor, countOf } = collector();
    const session = await adapterWith().start(spec(), sink);
    openSessions.push(session);

    await Promise.all([session.send({ text: '一' }), session.send({ text: '二' }), session.send({ text: '三' })]);
    await waitFor(() => countOf('turn_end') === 3, '三个回合都跑完');

    const records = readRecords();
    assert.equal(records.length, 3);
    // 串行的证据：每一条的起始时间都晚于上一条
    for (let i = 1; i < records.length; i++) {
      assert.ok(
        new Date(records[i]!.ts).getTime() >= new Date(records[i - 1]!.ts).getTime(),
        '进程必须串行——Kimi 同会话并发会交错写坏 wire.jsonl 且不报错',
      );
    }
    // 同一会话的任何时刻只有一个进程：三条记录两两 pid 相同或回合已退
    assert.equal(records[1]!.resumed, true);
    assert.equal(records[2]!.resumed, true);
  });

  it('不支持打断：interrupt 明确报错，不静默降级成排队', async () => {
    const { sink } = collector();
    const session = await adapterWith().start(spec(), sink);
    openSessions.push(session);
    await assert.rejects(
      () => session.send({ text: '停', interrupt: true }),
      (error: any) => error.code === 'precondition_failed' && /打断/.test(error.message),
    );
  });
});

describe('Kimi 归一化事件与 Claude 同构', () => {
  it('文本 / 工具调用 / 工具结果 / 会话 / 回合结束都出得来', async () => {
    const { sink, waitFor, events } = collector();
    const session = await adapterWith({ emitTool: true }).start(spec(), sink);
    openSessions.push(session);

    await session.send({ text: '读个文件' });
    await waitFor((e) => e.kind === 'turn_end', '回合结束');

    const kinds = events.map((e) => e.kind);
    for (const expected of ['session', 'tool_use', 'tool_result', 'text', 'turn_end']) {
      assert.ok(kinds.includes(expected as NormalizedEvent['kind']), `缺 ${expected}；实得 ${kinds.join(',')}`);
    }
  });

  it('retrying（429）走 rate_limit 通道但不判耗尽（SPEC §2 约束 2 的一等故障态）', async () => {
    const { sink, waitFor } = collector();
    const session = await adapterWith({ emitRetrying: 429 }).start(spec(), sink);
    openSessions.push(session);

    await session.send({ text: '干活' });
    const quota = await waitFor((e) => e.kind === 'rate_limit', 'rate_limit');
    assert.equal(quota.kind, 'rate_limit');
    if (quota.kind !== 'rate_limit') return;
    assert.equal(quota.exhausted, false);
    // 429 退避是回合中途的心跳，不是终结：回合照常跑完
    await waitFor((e) => e.kind === 'turn_end', '回合照常结束');
  });

  it('403 + usage limit 判为额度耗尽（该停派的形态）', async () => {
    const { sink, waitFor } = collector();
    const session = await adapterWith({ emitUsageLimit: true }).start(spec(), sink);
    openSessions.push(session);

    await session.send({ text: '干活' });
    const quota = await waitFor((e) => e.kind === 'rate_limit', 'rate_limit');
    assert.equal(quota.kind, 'rate_limit');
    if (quota.kind !== 'rate_limit') return;
    assert.equal(quota.exhausted, true);
  });

  it('未知输出行落 unrecognized 而不是被吞掉（版本漂移的早期预警）', async () => {
    const { sink, waitFor } = collector();
    const session = await adapterWith({ emitUnknownLine: true }).start(spec(), sink);
    openSessions.push(session);

    await session.send({ text: '你好' });
    await waitFor((e) => e.kind === 'unrecognized', 'unrecognized');
  });
});

describe('Kimi 会话终止的语义（oneshot 最容易写错的一条）', () => {
  it('正常回合收尾不兑现 exited —— 否则监督者会当成崩溃去重试', async () => {
    const { sink, waitFor, countOf } = collector();
    const session = await adapterWith().start(spec(), sink);
    openSessions.push(session);

    let exited = false;
    void session.exited.then(() => {
      exited = true;
    });

    for (const text of ['一', '二', '三']) await session.send({ text });
    await waitFor(() => countOf('turn_end') === 3, '三个回合');
    await new Promise((r) => setTimeout(r, 200));

    assert.equal(exited, false, '三个正常回合之后会话必须仍然有效');
  });

  it('回合中途进程没了（没等到 resume_hint）才兑现 exited，且 intentional=false', async () => {
    const { sink } = collector();
    const session = await adapterWith({ crashOnTurn: 1 }).start(spec(), sink);
    openSessions.push(session);

    await session.send({ text: '干活' });
    const exit = await session.exited;
    assert.equal(exit.intentional, false, '意外退出必须让监督者看得见');
    assert.equal(exit.code, 9);
  });

  it('运行期失败（退出码 1 + stderr error: 行）同样按崩溃处理，stderr 尾巴进 SessionExit', async () => {
    const { sink } = collector();
    const session = await adapterWith({ failWith: 'provider.connection_error: Connection error.' }).start(spec(), sink);
    openSessions.push(session);

    await session.send({ text: '干活' });
    const exit = await session.exited;
    assert.equal(exit.intentional, false);
    assert.equal(exit.code, 1);
    assert.match(exit.stderrTail, /failed to run prompt/, '失败原因要进 SessionExit，而不是被吞掉');
  });

  it('崩溃后 session id 用 session_index 偏移法找回（P2 实测可用的补救通道）', async () => {
    const { sink, events } = collector();
    const session = await adapterWith({ crashOnTurn: 1 }).start(spec(), sink);
    openSessions.push(session);

    await session.send({ text: '会崩的一条' });
    const exit = await session.exited;
    assert.equal(exit.intentional, false);

    const fakeSessionId = readRecords()[0]!.sessionId;
    assert.equal(session.sessionId, fakeSessionId, 'resume_hint 没发出来时，id 要从 session_index 增量找回');
    const sessionEvent = events.find((e) => e.kind === 'session');
    assert.ok(sessionEvent, '找回后要发 session 事件，监督者才有 id 可持久化、重试才有东西可续');
    if (sessionEvent?.kind === 'session') {
      assert.equal(sessionEvent.sessionId, fakeSessionId);
      assert.equal(
        fs.realpathSync(String(sessionEvent.cwd)),
        fs.realpathSync(workDir),
        '索引里的 workDir 是 CLI 自己记的 cwd，供上层核对',
      );
    }
  });

  it('stop() 兑现 exited 且 intentional=true', async () => {
    const { sink, waitFor } = collector();
    const session = await adapterWith().start(spec(), sink);
    openSessions.push(session);
    await session.send({ text: '一' });
    await waitFor((e) => e.kind === 'turn_end', '回合结束');

    const exit = await session.stop();
    assert.equal(exit.intentional, true);
    // 停了之后不许再注入
    await assert.rejects(() => session.send({ text: '二' }), /已停止/);
  });

  it('回合卡住时 stop() 精确按 pid 杀掉进程树，进程真的死透（P2 实操坑）', async () => {
    const { sink } = collector();
    const session = await adapterWith({ holdTurnMs: 60_000, ignoreSigterm: true }).start(spec(), sink);
    openSessions.push(session);

    await session.send({ text: '会卡住的一条' });
    await new Promise((r) => setTimeout(r, 300));
    const pid = session.pid;
    assert.ok(pid !== null, '卡住的回合应当有活进程');

    const before = Date.now();
    const exit = await session.stop({ timeoutMs: 300 });
    assert.equal(exit.intentional, true);
    assert.ok(Date.now() - before < 8000, `stop 花了 ${Date.now() - before}ms，说明升级路径没生效`);
    assert.throws(
      () => process.kill(pid, 0),
      'SIGTERM 必须真的落到 kimi 进程本身——杀包装层会让它成孤儿跑完整回合（P2 实测坑）',
    );
  });

  it('普通 stop 的整树终止无法确认时显式失败，不得仍 finish 成功', async () => {
    const injected = new CoagentError('internal', 'simulated kimi process-tree failure');
    const { sink } = collector();
    const session = await adapterWith(
      { holdTurnMs: 60_000, ignoreSigterm: true },
      {
        processTreeKiller: async (child: ChildProcess) => {
          child.kill('SIGKILL');
          throw injected;
        },
        killGraceMs: 20,
      },
    ).start(spec(), sink);
    openSessions.push(session);

    await session.send({ text: '会卡住的一条' });
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.ok(session.pid !== null, '卡住的回合应当有活进程');

    await assert.rejects(session.stop({ timeoutMs: 20 }), (error: unknown) => error === injected);
  });

  it('起不来（CLI 没装）时 send 当场报前置依赖错误', async () => {
    // 显式放行：不然 start 会先撞上无沙箱闸门，这条用例就验不到"CLI 没装"了
    const adapter = createKimiAdapter({
      command: 'kimi-that-does-not-exist-xyz',
      noSandbox: 'accept-risk',
      kimiHome,
    });
    const { sink } = collector();
    const session = await adapter.start(spec(), sink);
    openSessions.push(session);
    await assert.rejects(
      () => session.send({ text: '你好' }),
      (error: any) => error.code === 'precondition_failed' && /kimi-that-does-not-exist-xyz/.test(error.message),
    );
  });

  it('工作目录不存在时 start 就报错（会话按 cwd 作用域）', async () => {
    const { sink } = collector();
    await assert.rejects(
      () => adapterWith().start(spec({ cwd: path.join(workDir, '不存在') }), sink),
      (error: any) => error.code === 'precondition_failed',
    );
  });
});

describe('Kimi 落盘注入（mcpInjection: config-file；设计文档 §三）', () => {
  it('start 把内核 MCP 配置写进 <cwd>/.kimi-code/mcp.json', async () => {
    const { sink, waitFor } = collector();
    const mcpConfig = { mcpServers: { coagenthub: { type: 'http', url: 'http://127.0.0.1:1/mcp/tok_x' } } };
    const session = await adapterWith().start(spec({ mcpConfig }), sink);
    openSessions.push(session);

    const written = JSON.parse(fs.readFileSync(path.join(workDir, '.kimi-code', 'mcp.json'), 'utf8'));
    assert.deepEqual(written, mcpConfig, 'mcp.json 必须是内核配置的整份透传');

    await session.send({ text: '你好' });
    await waitFor((e) => e.kind === 'turn_end', '回合结束');
  });

  it('start 把平台协议层写进 <cwd>/.kimi-code/AGENTS.md（项目约定口吻）', async () => {
    const { sink } = collector();
    const session = await adapterWith().start(spec({ appendSystemPrompt: 'CoAgenthub 平台协议（Worker）' }), sink);
    openSessions.push(session);

    const written = fs.readFileSync(path.join(workDir, '.kimi-code', 'AGENTS.md'), 'utf8');
    assert.match(written, /CoAgenthub 平台协议（Worker）/);
    assert.match(written, /工作约定/, '必须是项目约定口吻——越权命令句式会被防御性前言教模型忽略（§14.1）');
  });

  it('没给 MCP 配置时也写一份空 mcp.json：上一次唤醒留下的旧 token 不能继续生效', async () => {
    const stale = path.join(workDir, '.kimi-code');
    fs.mkdirSync(stale, { recursive: true });
    fs.writeFileSync(path.join(stale, 'mcp.json'), '{"mcpServers":{"coagenthub":{"type":"http","url":"http://old"}}}', 'utf8');

    const { sink } = collector();
    const session = await adapterWith().start(spec(), sink);
    openSessions.push(session);

    const written = JSON.parse(fs.readFileSync(path.join(stale, 'mcp.json'), 'utf8'));
    assert.deepEqual(written, { mcpServers: {} }, '旧配置必须被覆盖掉');
  });

  it('给了 MCP 配置却是空的时候报错误事件，而不是安静地少一套工具', async () => {
    const { sink, waitFor } = collector();
    const session = await adapterWith().start(spec({ mcpConfig: { mcpServers: {} } }), sink);
    openSessions.push(session);

    await session.send({ text: '你好' });
    const error = await waitFor(
      (e) => e.kind === 'error' && e.detail === 'mcp_not_injected',
      'MCP 未注入的错误事件',
    );
    assert.equal(error.kind, 'error');
  });

  it('无沙箱降级说明在首回合以 error 事件进日志（降级不许静默）', async () => {
    const { sink, waitFor } = collector();
    const session = await adapterWith().start(spec({ permission: { mode: 'plan' } }), sink);
    openSessions.push(session);

    await session.send({ text: '干活' });
    const error = await waitFor(
      (e) => e.kind === 'error' && e.detail === 'sandbox_unavailable',
      '降级的 error 事件',
    );
    assert.match(String((error as { message?: string }).message), /auto/);
  });
});
