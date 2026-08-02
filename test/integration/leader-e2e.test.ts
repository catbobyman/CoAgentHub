import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startFakePgServer, type FakePgServer } from '../helpers/pg-server.js';
import { cliEnv } from '../helpers/cli-env.js';
import { removeTempDir } from '../helpers/tmpdir.js';
import { daemonFetch } from '../helpers/api-auth.js';
import type { KernelEvent } from '../../src/kernel/events/types.js';

/**
 * 06 号票第 5 条验收：**一个需求 → Leader 拆两个子任务派两个 Worker → 逐个验收 →
 * Manager 总验收 → 汇报**，全程经 CLI 与守护进程。
 *
 * ## 链路上什么是真的，什么是假的
 *
 * 真的：CLI 进程、守护进程、REST/WS、PostgreSQL 线路协议、MCP 协议往返、
 * 建团队与按模板实例化（含 Leader 那一档）、任务目录、事件流、状态机、
 * **三层分权**（三个角色拿到的工具集互不相同）。
 *
 * 假的只有最末端的 `claude` 可执行文件——本机它在无头调用下未登录。替代方案与
 * manager-e2e.test.ts 同款：假 CLI **从内核注入的平台协议层提示词里认出自己是
 * Manager / Team Leader / Worker**，再用官方 MCP 客户端连真的内核工具面走一遍。
 * 这顺带也验了"协议层真的按角色注入了"——注入错了假 CLI 会当场演错角色。
 *
 * **没被验证的是"真实模型会不会照着协议提示词这么做"**：怎么拆、拆得对不对、
 * 产出达不达标这类语义判断一概不在此列。那要一个登录过的 CLI。
 */

const ROOT = path.resolve(fileURLToPath(import.meta.url), '../../..');
const CLI = path.join(ROOT, 'src', 'cli', 'index.ts');
const FAKE_CLI = path.join(ROOT, 'test', 'helpers', 'fake-claude-cli.mjs');

let pgServer: FakePgServer;
let dataRoot: string;
let agentCwd: string;
let leaderStateFile: string;

/**
 * 演示用的团队，**现建现用，全员 claude-code**（成员名带 `coagenthub-test-` 前缀所在的
 * 团队名，符合测试资源命名约定）。
 *
 * 刻意不用内置的 `coding` 模板：它的 `reviewer` 成员是 `vendor: codex`
 * （teams/builtin.ts），而这个文件只假掉了 claude 那个二进制。照 mixed-team-e2e
 * 补一套 codex 环境变量当然能过沙箱那关，但接着就会去拉**真的** codex 进程烧真额度——
 * 而这个用例要验的是三层协调链路，不是厂商矩阵（那是 mixed-team-e2e 的事）。
 */
const TEAM = 'coagenthub-test-tri';
const LEADER = `${TEAM}-lead`;
const DEV1 = `${TEAM}-dev1`;
const DEV2 = `${TEAM}-dev2`;

/**
 * 三个角色共用同一份行为配置（守护进程起来时就定死了，之后改不了）。
 * 每个假 CLI 进程按内核注入给它的协议层认出自己该演谁。
 */
function behaviorOf(): Record<string, unknown> {
  return {
    manager: { mode: 'delegate', assignee: LEADER, title: '给订单服务加限流' },
    leader: {
      leaderStateFile,
      subtasks: [
        {
          title: '实现限流中间件',
          spec: '实现令牌桶限流中间件。验收标准：速率可配置，且有单测。',
          assignee: DEV1,
        },
        {
          title: '写接入说明',
          spec: '写一份接入说明。验收标准：含配置项表格与一个示例。',
          assignee: DEV2,
        },
      ],
      summary: '限流中间件 + 接入说明，两个子任务均已逐个验收通过。',
    },
    worker: { mode: 'complete' },
    leaderStateFile,
  };
}

interface CliResult {
  code: number;
  stdout: string;
  stderr: string;
}

function runCli(args: string[]): Promise<CliResult> {
  return new Promise((resolve) => {
    execFile(
      process.execPath,
      ['--import', 'tsx', CLI, ...args],
      {
        cwd: ROOT,
        timeout: 180_000,
        windowsHide: true,
        encoding: 'utf8' as const,
        maxBuffer: 16 * 1024 * 1024,
        env: cliEnv({
          dataRoot,
          pgUrl: pgServer.url,
          extraEnv: {
            COAGENTHUB_CLAUDE_COMMAND: process.execPath,
            COAGENTHUB_CLAUDE_COMMAND_ARGS: JSON.stringify([FAKE_CLI]),
            COAGENT_FAKE_BEHAVIOR: JSON.stringify(behaviorOf()),
          },
        }),
      },
      (error, stdout, stderr) => {
        const code =
          error && typeof (error as NodeJS.ErrnoException).code === 'number'
            ? (error as unknown as { code: number }).code
            : error
              ? 1
              : 0;
        resolve({ code, stdout: String(stdout), stderr: String(stderr) });
      },
    );
  });
}

