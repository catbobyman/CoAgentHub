import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createCodexAdapter } from '../../src/kernel/adapters/codex/adapter.js';
import { resolveExecutable } from '../../src/kernel/adapters/spawn.js';
import { removeTempDir } from '../helpers/tmpdir.js';
import type { AgentSession, NormalizedEvent } from '../../src/kernel/adapters/types.js';

/**
 * 打在**真** Codex CLI 上的验证。
 *
 * ## 为什么绝大多数用例不在这里
 *
 * SPEC §2 约束 2：订阅额度按账号共享、耗尽是一等故障态。本机的 `codex` 与
 * `claude` 不同——它**是登录着的**（`codex login status` = Logged in using ChatGPT），
 * 所以真实端到端跑得通，但每跑一次都在花用户的钱。适配器的行为面（崩溃重启、
 * 退化路径、额度事件、优雅终止、强杀升级）一律打在假 CLI 上
 * （codex-adapter.test.ts / codex-supervisor.test.ts）。
 *
 * 这里只留真 CLI 才能回答的两个问题：
 *   **我们拼的命令行，真的那个二进制认不认；它真的吐出来的 JSON，我们的归一化解不解得开。**
 *
 * ## 两档
 *
 * 1. 默认就跑的那档**不发起任何模型调用**（`--version` + `login status`），零成本。
 * 2. 真发消息的那档要显式开 `COAGENTHUB_TEST_REAL_CODEX=1` 才跑——
 *    否则每次 `npm test` 都在烧订阅额度，这是不可接受的。
 *    那一档一次跑**两个回合**（新会话 + resume），刻意不多。
 *
 * ## 本文件里那些"实测形状"的采集来源
 *
 * codex-cli 0.145.0 / win32 / ChatGPT 登录态。normalize.ts 与 fake-codex-cli.mjs 里
 * 出现的每一种事件形状都来自这台机器上的实跑采样，不是照文档编的——
 * 官方文档域名本项目按纪律不抓取，且 001 号调研的 Codex 部分已被本次实测更正多处
 * （最典型的是 `--full-auto`：它没有被删除，而是废弃后仍然可用并打一行警告）。
 */

const REAL_ENABLED = process.env.COAGENTHUB_TEST_REAL_CODEX === '1';
const COMMAND = process.env.COAGENTHUB_CODEX_COMMAND ?? 'codex';
const INSTALLED = resolveExecutable(COMMAND) !== null;

let workDir: string;
let openSessions: AgentSession[] = [];

before(() => {
  workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent-codexreal-'));
});

after(async () => {
  // 精确清理我们自己起的那几个进程；绝不做批量杀进程
  for (const session of openSessions) {
    await session.stop({ timeoutMs: 3000 }).catch(() => undefined);
  }
  openSessions = [];
  removeTempDir(workDir);
});

/**
 * `windowsSandbox: 'bypass'` 是显式的，不是抄默认值：21 号票顺带修·甲之后默认档是
 * "在 Windows 上拒绝创建 Codex Agent"，而本机就是 Windows。这里要验的是"真二进制
 * 认不认我们拼的命令行"，所以必须先按真实用户的做法显式放权，否则连 probe 都过不去。
 */
const adapter = () => createCodexAdapter({ command: COMMAND, windowsSandbox: 'bypass' });

describe('真 Codex：零成本的探测', { skip: !INSTALLED && '本机未安装 codex' }, () => {
  it('probe 认出真的 Codex 并报出版本号（不发起模型调用）', async () => {
    const probe = await adapter().probe();
    assert.equal(probe.available, true, probe.reason ?? '');
    assert.match(probe.version ?? '', /^\d+\.\d+\.\d+$/);
  });

  it('PATH 上解析到的是可执行的那一个（npm 在同目录放了个同名 sh 脚本）', () => {
    const resolved = resolveExecutable(COMMAND)!;
    if (process.platform === 'win32') {
      assert.match(
        path.extname(resolved).toLowerCase(),
        /\.(cmd|bat|exe|com)$/,
        `Windows 上解析到了无扩展名的 sh 脚本，spawn 必然失败：${resolved}`,
      );
    }
    assert.ok(fs.statSync(resolved).isFile());
  });
});

