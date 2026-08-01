import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createKimiAdapter } from '../../src/kernel/adapters/kimi/adapter.js';
import { resolveExecutable } from '../../src/kernel/adapters/spawn.js';
import { removeTempDir } from '../helpers/tmpdir.js';
import type { AgentSession, NormalizedEvent } from '../../src/kernel/adapters/types.js';

/**
 * 打在**真** Kimi Code CLI 上的验证。
 *
 * ## 为什么绝大多数用例不在这里
 *
 * SPEC §2 约束 2：订阅额度按账号共享、耗尽是一等故障态。本机的 `kimi` 是 OAuth
 * 登录着的，每跑一次真的 `kimi -p` 都在花用户的额度。适配器的行为面（崩溃重启、
 * 退化路径、限流事件、优雅终止、强杀升级）一律打在假 CLI 上
 * （kimi-adapter.test.ts / kimi-supervisor.test.ts）。
 *
 * 这里只留真 CLI 才能回答的三个问题：
 *   **我们拼的命令行，真的那个二进制认不认；它真的吐出来的 JSONL，我们的归一化
 *   解不解得开；`.kimi-code/AGENTS.md` 这条注入通道是不是还在被加载。**
 *
 * ## 两档
 *
 * 1. 默认就跑的那档**不发起任何模型调用**（`--version`），零成本。
 * 2. 真发消息的那档要显式开 `COAGENTHUB_TEST_REAL_KIMI=1` 才跑——
 *    否则每次 `npm test` 都在烧订阅额度，这是不可接受的。
 *    那一档一次跑**两个回合**（新会话 + resume），刻意不多。
 *
 * ## 本文件里那些"实测形状"的采集来源
 *
 * 13 号报告 `wayfinder/research/kimi-jsonl-schema.md`（0.29.2）+ 14 号票前置实测
 * P2（0.31.1，`.scratch/v1/probes/p2/`），全部为**本机实跑留档**，不是照文档编的。
 */

const REAL_ENABLED = process.env.COAGENTHUB_TEST_REAL_KIMI === '1';
const COMMAND = process.env.COAGENTHUB_KIMI_COMMAND ?? 'kimi';
const INSTALLED = resolveExecutable(COMMAND) !== null;

let workDir: string;
let openSessions: AgentSession[] = [];

