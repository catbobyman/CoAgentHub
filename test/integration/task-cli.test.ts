import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startFakePgServer, type FakePgServer } from '../helpers/pg-server.js';
import { cliEnv } from '../helpers/cli-env.js';
import { removeTempDir } from '../helpers/tmpdir.js';

/**
 * `coagent task list|show` 的真实 CLI seam。
 *
 * 链路是 CLI 子进程 → 真守护进程 → 真 REST → PostgreSQL 线路协议；只有最末端的
 * Agent CLI 换成测试替身。这样既能抓住 Commander 参数解析与退出码，又不把测试
 * 绑在 CLI 内部函数或数据库实现上。
 */

const ROOT = path.resolve(fileURLToPath(import.meta.url), '../../..');
const CLI = path.join(ROOT, 'src', 'cli', 'index.ts');
const FAKE_CLI = path.join(ROOT, 'test', 'helpers', 'fake-claude-cli.mjs');

let pgServer: FakePgServer;
let dataRoot: string;
let agentCwd: string;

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
        timeout: 120_000,
        windowsHide: true,
        encoding: 'utf8' as const,
        maxBuffer: 16 * 1024 * 1024,
        env: cliEnv({
          dataRoot,
          pgUrl: pgServer.url,
          extraEnv: {
            COAGENTHUB_CLAUDE_COMMAND: process.execPath,
            COAGENTHUB_CLAUDE_COMMAND_ARGS: JSON.stringify([FAKE_CLI]),
            COAGENT_FAKE_BEHAVIOR: JSON.stringify({}),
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

async function createTask(
  title: string,
  agent = 'task-cli-worker',
): Promise<{ id: string; title: string }> {
  const result = await runCli([
    'do',
    title,
    '--title',
    title,
    '--agent',
    agent,
    '--direct',
    '--json',
  ]);
  assert.equal(result.code, 0, `建任务失败：${result.stderr}\n${result.stdout}`);
  return json<{ task: { id: string; title: string } }>(result).task;
}

before(async () => {
  pgServer = await startFakePgServer();
  dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent-taskcli-'));
  agentCwd = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent-taskcli-cwd-'));

  const created = await runCli([
    'agent',
    'create',
    'task-cli-worker',
    '--cwd',
    agentCwd,
    '--no-start',
  ]);
  assert.equal(created.code, 0, `建测试 Worker 失败：${created.stderr}\n${created.stdout}`);
});

after(async () => {
  await runCli(['daemon', 'stop', '--quiet']).catch(() => undefined);
  await pgServer?.stop();
  removeTempDir(agentCwd);
  removeTempDir(dataRoot);
});

describe('coagent task show', () => {
  it('task:<id> 通过真实 CLI 返回内核详情与 spec 内容', async () => {
    const task = await createTask('核对 task show');

    const shown = await runCli(['task', 'show', `task:${task.id}`, '--json']);
    assert.equal(shown.code, 0, shown.stderr);
    const detail = json<{ id: string; title: string; spec: string }>(shown);
    assert.equal(detail.id, task.id);
    assert.equal(detail.title, task.title);
    assert.match(detail.spec, /核对 task show/);
  });

  it('带冒号的错误对象前缀是用法错误（exit 2），不会静默当成任务 id', async () => {
    const shown = await runCli(['task', 'show', 'agent:task-cli-worker']);

    assert.equal(shown.code, 2, shown.stderr);
    assert.equal(shown.stdout, '', '人类模式的错误只写 stderr');
    assert.match(shown.stderr, /只接受 task 目标/);
  });

  it('合法 task: 引用指向不存在对象时是 not_found（exit 3）', async () => {
    const shown = await runCli(['task', 'show', 'task:tsk_missing']);

    assert.equal(shown.code, 3, shown.stderr);
    assert.equal(shown.stdout, '', '人类模式的错误只写 stderr');
    assert.match(shown.stderr, /找不到任务/);
  });
});

describe('coagent task list', () => {
  it('用显式 keyset 游标走完有限页，响应不把本页条数冒充总数', async () => {
    const pageWorkerResult = await runCli([
      'agent',
      'create',
      'task-cli-page-worker',
      '--cwd',
      agentCwd,
      '--no-start',
      '--json',
    ]);
    assert.equal(pageWorkerResult.code, 0, pageWorkerResult.stderr);
    const pageWorker = json<{ id: string; name: string }>(pageWorkerResult);
    const created = [
      await createTask('分页任务 A', pageWorker.name),
      await createTask('分页任务 B', pageWorker.name),
      await createTask('分页任务 C', pageWorker.name),
    ];

    const firstResult = await runCli([
      'task',
      'list',
      '--order',
      'asc',
      '--limit',
      '2',
      '--agent',
      pageWorker.id,
      '--json',
    ]);
    assert.equal(firstResult.code, 0, firstResult.stderr);
    const first = json<{
      tasks: Array<{ id: string }>;
      nextCursor: string | null;
      count?: number;
    }>(firstResult);
    assert.equal(first.tasks.length, 2);
    assert.equal(first.nextCursor, first.tasks.at(-1)!.id);
    assert.equal(
      Object.hasOwn(first, 'count'),
      false,
      '有限页的 tasks.length 不是总数，响应不应把它命名为 count',
    );

    const secondResult = await runCli([
      'task',
      'list',
      '--order',
      'asc',
      '--limit',
      '2',
      '--agent',
      pageWorker.id,
      '--after',
      `task:${first.nextCursor}`,
      '--json',
    ]);
    assert.equal(secondResult.code, 0, secondResult.stderr);
    const second = json<{ tasks: Array<{ id: string }>; nextCursor: string | null }>(secondResult);
    assert.equal(second.tasks.length, 1);
    assert.equal(second.nextCursor, null);

    const walked = [...first.tasks, ...second.tasks].map((task) => task.id);
    assert.deepEqual(walked, created.map((task) => task.id));
    assert.equal(new Set(walked).size, walked.length, '翻页不重复');
  });

  it('--quiet 保留成功退出码，但 list 与 show 都不向 stdout 写人类结果', async () => {
    const task = await createTask('quiet 任务');

    const listed = await runCli(['task', 'list', '--quiet']);
    assert.equal(listed.code, 0, listed.stderr);
    assert.equal(listed.stdout, '');

    const shown = await runCli(['task', 'show', `task:${task.id}`, '--quiet']);
    assert.equal(shown.code, 0, shown.stderr);
    assert.equal(shown.stdout, '');
  });
});

describe('coagent task create / assign', () => {
  it('真实 CLI 先建 unassigned 现场，再按名称指派给 Worker', async () => {
    const createdResult = await runCli([
      'task',
      'create',
      'CLI 待指派任务',
      '--spec',
      '先建任务目录，确认后再开工。',
      '--review',
      'auto',
      '--json',
    ]);
    assert.equal(createdResult.code, 0, createdResult.stderr);
    const created = json<{
      id: string;
      title: string;
      status: string;
      assigneeAgentId: string | null;
      requiresHumanAcceptance: boolean;
    }>(createdResult);
    assert.equal(created.status, 'unassigned');
    assert.equal(created.assigneeAgentId, null);
    assert.equal(created.requiresHumanAcceptance, false);

    const assignedResult = await runCli([
      'task',
      'assign',
      `task:${created.id}`,
      '--agent',
      'task-cli-worker',
      '--note',
      '现在可以开工',
      '--json',
    ]);
    assert.equal(assignedResult.code, 0, assignedResult.stderr);
    const assigned = json<{ id: string; status: string; assigneeAgentId: string | null }>(
      assignedResult,
    );
    assert.equal(assigned.id, created.id);
    assert.equal(assigned.status, 'assigned');
    assert.match(String(assigned.assigneeAgentId), /^agt_/);

    const repeated = await runCli([
      'task',
      'assign',
      `task:${created.id}`,
      '--agent',
      'task-cli-worker',
      '--json',
    ]);
    assert.equal(repeated.code, 4, repeated.stderr || repeated.stdout);
    assert.equal(json<{ error: { code: string } }>(repeated).error.code, 'invalid_transition');
  });
});

describe('coagent task 状态动作', () => {
  it('--note 与 --reason 互斥，并在 JSON 模式保持结构化 usage 错误', async () => {
    const result = await runCli([
      'task',
      'pause',
      'task:tsk_unused',
      '--note',
      '说明 A',
      '--reason',
      '说明 B',
      '--json',
    ]);

    assert.equal(result.code, 2, result.stderr);
    assert.equal(json<{ error: { code: string } }>(result).error.code, 'invalid_request');
    assert.equal(result.stderr, '');
  });

  it('所有状态动作都拒绝非 task 类型的显式目标', async () => {
    const cases = [
      ['assign', 'agent:task-cli-worker', '--agent', 'task-cli-worker'],
      ['pause', 'agent:task-cli-worker'],
      ['resume', 'agent:task-cli-worker'],
      ['retry', 'agent:task-cli-worker'],
      ['reassign', 'agent:task-cli-worker', '--agent', 'task-cli-worker'],
      ['cancel', 'agent:task-cli-worker', '--reason', '写错目标'],
    ];

    for (const args of cases) {
      const result = await runCli(['task', ...args]);
      assert.equal(result.code, 2, `${args[0]} 实得：${result.stderr}`);
      assert.match(result.stderr, /只接受 task 目标/);
    }
  });

  it('task pause 接受严格 task: 引用与 --reason，并输出暂停后的任务', async () => {
    const task = await createTask('CLI 暂停任务');

    const paused = await runCli([
      'task',
      'pause',
      `task:${task.id}`,
      '--reason',
      '需求正在调整',
      '--json',
    ]);

    assert.equal(paused.code, 0, paused.stderr);
    const body = json<{ id: string; status: string; lastNote: string }>(paused);
    assert.equal(body.id, task.id);
    assert.equal(body.status, 'paused');
    assert.equal(body.lastNote, '需求正在调整');
  });

  it('task resume 把暂停任务恢复到 assigned', async () => {
    const task = await createTask('CLI 恢复任务');
    const paused = await runCli(['task', 'pause', `task:${task.id}`, '--quiet']);
    assert.equal(paused.code, 0, paused.stderr);

    const resumed = await runCli([
      'task',
      'resume',
      `task:${task.id}`,
      '--note',
      '继续推进',
      '--json',
    ]);

    assert.equal(resumed.code, 0, resumed.stderr);
    assert.equal(json<{ status: string }>(resumed).status, 'assigned');
  });

  it('task retry 遇到非法迁移时稳定返回 exit 4 与 invalid_transition', async () => {
    const task = await createTask('CLI 非法重试');

    const retried = await runCli([
      'task',
      'retry',
      `task:${task.id}`,
      '--reason',
      '再试一次',
      '--json',
    ]);

    assert.equal(retried.code, 4, retried.stderr);
    assert.equal(json<{ error: { code: string } }>(retried).error.code, 'invalid_transition');
    assert.equal(retried.stderr, '', '结构化错误只写 stdout');
  });

  it('task reassign 接受目标 Agent 与理由并返回新的执行者', async () => {
    const task = await createTask('CLI 改派任务');
    const replacementResult = await runCli([
      'agent',
      'create',
      'task-cli-replacement',
      '--cwd',
      agentCwd,
      '--no-start',
      '--json',
    ]);
    assert.equal(replacementResult.code, 0, replacementResult.stderr);
    const replacement = json<{ id: string; name: string }>(replacementResult);

    const reassigned = await runCli([
      'task',
      'reassign',
      `task:${task.id}`,
      '--agent',
      replacement.name,
      '--reason',
      '交给替补 Worker',
      '--json',
    ]);

    assert.equal(reassigned.code, 0, reassigned.stderr);
    const body = json<{ assigneeAgentId: string; status: string; lastNote: string }>(reassigned);
    assert.equal(body.assigneeAgentId, replacement.id);
    assert.equal(body.status, 'assigned');
    assert.equal(body.lastNote, '交给替补 Worker');
  });
});