function json<T>(result: CliResult): T {
  try {
    return JSON.parse(result.stdout) as T;
  } catch (error) {
    throw new Error(
      `stdout 不是合法 JSON（退出码 ${result.code}）：\n${result.stdout}\n--- stderr ---\n${result.stderr}`,
      { cause: error },
    );
  }
}

interface TaskView {
  id: string;
  title: string;
  status: string;
  dir: string;
  delegatedBy: string;
  assigneeAgentId: string | null;
  teamId: string | null;
  resultStatus: string | null;
}

async function api<T>(pathname: string): Promise<T> {
  const state = JSON.parse(fs.readFileSync(path.join(dataRoot, 'daemon.json'), 'utf8')) as {
    host: string;
    port: number;
  };
  const response = await daemonFetch(dataRoot, `http://${state.host}:${state.port}${pathname}`);
  if (!response.ok) throw new Error(`GET ${pathname} 失败：HTTP ${response.status}`);
  return (await response.json()) as T;
}

async function until<T>(label: string, timeoutMs: number, probe: () => Promise<T | null>): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let last: unknown = null;
  for (;;) {
    try {
      const value = await probe();
      if (value !== null) return value;
    } catch (error) {
      last = error;
    }
    if (Date.now() >= deadline) {
      throw new Error(`等待「${label}」超时${last ? `（最后一次错误：${String(last)}）` : ''}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
}

beforeEach(async () => {
  pgServer = await startFakePgServer();
  dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'coagenthub-test-leader-'));
  agentCwd = fs.mkdtempSync(path.join(os.tmpdir(), 'coagenthub-test-leadercwd-'));
  leaderStateFile = path.join(agentCwd, 'leader-state.json');
});

afterEach(async () => {
  // 守护进程停机会连带停掉它起的全部 Agent 子进程，不留孤儿
  await runCli(['daemon', 'stop']);
  await pgServer?.stop();
  removeTempDir(dataRoot);
  removeTempDir(agentCwd);
});

describe('三层端到端 (SPEC §5、§14；06 号票第 5 条)', () => {
  it('一个需求 → Leader 拆两个子任务派两个 Worker → 逐个验收 → Manager 总验收 → 汇报', async () => {
    // ---- 0. 起 Manager，建一支纯 claude 的三人小队，再把三个成员都实例化 ----
    assert.equal((await runCli(['manager', 'init', '--json'])).code, 0);
    const created = await runCli([
      'team',
      'create',
      TEAM,
      '--title',
      '三层演示小队',
      '--leader',
      'lead',
      '--member',
      'dev1',
      '--member',
      'dev2',
      '--vendor',
      'claude-code',
      '--json',
    ]);
    assert.equal(created.code, 0, `建团队失败：${created.stderr}`);
    for (const member of ['lead', 'dev1', 'dev2']) {
      const spawned = await runCli(['team', 'spawn', TEAM, member, '--cwd', agentCwd, '--json']);
      assert.equal(spawned.code, 0, `起 ${TEAM}/${member} 失败：${spawned.stderr}`);
      const agent = json<{ agent: { name: string; role: string; vendor: string } }>(spawned).agent;
      assert.equal(agent.name, `${TEAM}-${member}`);
      assert.equal(agent.vendor, 'claude-code', '这个演示不该拉起真的 codex 进程');
      // Leader 那一档正是 05 号票拒绝、06 号票解锁的那条路
      assert.equal(agent.role, member === 'lead' ? 'leader' : 'worker');
    }

    // ---- 1. 人提一个需求 ----
    const started = json<{ conversation: { id: string }; task: null; routing: { mode: string } }>(
      await runCli(['do', '给订单服务加限流', '--json']),
    );
    assert.equal(started.routing.mode, 'manager');
    assert.equal(started.task, null, '澄清阶段不该有任务');

    // ---- 2. 三个任务：Manager → Leader 一个，Leader → 两个 Worker 各一个 ----
    const tasks = await until('三层的三个任务都建出来', 120_000, async () => {
      const { tasks } = await api<{ tasks: TaskView[] }>('/api/tasks');
      return tasks.length === 3 ? tasks : null;
    });
    const parent = tasks.find((t) => t.title === '给订单服务加限流');
    assert.ok(parent, `找不到团队总任务：${tasks.map((t) => t.title).join('、')}`);
    const subtasks = tasks.filter((t) => t.id !== parent.id);
    assert.equal(subtasks.length, 2, 'Leader 该拆出两个子任务');

    const agents = await api<{ agents: Array<{ id: string; name: string; role: string }> }>(
      '/api/agents',
    );
    const idOf = (name: string): string => agents.agents.find((a) => a.name === name)!.id;
    assert.equal(parent.assigneeAgentId, idOf(LEADER), 'Manager 该把整块活派给 Leader');
    assert.equal(parent.delegatedBy, `agent:${idOf('manager')}`);
    for (const sub of subtasks) {
      assert.equal(sub.delegatedBy, `agent:${idOf(LEADER)}`, '子任务的派单方必须是 Leader');
      assert.equal(sub.teamId, TEAM, '子任务也要挂在团队上，团队频道才看得全');
    }
    assert.deepEqual(
      subtasks.map((t) => t.assigneeAgentId).sort(),
      [idOf(DEV1), idOf(DEV2)].sort(),
      '两个子任务该分别派给两个 Worker',
    );

    // ---- 3. plan.md 归 Leader：它写在**自己那个**任务目录里 ----
    const plan = await until('Leader 写出 plan.md', 60_000, async () => {
      const text = fs.readFileSync(path.join(parent.dir, 'plan.md'), 'utf8');
      return /assigned_to/.test(text) ? text : null;
    });
    assert.ok(plan.includes(DEV1), plan);
    assert.ok(plan.includes(DEV2), plan);

    // ---- 4. 验收链一路跑到底：两个子任务 → 团队总任务，全部 completed ----
    const closed = await until('三层验收链全部跑完', 240_000, async () => {
      const { tasks } = await api<{ tasks: TaskView[] }>('/api/tasks');
      return tasks.length === 3 && tasks.every((t) => t.status === 'completed') ? tasks : null;
    });
    for (const task of closed) assert.equal(task.resultStatus, 'SUCCESS');

    // ---- 5. 人机频道收到最终报告（SPEC §14 的最后一步）----
    const report = await until('Manager 的最终报告', 90_000, async () => {
      const { events } = await api<{ events: KernelEvent[] }>(
        `/api/conversations/${started.conversation.id}/events?limit=200`,
      );
      return (
        events.find(
          (e) =>
            e.type === 'conversation.thread.message' &&
            e.actor.startsWith('agent:') &&
            /最终报告/.test(String(e.payload.text ?? '')),
        ) ?? null
      );
    });
    assert.match(String(report.payload.text), new RegExp(parent.id));

    // ---- 6. 不越级：Manager 从没给任何一个 Team Worker 发过消息 ----
    const managerActor = `agent:${idOf('manager')}`;
    const leaderActor = `agent:${idOf(LEADER)}`;
    for (const worker of [DEV1, DEV2]) {
      const { events, count } = await api<{ events: KernelEvent[]; count: number }>(
        `/api/events?agentId=${idOf(worker)}&types=agent.message.user&limit=200`,
      );
      // 拿一页去断言"一条都没有"必须先证明这一页没被截断：截断之后
      // 越级的那条完全可能就落在第 201 条上，而断言照样是绿的（本项目栽过四次）
      assert.ok(count < 200, `这个 Worker 的消息超过一页，断言不可信（count=${count}）`);
      // **先证明这条查询不是空的**。"没有来自 Manager 的消息"与"这条查询压根没查到
      // 任何东西"（写错了过滤条件、事件没挂 agentId…）在断言结果上长得一模一样，
      // 都是绿的。观察脚本上就栽过一次：查询写错了，三个 Agent 全报 0 条，
      // 看起来像"完美的不越级"，其实是什么都没查到。
      const fromLeader = events.filter((e) => e.actor === leaderActor);
      assert.ok(
        fromLeader.length > 0,
        `${worker} 一条来自 Leader 的消息都没有——这条查询是空的，下面的断言不作数`,
      );
      assert.deepEqual(
        events.filter((e) => e.actor === managerActor).map((e) => e.id),
        [],
        `Manager 越级给 ${worker} 发了消息`,
      );
    }

    // ---- 7. 团队频道：一条 `watch team:coding` 就看得全三层 ----
    const watched = await runCli([
      'watch',
      `team:${TEAM}`,
      '--since',
      '0',
      '--timeout',
      '10',
      '--jsonl',
    ]);
    // --timeout 是"最多监听这么久"的硬收口（19 号票定的接口）：回放完历史后不会再有
    // 新事件，到点按 timeout（退出码 6）结束；--jsonl 下收口错误是 stdout 上一行
    // 结构化错误，筛掉之后再做频道断言。
    assert.equal(watched.code, 6, watched.stderr);
    const channel = watched.stdout
      .split(/\r?\n/)
      .filter((line) => line.trim() !== '')
      .map((line) => JSON.parse(line) as KernelEvent & { error?: { code?: string } })
      .filter((event) => event.error === undefined);
    for (const event of channel) assert.equal(event.teamId, TEAM);
    const taskIdsInChannel = new Set(channel.map((e) => e.taskId).filter(Boolean));
    for (const task of closed) {
      assert.ok(taskIdsInChannel.has(task.id), `团队频道里看不到任务 ${task.title}`);
    }
  });
});