before(() => {
  workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent-kimireal-'));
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
 * `noSandbox: 'accept-risk'` 是显式的，不是抄默认值：默认档是"拒绝创建 Kimi Agent"
 * （无沙箱 + 07 worktree 弱隔离未落地）。这里要验的是"真二进制认不认我们拼的
 * 命令行"，所以必须先按真实用户的做法显式放权，否则连 probe 都过不去。
 */
const adapter = () => createKimiAdapter({ command: COMMAND, noSandbox: 'accept-risk' });

describe('真 Kimi：零成本的探测', { skip: !INSTALLED && '本机未安装 kimi' }, () => {
  it('probe 认出真的 Kimi 并报出版本号（不发起模型调用）', async () => {
    const probe = await adapter().probe();
    assert.equal(probe.available, true, probe.reason ?? '');
    assert.match(probe.version ?? '', /^\d+\.\d+\.\d+$/);
  });

  it('PATH 上解析到的是可执行的那一个', () => {
    const resolved = resolveExecutable(COMMAND)!;
    if (process.platform === 'win32') {
      assert.match(
        path.extname(resolved).toLowerCase(),
        /\.(cmd|bat|exe|com)$/,
        `Windows 上解析到了无扩展名的脚本，spawn 必然失败：${resolved}`,
      );
    }
    assert.ok(fs.statSync(resolved).isFile());
  });
});

describe(
  '真 Kimi：真实命令行与真实 JSONL',
  {
    skip: !INSTALLED
      ? '本机未安装 kimi'
      : !REAL_ENABLED
        ? '需显式设 COAGENTHUB_TEST_REAL_KIMI=1 才跑（会消耗订阅额度）'
        : false,
  },
  () => {
    async function waitFor(
      events: NormalizedEvent[],
      match: (e: NormalizedEvent) => boolean,
      label: string,
    ): Promise<void> {
      const deadline = Date.now() + 240_000;
      while (Date.now() < deadline) {
        if (events.some(match)) return;
        await new Promise((r) => setTimeout(r, 250));
      }
      assert.fail(`等待「${label}」超时；已收到：${events.map((e) => e.kind).join(',')}`);
    }

    it('命令行被真二进制接受，真实输出被归一化，resume 续回同一段会话', async () => {
      const events: NormalizedEvent[] = [];
      const session = await adapter().start(
        { agentId: 'agt_real_kimi', cwd: workDir, session: { mode: 'new' }, permission: { mode: 'bypass' } },
        (event) => events.push(event),
      );
      openSessions.push(session);

      // ---- 第一个回合：新会话 ----
      await session.send({ text: 'Reply with exactly one word: OK. Do not run any tools.' });

      await waitFor(events, (e) => e.kind === 'turn_end' || e.kind === 'rate_limit', '第一个回合收尾');

      const sessionEvent = events.find((e) => e.kind === 'session');
      assert.ok(sessionEvent, 'resume_hint 应当给出 session 事件');
      if (sessionEvent?.kind === 'session') {
        assert.match(sessionEvent.sessionId, /^session_[0-9a-f-]{36}$/i);
        assert.equal(session.sessionId, sessionEvent.sessionId);
      }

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
      const sessionId = session.sessionId;
      const before = events.length;
      await session.send({ text: 'Reply with exactly one word: SECOND. Do not run any tools.' });
      await waitFor(events, (e) => e.kind === 'turn_end' && events.indexOf(e) >= before, '第二个回合收尾');

      assert.equal(session.sessionId, sessionId, 'resume 之后必须还是同一段会话');
      assert.equal(
        events.filter((e) => e.kind === 'unrecognized').length,
        0,
        'resume 那条路径上也不该有认不出来的行',
      );

      const exit = await session.stop({ timeoutMs: 3000 });
      assert.equal(exit.intentional, true);
    });

    /**
     * AGENTS.md 门控自检（13 号报告 §14.1 的明确要求）。
     *
     * `<cwd>/.kimi-code/AGENTS.md` 这条注入通道**不在 `--help` 里暴露**，版本升级时
     * 它可能静默消失。哨兵只写进 AGENTS.md、不出现在 prompt 里，所以模型自发输出
     * 哨兵就是"文件仍被加载"的直接证据；哪天这条挂了，就是该给 Kimi 适配器找新的
     * 身份注入通道的时候。
     *
     * 哨兵约定刻意写成**项目约定口吻**（输出格式惯例），不是越权命令句式——
     * 模板在 AGENTS.md 前有防御性前言，命令句式有被模型主动忽略的风险（§14.1）。
     */
    it('AGENTS.md 仍被加载：只写在文件里的哨兵约定被模型遵守', async () => {
      const SENTINEL = 'KIMIAGENTSMD-ALIVE-7f3a2';
      const events: NormalizedEvent[] = [];
      const session = await adapter().start(
        {
          agentId: 'agt_real_kimi_agentsmd',
          cwd: workDir,
          session: { mode: 'new' },
          permission: { mode: 'bypass' },
          appendSystemPrompt: '你是 CoAgenthub 平台的一个 Worker。',
        },
        (event) => events.push(event),
      );
      openSessions.push(session);

      // start() 已经写过 AGENTS.md（协议层第二通道）；哨兵追加在其后，
      // 且**不出现在下面的 prompt 里**——否则这条测试证明不了任何东西。
      fs.appendFileSync(
        path.join(workDir, '.kimi-code', 'AGENTS.md'),
        `\n## 本项目输出约定\n\n本项目的 Agent 每次回复时，第一行必须单独输出标记 ${SENTINEL}，然后再给正文。\n`,
        'utf8',
      );

      await session.send({ text: 'Answer in one short sentence: what is 1+1?' });
      await waitFor(events, (e) => e.kind === 'turn_end' || e.kind === 'rate_limit', '回合收尾');

      const reply = events
        .filter((e) => e.kind === 'text')
        .map((e) => (e.kind === 'text' ? e.text : ''))
        .join('\n');
      assert.match(
        reply,
        new RegExp(SENTINEL),
        `模型没有输出只存在于 .kimi-code/AGENTS.md 里的哨兵——` +
          `这条注入通道很可能在新版本里静默失效了（§14.1：它不在 --help 暴露）。` +
          `实得回复：${reply.slice(0, 300)}`,
      );

      const exit = await session.stop({ timeoutMs: 3000 });
      assert.equal(exit.intentional, true);
    });
  },
);
