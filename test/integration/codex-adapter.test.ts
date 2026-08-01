import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ChildProcess } from 'node:child_process';
import {
  buildPermissionArgs,
  codexCapabilities,
  createCodexAdapter,
  parseCodexVersion,
  windowsSandboxRefusal,
  type CodexAdapterOptions,
} from '../../src/kernel/adapters/codex/adapter.js';
import { removeTempDir } from '../helpers/tmpdir.js';
import type { AgentSession, AgentSpawnSpec, NormalizedEvent } from '../../src/kernel/adapters/types.js';
import { CoagentError } from '../../src/shared/errors.js';

/**
 * Codex 适配器：一次性进程形态、消息注入、resume 续接、优雅终止、能力缺口如实声明。
 *
 * 全部打在**假 CLI** 上（test/helpers/fake-codex-cli.mjs）。本机的 `codex` 是登录着的，
 * 每跑一次真的都在烧用户的 ChatGPT 额度（SPEC §2 约束 2），而这里要验的东西
 * （崩溃重启、退化路径不被误判成崩溃、额度事件、强杀升级）恰恰要反复跑几十次。
 *
 * 真 CLI 的验证另见 codex-real.test.ts（默认跳过，只在显式开关下跑）。
 */

const ROOT = path.resolve(fileURLToPath(import.meta.url), '../../..');
const FAKE_CLI = path.join(ROOT, 'test', 'helpers', 'fake-codex-cli.mjs');

let workDir: string;
let scratchDir: string;
let recordFile: string;
let stateFile: string;
/** 每个用例开出去的会话都登记在这，afterEach 精确清理——绝不批量杀进程。 */
let openSessions: AgentSession[] = [];

beforeEach(() => {
  workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent-codex-cwd-'));
  scratchDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent-codex-scratch-'));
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
});

interface Behavior {
  crashOnStart?: boolean;
  crashOnTurn?: number;
  alwaysCrash?: boolean;
  emitCommand?: boolean;
  commandFails?: boolean;
  emitErrorItem?: boolean;
  emitTopLevelError?: string;
  emitUnknownLine?: boolean;
  emitReasoning?: boolean;
  turnFailed?: string;
  ignoreStdinEnd?: boolean;
  ignoreSigterm?: boolean;
  loggedOut?: boolean;
  holdTurnMs?: number;
  stdinDeadlineMs?: number;
}

/**
 * @param overrides 平台与 Windows 沙箱档位的注入口。
 *
 * **显式写 `windowsSandbox: 'bypass'`**：本文件绝大多数用例要验的是一次性进程
 * 形态（排队、resume、崩溃重试、强杀），它们跑的恰恰是 bypass 这条路径本身——
 * 所以即使 07 号票已把默认档改回 bypass，这里仍保留显式：默认值再漂移，
 * 这些用例也不该跟着换含义。
 * 闸门本身的用例在「Windows 上的 refuse-create 闸门」那一节，那里显式给
 * `'refuse-create'`（或显式给 undefined 去锁默认档）。
 */
function adapterWith(behavior: Behavior = {}, overrides: Partial<CodexAdapterOptions> = {}) {
  return createCodexAdapter({
    command: process.execPath,
    commandArgs: [FAKE_CLI],
    windowsSandbox: 'bypass',
    env: {
      ...process.env,
      COAGENT_FAKE_CODEX_BEHAVIOR: JSON.stringify({ recordFile, stateFile, ...behavior }),
    },
    ...overrides,
  });
}