describe(
  '真 Codex：真实命令行与真实 JSONL',
  {
    skip: !INSTALLED
      ? '本机未安装 codex'
      : !REAL_ENABLED
        ? '需显式设 COAGENTHUB_TEST_REAL_CODEX=1 才跑（会消耗 ChatGPT 订阅额度）'
        : false,
  },
  () => {
    it('命令行被真二进制接受，真实输出被归一化，resume 续回同一段会话', async () => {
      const events: NormalizedEvent[] = [];
      // 用的就是生产默认策略（accept-edits）：Windows 上会走沙箱降级那条路，
      // 正好把"降级之后的命令行真二进制认不认"一并验掉。
      const session = await adapter().start(
        { agentId: 'agt_real_codex', cwd: workDir, session: { mode: 'new' }, permission: { mode: 'accept-edits' } },
        (event) => events.push(event),
      );
      openSessions.push(session);

      const waitFor = async (match: (e: NormalizedEvent) => boolean, label: string): Promise<void> => {
        const deadline = Date.now() + 240_000;
        while (Date.now() < deadline) {
          if (events.some(match)) return;
          await new Promise((r) => setTimeout(r, 250));
        }
        assert.fail(`等待「${label}」超时；已收到：${events.map((e) => e.kind).join(',')}`);
      };

      // ---- 第一个回合：新会话 ----
      await session.send({ text: 'Reply with exactly one word: OK. Do not run any commands.' });

      await waitFor((e) => e.kind === 'session', 'session（真实 thread.started）');
      const sessionEvent = events.find((e) => e.kind === 'session')!;
      assert.equal(sessionEvent.kind, 'session');
      if (sessionEvent.kind === 'session') {
        // Codex 的 thread id 是它自己生成的 UUIDv7，内核指定不了
        assert.match(sessionEvent.sessionId, /^[0-9a-f-]{36}$/i);
        assert.equal(session.sessionId, sessionEvent.sessionId);
        // 实测：事件流里没有 cwd，如实报 null（上层的 cwd 核对会因此跳过）
        assert.equal(sessionEvent.cwd, null);
      }

      await waitFor((e) => e.kind === 'turn_end' || e.kind === 'rate_limit', '第一个回合收尾');

      const unrecognized = events.filter((e) => e.kind === 'unrecognized');
      assert.equal(
        unrecognized.length,
        0,
        `真实输出里出现了归一化认不出的行，说明该升级适配器：${JSON.stringify(unrecognized.slice(0, 3))}`,
      );

      const firstEnd = events.find((e) => e.kind === 'turn_end');
      if (firstEnd?.kind === 'turn_end') {
        assert.equal(firstEnd.ok, true, `真实回合应当成功：${firstEnd.text}`);
        assert.ok(events.some((e) => e.kind === 'text'), '应当收到模型的真实回复');
      }

      // 一次性形态：回合结束后进程会退掉，但会话仍然有效（**exited 不该被兑现**）。
      //
      // 实测的一个真实差异：真 codex 发完 `turn.completed` **之后**还要落会话存档、
      // 收尾遥测，进程要再活几百毫秒到几秒。所以这里是轮询而不是睡一小会儿——
      // 前者验的是"进程确实会退"，后者只是在赌它退得够快。
      let exited = false;
      void session.exited.then(() => {
        exited = true;
      });
      const pidDeadline = Date.now() + 30_000;
      while (session.pid !== null && Date.now() < pidDeadline) {
        await new Promise((r) => setTimeout(r, 200));
      }
      assert.equal(session.pid, null, '一次性形态下回合跑完进程必须退掉，不能常驻');
      assert.equal(exited, false, '正常回合收尾绝不能兑现 exited（会被监督者当成崩溃）');

      // ---- 第二个回合：resume 续接同一段会话 ----
      const threadId = session.sessionId;
      const before = events.length;
      await session.send({ text: 'Reply with exactly one word: SECOND. Do not run any commands.' });
      await waitFor(
        (e) => e.kind === 'turn_end' && events.indexOf(e) >= before,
        '第二个回合收尾',
      );

      assert.equal(session.sessionId, threadId, 'resume 之后必须还是同一段会话');
      const secondSession = events.slice(before).find((e) => e.kind === 'session');
      if (secondSession?.kind === 'session') {
        assert.equal(secondSession.sessionId, threadId, 'thread.started 应当报回同一个 id');
      }
      assert.equal(
        events.filter((e) => e.kind === 'unrecognized').length,
        0,
        'resume 那条路径上也不该有认不出来的行',
      );

      const exit = await session.stop({ timeoutMs: 3000 });
      assert.equal(exit.intentional, true);
    });
  },
);
