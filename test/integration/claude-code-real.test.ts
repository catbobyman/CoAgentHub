import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createClaudeCodeAdapter } from '../../src/kernel/adapters/claude-code/adapter.js';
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

      await waitFor(
        (e) => e.kind === 'turn_end' || e.kind === 'error' || e.kind === 'rate_limit',
        '回合收尾',
      );
      assert.equal(
        events.filter((e) => e.kind === 'unrecognized').length,
        0,
        `真实输出里出现了归一化认不出的行，说明该升级适配器：` +
          JSON.stringify(events.filter((e) => e.kind === 'unrecognized').slice(0, 3)),
      );

      const { loggedIn } = await authStatus();
      if (loggedIn) {
        // 只有登录了才谈得上"模型真的答了话"
        assert.ok(
          events.some((e) => e.kind === 'text'),
          '已登录时应当收到助手文本',
        );
        const end = events.find((e) => e.kind === 'turn_end');
        assert.ok(end && end.kind === 'turn_end' && end.ok, '已登录时回合应当成功');
      }

      // 常驻：一个回合之后进程还活着，能接第二条
      assert.ok(session.pid !== null, '回合结束后常驻进程应仍然存活');

      const exit = await session.stop({ timeoutMs: 15_000 });
      assert.equal(exit.intentional, true);
    });
  },
);
