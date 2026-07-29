import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createClaudeCodeAdapter } from '../../src/kernel/adapters/claude-code/adapter.js';
import { RATE_LIMIT_UNPARSED } from '../../src/kernel/adapters/claude-code/normalize.js';
import { removeTempDir } from '../helpers/tmpdir.js';
import { resolveExecutable } from '../../src/kernel/adapters/spawn.js';
import type { AgentSession, NormalizedEvent } from '../../src/kernel/adapters/types.js';

/**
 * 打在**真** Claude Code 上的验证。
 *
 * ## 为什么绝大多数用例不在这里
 *
 * SPEC §2 约束 2：订阅额度按账号共享、耗尽是一等故障态。每跑一次真的 `claude`
 * 都在烧用户的额度，因此适配器的行为面（崩溃重启、resume、额度事件、优雅终止）
 * 一律打在假 CLI 上（claude-code-adapter.test.ts）。这里只留真 CLI 才能回答的问题：
 * **我们拼的命令行，真的那个二进制认不认；它真的吐出来的 JSON，我们的归一化解不解得开。**
 *
 * ## 两档
 *
 * 1. 默认就跑的那档**不发起任何模型调用**（只 `--version`），零成本。
 * 2. 真发消息的那档要显式开 `COAGENTHUB_TEST_REAL_CLAUDE=1` 才跑——
 *    否则每次 `npm test` 都在烧订阅额度，这是不可接受的。
 */

const REAL_ENABLED = process.env.COAGENTHUB_TEST_REAL_CLAUDE === '1';
const COMMAND = process.env.COAGENTHUB_CLAUDE_COMMAND ?? 'claude';
const INSTALLED = resolveExecutable(COMMAND) !== null;

let workDir: string;
let scratchDir: string;
let openSessions: AgentSession[] = [];

before(() => {
  workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent-real-cwd-'));
  scratchDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent-real-scratch-'));
});

after(async () => {
  // 精确清理我们自己起的那几个进程；绝不做批量杀进程
  for (const session of openSessions) {
    await session.stop({ timeoutMs: 3000 }).catch(() => undefined);
  }
  openSessions = [];
  removeTempDir(workDir);
  removeTempDir(scratchDir);
});

const adapter = () => createClaudeCodeAdapter({ command: COMMAND, scratchDir });

/** 读一次登录态。`claude auth status` 是本地查询，不发模型请求。 */
function authStatus(): Promise<{ loggedIn: boolean }> {
  return new Promise((resolve) => {
    execFile(COMMAND, ['auth', 'status'], { timeout: 30_000, windowsHide: true }, (error, stdout) => {
      if (error) return resolve({ loggedIn: false });
      try {
        resolve(JSON.parse(String(stdout)));
      } catch {
        resolve({ loggedIn: false });
      }
    });
  });
}

describe('真 Claude Code：零成本的探测', { skip: !INSTALLED && '本机未安装 claude' }, () => {
  it('probe 认出真的 Claude Code 并报出版本号（不发起模型调用）', async () => {
    const probe = await adapter().probe();
    assert.equal(probe.available, true, probe.reason ?? '');
    assert.match(probe.version ?? '', /^\d+\.\d+\.\d+$/);
  });
});