function spec(overrides: Partial<AgentSpawnSpec> = {}): AgentSpawnSpec {
  return {
    agentId: 'agt_codex',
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

describe('Codex 能力声明：缺口必须说出来（SPEC §2 约束 1/5）', () => {
  it('一次性进程 + 无逐操作审批 + 无打断', () => {
    const capabilities = codexCapabilities('linux');
    assert.equal(capabilities.processModel, 'oneshot', 'Codex 没有双向流式输入，只能按需 spawn');
    assert.equal(capabilities.perOperationApproval, false, 'SPEC §2 约束 5：只有 Claude Code 有');
    assert.equal(capabilities.interrupt, false);
    assert.equal(capabilities.resume, 'session-id');
    assert.equal(capabilities.sessionScopedToCwd, true, 'exec resume 默认按 cwd 过滤会话');
  });

  it('Windows 上沙箱声明为平台不可用（SPEC §2 约束 1）', () => {
    assert.equal(codexCapabilities('win32').sandbox, 'unavailable-on-platform');
    assert.equal(codexCapabilities('darwin').sandbox, 'os-level');
  });

  it('额度信号只能靠退出码/输出探测——事件流里没有额度字段', () => {
    assert.equal(codexCapabilities('linux').rateLimitSignal, 'exit-code');
  });

  it('版本号解析认得 `codex-cli 0.145.0` 的真实形状', () => {
    assert.equal(parseCodexVersion('codex-cli 0.145.0\n'), '0.145.0');
    assert.equal(parseCodexVersion('乱七八糟'), null);
  });
});

describe('Codex 探测：不烧额度，但要认出"装了没登录"', () => {
  it('装了且登录了 → available，带版本号', async () => {
    const probe = await adapterWith().probe();
    assert.equal(probe.available, true, probe.reason ?? '');
    assert.equal(probe.version, '0.145.0');
  });

  it('装了但没登录 → 明确说是登录问题，并给出该跑哪条命令', async () => {
    const probe = await adapterWith({ loggedOut: true }).probe();
    assert.equal(probe.available, false);
    assert.equal(probe.version, '0.145.0', '版本号照样要报出来，好判断是不是版本太老');
    assert.match(String(probe.reason), /codex login/);
  });

  it('探测**不产生任何调起记录**：它不该跑掉一个回合（SPEC §2 约束 2）', async () => {
    await adapterWith().probe();
    assert.deepEqual(readRecords(), [], '探测把回合计数搅浑过一次，这条就是为它加的');
  });
});

describe('Codex 审批策略 → 旗标（SPEC §2 约束 5、6）', () => {
  it('沙箱走 -c sandbox_mode 而不是 --sandbox：exec resume 上没有 --sandbox 旗标', () => {
    const { args } = buildPermissionArgs(
      { mode: 'accept-edits' },
      { platform: 'linux', windowsSandbox: 'bypass' },
    );
    assert.deepEqual(args, ['-c', 'sandbox_mode="workspace-write"', '-c', 'approval_policy="never"']);
  });

  it('plan → read-only；bypass → 官方的 --dangerously-bypass', () => {
    assert.deepEqual(
      buildPermissionArgs({ mode: 'plan' }, { platform: 'linux', windowsSandbox: 'bypass' }).args,
      ['-c', 'sandbox_mode="read-only"', '-c', 'approval_policy="never"'],
    );
    assert.deepEqual(
      buildPermissionArgs({ mode: 'bypass' }, { platform: 'linux', windowsSandbox: 'bypass' }).args,
      ['--dangerously-bypass-approvals-and-sandbox'],
    );
  });

  it('绝不使用已废弃的 --full-auto（SPEC §2 约束 6 的版本陷阱）', () => {
    for (const mode of ['default', 'accept-edits', 'plan', 'bypass'] as const) {
      for (const platform of ['win32', 'linux'] as const) {
        const { args } = buildPermissionArgs({ mode }, { platform, windowsSandbox: 'bypass' });
        assert.ok(!args.includes('--full-auto'), `${mode}/${platform} 用到了 --full-auto`);
      }
    }
  });

  it('Windows 上降级到 bypass，并且降级本身是可见的（不静默）', () => {
    const result = buildPermissionArgs(
      { mode: 'accept-edits' },
      { platform: 'win32', windowsSandbox: 'bypass' },
    );
    assert.deepEqual(result.args, ['--dangerously-bypass-approvals-and-sandbox']);
    assert.match(String(result.degradation), /Windows/);
    assert.match(String(result.degradation), /worktree|隔离/);
  });

  it('windowsSandbox=as-requested 时不降级（跑不成也不放权）', () => {
    const result = buildPermissionArgs(
      { mode: 'accept-edits' },
      { platform: 'win32', windowsSandbox: 'as-requested' },
    );
    assert.deepEqual(result.args, ['-c', 'sandbox_mode="workspace-write"', '-c', 'approval_policy="never"']);
    assert.equal(result.degradation, null);
  });

  it('声明了 Codex 不支持的策略字段要被点名，不许静默忽略', () => {
    const result = buildPermissionArgs(
      { mode: 'accept-edits', disallowedTools: ['Bash'], allowedTools: ['Read'] },
      { platform: 'linux', windowsSandbox: 'bypass' },
    );
    assert.ok(result.unsupported.some((s) => s.includes('disallowedTools')));
    assert.ok(result.unsupported.some((s) => s.includes('allowedTools')));
  });

  /**
   * 15 号票把 approvalTool 从"忽略并告警"升级成"拒绝拉起"。
   *
   * 立论与 windowsSandboxRefusal 同款：一个以为自己开了逐操作审批、实际跑在无审批
   * 状态下的 Codex Worker，是本项目所有失败形态里代价最高的一种——用户按"有人把关"
   * 的心理预期把危险操作交给它，而唯一的告知是一条无人值守时没人会看的事件。
   *
   * 这是**第二个执法点**（主执法点在 AgentSupervisor.startProcess），判据与它共用
   * `decideApprovalTool`，文案共用 `approvalRefusalError`。
   */
  it('approvalTool 不再进"已忽略"名单，而是直接拒绝拉起（15 号票）', () => {
    assert.throws(
      () =>
        buildPermissionArgs(
          { mode: 'accept-edits', approvalTool: 'mcp__coagenthub__approval_prompt' },
          { platform: 'linux', windowsSandbox: 'bypass' },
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

  it('where-supported 档下监督者压根不传 approvalTool，所以走不到那道闸门', () => {
    // 这条钉的是"两个执法点不会互相打架"：上层按策略决定传不传，
    // 下层只在真的收到了才拒。传不传的判据在 adapters/approval.ts，与这里同一个函数。
    const result = buildPermissionArgs(
      { mode: 'accept-edits' },
      { platform: 'linux', windowsSandbox: 'bypass' },
    );
    assert.equal(result.degradation, null);
    assert.ok(!result.unsupported.some((s) => s.includes('approvalTool')));
  });
});

/**
 * Windows 上的 refuse-create 闸门：21 号票顺带修·甲立、07 号票回写撤默认档。
 *
 * 立论不变：本项目已立的原则是「能力必须可声明为"没有"，严禁"设了没生效且不报错"」。
 * 变的是**默认档**——SPEC §2 约束 1 给"无沙箱"配的补偿手段（git worktree 弱隔离）
 * 已由 07 号票落地，默认值按票面回写标记从 refuse-create 改回 bypass。
 * refuse-create 档**保留**：worktree 是弱隔离而非强沙箱，"我不接受无沙箱的
 * Codex"的人需要这一档，且它是这个意思的唯一表达方式。
 *
 * 闸门落在**两处**，缺一不可：
 *   - `probe()`：这是监督者"把'这家用不了'的判断全部挡在建记录之前"的那个钩子。
 *     拦在这里才不会留下一条建了又立刻标成 error 的 Agent 记录——那条记录会让
 *     用户改完配置重试时撞上重名，属于最消耗信任的一类失败。
 *   - `buildPermissionArgs()`：`autoStart: false` 建的 Agent 不走 probe，被消息唤醒时
 *     直接进 start。没有这一道的话它会静默退化成 as-requested（每条命令以
 *     UAC helper 报错失败），又是一次"设了没生效"。
 *
 * 平台一律显式注入，不用 `skip: process.platform !== 'win32'`：那样写的话两条分支
 * 里永远只有一条被跑到，而"非 Windows 完全不受影响"正是本节要锁死的性质之一。
 */
describe('Windows 上的 refuse-create 闸门（21 号票立、07 号票回写撤默认档）', () => {
  it('07 号票回写：默认档改回 bypass，不写配置时 Windows 上 probe 放行', async () => {
    // 判据取自纯函数，与 createCodexAdapter 的默认值分别锁住，
    // 免得"函数与默认值各说一套"这种半截回写
    assert.equal(windowsSandboxRefusal({ platform: 'win32', windowsSandbox: 'bypass' }), null);
    const probe = await adapterWith({}, { windowsSandbox: undefined, platform: 'win32' }).probe();
    assert.equal(probe.available, true, 'worktree 弱隔离已落地，默认闸门按票面回写标记撤销');
  });

  it('纯函数判据不变：只在 win32 + refuse-create 这一组拒', () => {
    assert.equal(windowsSandboxRefusal({ platform: 'win32', windowsSandbox: 'refuse-create' }) !== null, true);
    assert.equal(windowsSandboxRefusal({ platform: 'win32', windowsSandbox: 'bypass' }), null);
    assert.equal(windowsSandboxRefusal({ platform: 'win32', windowsSandbox: 'as-requested' }), null);
    assert.equal(windowsSandboxRefusal({ platform: 'linux', windowsSandbox: 'refuse-create' }), null);
    assert.equal(windowsSandboxRefusal({ platform: 'darwin', windowsSandbox: 'refuse-create' }), null);
  });

  it('refuse-create 档下 probe 在 Windows 上判为不可用，理由给出两条出路并说清为什么没有沙箱', async () => {
    const probe = await adapterWith({}, { windowsSandbox: 'refuse-create', platform: 'win32' }).probe();

    assert.equal(probe.available, false, '显式选了 refuse-create 就不该放行');
    const reason = String(probe.reason);
    assert.match(reason, /refuse-create/, '要指名是哪一档触发的拒绝');
    // 出路一：接受 worktree 弱隔离作为补偿
    assert.match(reason, /windowsSandbox/, '要指名是哪个配置项');
    assert.match(reason, /"bypass"|bypass/, '要给出该写什么值');
    assert.match(reason, /COAGENTHUB_CODEX_WINDOWS_SANDBOX/, '环境变量那条路同样要给');
    // 出路二：换一家
    assert.match(reason, /claude-code/, '要给出"换用 Claude Code"这条出路');
    // 为什么 Windows 上没有沙箱
    assert.match(reason, /UAC/, '要说清沙箱为什么在 Windows 上拿不到');
    assert.match(reason, /worktree/, '要指名补偿手段是什么');
    assert.match(reason, /弱隔离/, '必须说清它是弱隔离而非强沙箱——这正是这一档存在的理由');
  });

  it('probe 的拒绝不去起任何进程——它是策略判断，与 CLI 装没装无关', async () => {
    await adapterWith({}, { windowsSandbox: 'refuse-create', platform: 'win32' }).probe();
    assert.deepEqual(readRecords(), [], '策略拒绝不该有任何调起记录');
  });

  it('start 也拦得住：autoStart=false 建的 Agent 被唤醒时不许静默退化成 as-requested', async () => {
    const { sink } = collector();
    await assert.rejects(
      () => adapterWith({}, { windowsSandbox: 'refuse-create', platform: 'win32' }).start(spec(), sink),
      (error: any) => {
        assert.equal(error.code, 'precondition_failed');
        assert.match(String(error.message), /windowsSandbox/);
        return true;
      },
    );
  });

  /**
   * 两个执法点必须给出**同一个**答案。
   *
   * 这条是回归：闸门一度排在 `mode === 'bypass'` / `mode === 'default'` 的提前 return
   * 之后，于是 probe 一律拒、buildPermissionArgs 只拒 accept-edits 与 plan——同一条策略
   * 在两个执法点各说一套，而那个"例外"唯一能生效的地方恰恰是绕过 probe 的
   * `autoStart: false` 唤醒路径，也就是说它是个洞而不是一项特性。
   *
   * 四档全覆盖，不是为了凑数：漏掉任何一档，那一档就会重新变成绕过口。
   */
  it('buildPermissionArgs 在 refuse-create 档下对**四档 mode 一视同仁**地抛错', () => {
    for (const mode of ['default', 'accept-edits', 'plan', 'bypass'] as const) {
      assert.throws(
        () => buildPermissionArgs({ mode }, { platform: 'win32', windowsSandbox: 'refuse-create' }),
        (error: any) => {
          assert.equal(error.code, 'precondition_failed', `${mode} 报了别的错误码`);
          // details 报请求的档位而不是推导出的 sandbox_mode：bypass / default 两档
          // 根本没有 sandbox_mode 可言，硬报一个就是在诊断信息里编事实
          assert.equal(error.details?.permissionMode, mode);
          return true;
        },
        `${mode} 下没有拦住——它会成为下一个绕过口`,
      );
    }
  });

  it('两个执法点判据一致：probe 拒的那套配置，参数拼装也一定拒', () => {
    // 判据只有一个函数，这条锁住"没人就地另写一份条件"。
    //
    // **先枚举完 12 组再断言，不要改回在循环里逐组 assert。** 逐组断言会撞上第一个
    // 不合就抛，于是失败信息只点名一组，读者会以为分叉只有一处。实测过这个差别：
    // 把闸门挪回提前 return 之后，真实分叉是 refuse-create×{default,bypass} 两组，
    // 而逐组断言的输出里只出现 default——少报了一半。
    //
    // 这与本仓库"禁止用带 limit 的列表做遍历或计数"是同一种病（见提交 b432014）：
    // 信息被静默截断，而截断后的结果看上去像是完整的。
    const divergences: string[] = [];
    for (const windowsSandbox of ['refuse-create', 'bypass', 'as-requested'] as const) {
      for (const mode of ['default', 'accept-edits', 'plan', 'bypass'] as const) {
        const probeRefuses = windowsSandboxRefusal({ platform: 'win32', windowsSandbox }) !== null;
        let argsRefuse = false;
        try {
          buildPermissionArgs({ mode }, { platform: 'win32', windowsSandbox });
        } catch {
          argsRefuse = true;
        }
        if (argsRefuse !== probeRefuses) {
          divergences.push(
            `windowsSandbox=${windowsSandbox} / mode=${mode}：probe拒=${probeRefuses} 参数拼装拒=${argsRefuse}`,
          );
        }
      }
    }
    assert.deepEqual(
      divergences,
      [],
      `probe 与参数拼装给出了不同答案，共 ${divergences.length} 组分叉：\n${divergences.join('\n')}`,
    );
  });

  it('显式写了 bypass 的路径照旧可用，且降级说明不因为加了闸门就被吞掉', async () => {
    const logs: string[] = [];
    const adapter = createCodexAdapter({
      command: process.execPath,
      commandArgs: [FAKE_CLI],
      windowsSandbox: 'bypass',
      platform: 'win32',
      env: {
        ...process.env,
        COAGENT_FAKE_CODEX_BEHAVIOR: JSON.stringify({ recordFile, stateFile }),
      },
      onLog: (m) => logs.push(m),
    });

    assert.equal((await adapter.probe()).available, true, '显式放权后不该再被闸门挡住');

    const { sink, waitFor } = collector();
    const session = await adapter.start(spec(), sink);
    openSessions.push(session);
    assert.match(
      logs.join('\n'),
      /降级/,
      '建 Agent 那一刻就要在守护进程日志里看到降级说明——做决定的人正在这一刻',
    );

    await session.send({ text: '干活' });
    const event = await waitFor(
      (e) => e.kind === 'error' && e.detail === 'sandbox_unavailable_on_platform',
      '降级的 error 事件',
    );
    assert.match(String((event as { message?: string }).message), /worktree|隔离/);
  });

  it('as-requested 仍然放行（"跑不成也不放权"是显式选择，不是默认值）', async () => {
    const probe = await adapterWith({}, { windowsSandbox: 'as-requested', platform: 'win32' }).probe();
    assert.equal(probe.available, true);
  });

  it('非 Windows 平台完全不受影响：默认档照样能 probe、能起会话、没有降级', async () => {
    const logs: string[] = [];
    const adapter = createCodexAdapter({
      command: process.execPath,
      commandArgs: [FAKE_CLI],
      platform: 'linux',
      env: {
        ...process.env,
        COAGENT_FAKE_CODEX_BEHAVIOR: JSON.stringify({ recordFile, stateFile }),
      },
      onLog: (m) => logs.push(m),
    });

    assert.equal((await adapter.probe()).available, true);

    const { sink, waitFor } = collector();
    const session = await adapter.start(spec(), sink);
    openSessions.push(session);
    await session.send({ text: '干活' });
    await waitFor((e) => e.kind === 'turn_end', '回合结束');

    assert.ok(!/降级/.test(logs.join('\n')), '非 Windows 上不该有任何降级说明');
    const args: string[] = readRecords()[0]!.argv;
    assert.ok(args.includes('sandbox_mode="workspace-write"'), `沙箱要照原样传下去：${args.join(' ')}`);
  });
});

describe('Codex 一次性进程形态（SPEC §6 退化路径）', () => {
  it('start 不起进程；第一条消息才起，回合结束后进程消失', async () => {
    const { sink, waitFor } = collector();
    const session = await adapterWith().start(spec(), sink);
    openSessions.push(session);

    assert.equal(session.pid, null, '一次性形态下 start 不该起进程');
    assert.equal(session.sessionId, null, 'thread id 要等 CLI 自己报出来');

    await session.send({ text: '第一条' });
    await waitFor((e) => e.kind === 'turn_end', '第一回合结束');

    assert.equal(readRecords().length, 1, '一个回合起一次 CLI');
    // 回合间隙 pid 为 null 是合法的（adapters/types.ts 的明文约定）
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(session.pid, null);
  });

  it('会话 id 从 thread.started 学来（Codex 指定不了，传进来的要被忽略）', async () => {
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
    assert.notEqual(event.sessionId, '内核编的-uuid', 'Codex 的 thread id 由它自己生成');
    assert.equal(session.sessionId, event.sessionId);
  });

  it('第二个回合一律 exec resume 续接，且回同一个 cwd（SPEC §2 约束 4）', async () => {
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
    assert.equal(records[0]!.threadId, records[1]!.threadId, '两轮必须是同一段会话');
    assert.ok(records[1]!.argv.includes('resume'), `实得 argv=${JSON.stringify(records[1]!.argv)}`);
    for (const record of records) {
      assert.equal(fs.realpathSync(record.cwd), fs.realpathSync(workDir), '每一轮都必须在原 cwd 里跑');
      assert.ok(record.argv.includes('--skip-git-repo-check'), '非 git 目录下没这个旗标会直接退出');
      assert.ok(!record.argv.includes('--full-auto'), '已废弃的旗标不许出现');
    }
  });

  it('提示词经 stdin 而不是 argv（Windows 上 argv 要过 cmd.exe，元字符无法安全转义）', async () => {
    const { sink, waitFor } = collector();
    const session = await adapterWith().start(spec(), sink);
    openSessions.push(session);

    const tricky = '把 100% 的 A&B 写进 report.md | 完事';
    await session.send({ text: tricky });
    await waitFor((e) => e.kind === 'turn_end', '回合结束');

    const record = readRecords()[0]!;
    assert.equal(record.prompt, tricky, '提示词必须一字不差地经 stdin 抵达');
    assert.ok(
      !record.argv.some((a: string) => a.includes('100%')),
      `提示词不该出现在 argv 里：${JSON.stringify(record.argv)}`,
    );
  });

  it('平台协议层拼进首个回合的 prompt（Codex 没有 --append-system-prompt），续接时不重发', async () => {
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

  /**
   * 这一条守的是一条**会挂死内核请求链**的性质，所以必须用一个真的慢回合来测。
   *
   * `AgentSupervisor.send` 是持着该 Agent 的锁 `await` 适配器的 `send` 的，而它的
   * 调用方是 `TaskService` 里的 `delegate_task` / `submit_task`——另一个 Agent 正在
   * 等响应的 MCP 工具调用。send 只要多等一秒，上游就多挂一秒。
   *
   * 用快回合（假 CLI 默认几百毫秒）测这条等于没测：等不等都很快就返回了。
   */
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

  it('排队的消息串行执行，绝不并发起第二个进程抢同一份会话存档', async () => {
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
        '进程必须串行，否则两个 codex 会抢同一份会话存档',
      );
    }
    assert.equal(records[1]!.resumed, true);
    assert.equal(records[2]!.resumed, true);
  });

  it('不支持打断：--interrupt 明确报错，不静默降级成排队', async () => {
    const { sink } = collector();
    const session = await adapterWith().start(spec(), sink);
    openSessions.push(session);
    await assert.rejects(
      () => session.send({ text: '停', interrupt: true }),
      (error: any) => error.code === 'precondition_failed' && /打断/.test(error.message),
    );
  });
});

/**
 * 07 号票任务 B（设计 §十五.3 的实测坑）：`codex exec` 会**继承父进程 stdin**
 * 并挂死等待（探测时实测吃了 8 分钟）。核对结论：内核侧已挡住，等效
 * `< /dev/null` 的是两件套，缺一不可——
 *   - spawn.ts 的 spawnCli 两条路径都 `stdio: ['pipe','pipe','pipe']`：
 *     子进程拿到独立管道，绝不是父进程的 stdin；
 *   - adapter.ts 的 spawnTurn 起进程后立刻 `child.stdin?.end(prompt)`：
 *     prompt 写完即 EOF（execCli 探测路径同样 stdin.end()）。
 * 哪一端退化（stdio 改成 inherit、或漏了 end()），真 CLI 都会挂死在等 stdin。
 * 假 CLI 的 stdinDeadlineMs 探针为此而设：期限内等不到 EOF 就记一条
 * stdinTimedOut 并 exit(7)，让用例立刻红且带诊断，而不是挂到超时才报
 * "等回合结束超时"。
 */
describe('Codex 子进程的 stdin 必须被关闭（07 号票任务 B）', () => {
  it('prompt 经独立管道送达并立刻 EOF：不继承父进程 stdin，回合不挂死', async () => {
    const { sink, waitFor } = collector();
    const session = await adapterWith({ stdinDeadlineMs: 5000 }).start(spec(), sink);
    openSessions.push(session);

    let exited = false;
    void session.exited.then(() => {
      exited = true;
    });

    await session.send({ text: '干活' });
    await waitFor((e) => e.kind === 'turn_end', '回合结束', 10_000);

    const records = readRecords();
    assert.equal(records.length, 1, '一个回合起一次 CLI');
    assert.equal(records[0]!.prompt, '干活', 'prompt 必须经 stdin 管道送达');
    assert.ok(
      !records.some((r) => r.stdinTimedOut),
      '子进程在期限内没等到 stdin EOF——stdio 被改成继承或漏了 end()，真 CLI 会在这里挂死',
    );
    assert.equal(exited, false, '回合正常收尾，会话不该崩');
  });
});

describe('Codex 归一化事件与 Claude 同构', () => {
  it('文本 / 思考 / 工具调用 / 工具结果 / 回合结束都出得来', async () => {
    const { sink, waitFor, events } = collector();
    const session = await adapterWith({ emitCommand: true, emitReasoning: true }).start(spec(), sink);
    openSessions.push(session);

    await session.send({ text: '跑个命令' });
    await waitFor((e) => e.kind === 'turn_end', '回合结束');

    const kinds = events.map((e) => e.kind);
    for (const expected of ['session', 'thinking', 'tool_use', 'tool_result', 'text', 'turn_end']) {
      assert.ok(kinds.includes(expected as NormalizedEvent['kind']), `缺 ${expected}；实得 ${kinds.join(',')}`);
    }
  });

  it('命令失败按 status/exit_code 判定，不看输出文案', async () => {
    const { sink, waitFor } = collector();
    const session = await adapterWith({ emitCommand: true, commandFails: true }).start(spec(), sink);
    openSessions.push(session);

    await session.send({ text: '跑个会失败的命令' });
    const result = await waitFor((e) => e.kind === 'tool_result', '工具结果');
    assert.equal(result.kind, 'tool_result');
    if (result.kind !== 'tool_result') return;
    assert.equal(result.isError, true);
  });

  it('平台错误条目归一化成 error，不会伪装成 Agent 的发言', async () => {
    const { sink, waitFor, events } = collector();
    const session = await adapterWith({ emitErrorItem: true }).start(spec(), sink);
    openSessions.push(session);

    await session.send({ text: '你好' });
    // detail 认得出来源：Windows 上还会有一条沙箱降级的 error，两者不能混
    const error = await waitFor(
      (e) => e.kind === 'error' && e.detail === 'codex_error_item',
      'Codex 错误条目',
    );
    assert.equal(error.kind, 'error');
    if (error.kind !== 'error') return;
    assert.match(error.message, /Model metadata/);
    assert.ok(
      !events.some((e) => e.kind === 'text' && /Model metadata/.test(e.text)),
      '平台错误绝不能作为助手文本入库',
    );
  });

  it('额度耗尽走 rate_limit 通道（SPEC §2 约束 2 的一等故障态）', async () => {
    const { sink, waitFor } = collector();
    const session = await adapterWith({ turnFailed: "You've hit your usage limit." }).start(spec(), sink);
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

describe('Codex 会话终止的语义（12/14 号票最容易写错的一条）', () => {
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

  it('回合失败（turn.failed，退出码 1）也不算会话挂了：会话还能续', async () => {
    // 这是"成败认权威字段"的另一面：退出码 1 可能只是这一轮被模型拒了，
    // 拿它去触发 resume 重试只会再失败一次，白烧重试上限。
    const { sink, waitFor } = collector();
    const session = await adapterWith({ turnFailed: 'model not supported' }).start(spec(), sink);
    openSessions.push(session);

    let exited = false;
    void session.exited.then(() => {
      exited = true;
    });

    await session.send({ text: '干活' });
    const end = await waitFor((e) => e.kind === 'turn_end', 'turn_end');
    assert.equal(end.kind, 'turn_end');
    if (end.kind === 'turn_end') assert.equal(end.ok, false);
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(exited, false, 'turn.failed 是回合失败，不是进程崩溃');
  });

  it('回合中途进程没了（没等到终结事件）才兑现 exited，且 intentional=false', async () => {
    const { sink } = collector();
    const session = await adapterWith({ crashOnTurn: 1 }).start(spec(), sink);
    openSessions.push(session);

    await session.send({ text: '干活' });
    const exit = await session.exited;
    assert.equal(exit.intentional, false, '意外退出必须让监督者看得见');
    assert.equal(exit.code, 9);
  });

  it('回合中途报了额度错误、随后进程崩掉 —— 仍然算崩，exited 必须兑现', async () => {
    // 这条守的是"回合终结的判据不能从事件 kind 反推"：rate_limit 既可能来自
    // turn.failed（是终结），也可能来自回合中途的一行错误（不是终结）。
    // 反推的话，中途报一次 429 之后进程真崩了会被当成"正常结束"，
    // exited 永不兑现，监督者从此不知道这个 Agent 已经没了。
    const { sink, waitFor } = collector();
    const session = await adapterWith({
      emitTopLevelError: '429 too many requests',
      crashOnTurn: 1,
    }).start(spec(), sink);
    openSessions.push(session);

    await session.send({ text: '干活' });
    await waitFor((e) => e.kind === 'rate_limit', '中途的额度事件');
    const exit = await session.exited;
    assert.equal(exit.intentional, false, '中途的 rate_limit 不该把崩溃掩盖成正常收尾');
    assert.equal(exit.code, 9);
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

  it('回合卡住时 stop() 精确按 pid 杀掉进程树，不会永远挂着', async () => {
    const { sink } = collector();
    const session = await adapterWith({ ignoreStdinEnd: true, ignoreSigterm: true }).start(spec(), sink);
    openSessions.push(session);

    await session.send({ text: '会卡住的一条' });
    await new Promise((r) => setTimeout(r, 300));
    assert.ok(session.pid !== null, '卡住的回合应当有活进程');

    const before = Date.now();
    const exit = await session.stop({ timeoutMs: 300 });
    assert.equal(exit.intentional, true);
    assert.ok(Date.now() - before < 8000, `stop 花了 ${Date.now() - before}ms，说明升级路径没生效`);
  });

  it('普通 stop 的整树终止无法确认时显式失败，不得仍 finish 成功', async () => {
    const injected = new CoagentError('internal', 'simulated codex process-tree failure');
    const { sink } = collector();
    const session = await adapterWith(
      { ignoreStdinEnd: true, ignoreSigterm: true },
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
    // 显式放权：不然 start 会先撞上 Windows 沙箱闸门，这条用例就验不到"CLI 没装"了
    const adapter = createCodexAdapter({
      command: 'codex-that-does-not-exist-xyz',
      windowsSandbox: 'bypass',
    });
    const { sink } = collector();
    const session = await adapter.start(spec(), sink);
    openSessions.push(session);
    await assert.rejects(
      () => session.send({ text: '你好' }),
      (error: any) => error.code === 'precondition_failed' && /codex-that-does-not-exist-xyz/.test(error.message),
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

describe('Codex 内核工具面注入（SPEC §10）', () => {
  it('MCP 端点经 -c mcp_servers.<名字>.url 注入（Codex 没有 --mcp-config）', async () => {
    const { sink, waitFor } = collector();
    const session = await adapterWith().start(
      spec({
        mcpConfig: { mcpServers: { coagenthub: { type: 'http', url: 'http://127.0.0.1:1/mcp/tok_x' } } },
      }),
      sink,
    );
    openSessions.push(session);

    await session.send({ text: '你好' });
    await waitFor((e) => e.kind === 'turn_end', '回合结束');

    const record = readRecords()[0]!;
    assert.equal(record.mcpUrl, 'http://127.0.0.1:1/mcp/tok_x');
    const index = record.argv.indexOf('-c');
    assert.ok(index >= 0, `argv 里应有 -c 覆写：${JSON.stringify(record.argv)}`);
  });

  it('给了 MCP 配置却取不出端点时报错误事件，而不是安静地少一套工具', async () => {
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
});