describe(
  '真 Claude Code：常驻进程与真实 stream-json',
  {
    skip: !INSTALLED
      ? '本机未安装 claude'
      : !REAL_ENABLED
        ? '需显式设 COAGENTHUB_TEST_REAL_CLAUDE=1 才跑（会消耗订阅额度）'
        : false,
  },
  () => {
    it('真实命令行被接受，真实输出被归一化，进程在回合之间存活', async () => {
      // 未登录时跑这条是**有害**的：CLI 会在认证那一步就短路，
      // 额度事件、工具调用、真实回合统统不出现，于是"零条 unrecognized"
      // 之类的断言全部空转通过，把缺口盖住。历史上正是这样漏掉了
      // rate_limit_event 归一化缺失（11 号票整张票的输入）。
      const auth = await authStatus();
      assert.ok(
        auth.loggedIn,
        '本机 claude 未登录：未登录状态下这条真实验证会空转通过并掩盖缺陷，拒绝以此充当证据。' +
          '请先登录，或不要设 COAGENTHUB_TEST_REAL_CLAUDE=1。',
      );

      const events: NormalizedEvent[] = [];
      const session = await adapter().start(
        {
          agentId: 'agt_real',
          cwd: workDir,
          session: { mode: 'new' },
          permission: { mode: 'plan' },
          // plan 模式 + 极短提示词，把这次真实调用的开销压到最低
        },
        (event) => events.push(event),
      );
      openSessions.push(session);

      const waitFor = async (match: (e: NormalizedEvent) => boolean, label: string): Promise<void> => {
        const deadline = Date.now() + 120_000;
        while (Date.now() < deadline) {
          if (events.some(match)) return;
          await new Promise((r) => setTimeout(r, 200));
        }
        assert.fail(`等待「${label}」超时；已收到：${events.map((e) => e.kind).join(',')}`);
      };

      await session.send({ text: 'reply with the single word: ok' });

      // 这两条与登录态无关：认证失败时 CLI 照样先发 init、最后发 result。
      // 也就是说即使没登录，本用例仍然验到了"命令行被接受 + 真实输出解得开"。
      await waitFor((e) => e.kind === 'session', 'session（真实 system/init）');
      const sessionEvent = events.find((e) => e.kind === 'session')!;
      assert.equal(sessionEvent.kind, 'session');
      if (sessionEvent.kind === 'session') {
        assert.equal(
          fs.realpathSync(sessionEvent.cwd!),
          fs.realpathSync(workDir),
          'SPEC §2 约束 4：CLI 必须真的跑在我们指定的目录里',
        );
        assert.equal(sessionEvent.sessionId, session.sessionId, '我们预先指定的会话 id 应被采纳');
      }

      // 注意别把普通的 rate_limit 当成"回合结束"：真实输出里每回合刚开头就会播报
      // 一条 `rate_limit_event`（status=allowed），拿它当收尾信号会让断言在
      // 模型还没开口时就往下跑，症状是"已登录却收不到助手文本"。只有确认耗尽
      // （exhausted）才是真的没有后文了。
      await waitFor(
        (e) =>
          e.kind === 'turn_end' ||
          e.kind === 'error' ||
          (e.kind === 'rate_limit' && e.exhausted),
        '回合收尾',
      );
      assert.equal(
        events.filter((e) => e.kind === 'unrecognized').length,
        0,
        `真实输出里出现了归一化认不出的行，说明该升级适配器：` +
          JSON.stringify(events.filter((e) => e.kind === 'unrecognized').slice(0, 3)),
      );

      // 失败时必须把收到了什么一并说出来：真 CLI 的用例跑一次要花额度，
      // 一条只说"应当收到助手文本"的断言会逼人再烧一次去看到底收到了什么。
      const summary = (): string =>
        JSON.stringify(
          events.map((e) =>
            e.kind === 'turn_end'
              ? { kind: e.kind, ok: e.ok, reason: e.reason, text: e.text?.slice(0, 200) ?? null }
              : e.kind === 'text' || e.kind === 'thinking'
                ? { kind: e.kind, text: e.text.slice(0, 200) }
                : e.kind === 'tool_use'
                  ? { kind: e.kind, name: e.name }
                  : e,
          ),
        );
      assert.ok(
        events.some((e) => e.kind === 'text'),
        `已登录时应当收到助手文本；实际收到：${summary()}`,
      );
      const end = events.find((e) => e.kind === 'turn_end');
      assert.ok(
        end && end.kind === 'turn_end' && end.ok,
        `已登录时回合应当成功；实际收到：${summary()}`,
      );

      // 额度事件只在已登录时才出现，所以这条断言只有在登录后才有意义。
      // 不硬性要求它出现（CLI 不保证每回合都播报），但只要出现就必须解得开。
      //
      // 只认哨兵分类，不去断言"必须有 quota"：额度真的耗尽时走的是按文案匹配那条路
      // （detectExhaustedQuota），它本来就没有结构化快照。拿 quota 是否为空当判据，
      // 会在真正额度耗尽的那一刻误报成"字段漂移"。
      const drifted = events.filter(
        (e) => e.kind === 'rate_limit' && e.reason === RATE_LIMIT_UNPARSED,
      );
      assert.deepEqual(
        drifted,
        [],
        `额度事件的 rate_limit_info 读不出来了，11 号票的输入已断供：${JSON.stringify(drifted)}`,
      );

      // 常驻：一个回合之后进程还活着，能接第二条
      assert.ok(session.pid !== null, '回合结束后常驻进程应仍然存活');

      const exit = await session.stop({ timeoutMs: 15_000 });
      assert.equal(exit.intentional, true);
    });
  },
);
