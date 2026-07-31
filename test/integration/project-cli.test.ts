import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startFakePgServer, type FakePgServer } from '../helpers/pg-server.js';
import { cliEnv } from '../helpers/cli-env.js';

/**
 * `coagent project list|show|create|pause|resume|archive`（SPEC §13 的确定性控制平面）。
 *
 * 全程经真的 CLI 子进程 + 真的守护进程 + 真的 REST，只有 PostgreSQL 换成进程内的
 * PGlite（线路协议仍是真的）。这里**不需要任何 CLI Agent**——项目域与 Leader 解耦，
 * 没有 Agent 也能把项目从建到归档走完，这本身就是 SPEC §4 那条要求的一次验证。
 *
 * 同时钉住 SPEC §13 的脚本协议：stdout 只出结果，stderr 出进度；退出码稳定。
 */

const ROOT = path.resolve(fileURLToPath(import.meta.url), '../../..');
const CLI = path.join(ROOT, 'src', 'cli', 'index.ts');

let pgServer: FakePgServer;
let dataRoot: string;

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
        env: cliEnv({ dataRoot, pgUrl: pgServer.url }),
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
      `stdout 不是合法 JSON（退出码 ${result.code}）：\n${result.stdout}\n--- stderr ---\n${result.stderr}\n${String(error)}`,
    );
  }
}

/**
 * 每个用例一套全新的库与数据根（与 manager-e2e 同款）。
 *
 * 共用一个库的话，上一个用例归档掉的项目会让下一个用例的断言莫名其妙地失败，
 * 而"项目名唯一"这条约束会把这种串味放大成一串看不懂的 conflict。
 */
beforeEach(async () => {
  pgServer = await startFakePgServer();
  dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent-projcli-'));
});

afterEach(async () => {
  // 守护进程是被第一条 CLI 命令拉起来的，用例结束必须停掉，否则它会一直
  // 连着已经关掉的库空转
  await runCli(['daemon', 'stop', '--quiet']).catch(() => undefined);
  await pgServer?.stop();
});

describe('coagent project（SPEC §13）', () => {
  it('create → list → show → pause → resume → archive 全程可用，无需任何 Agent', async () => {
    const created = await runCli(['project', 'create', '结算重构', '--goal', '拆单体', '--json']);
    assert.equal(created.code, 0, created.stderr);
    const project = json<{ id: string; status: string; goal: string }>(created);
    assert.match(project.id, /^prj_/);
    assert.equal(project.status, 'draft');
    assert.equal(project.goal, '拆单体');

    const listed = await runCli(['project', 'list', '--json']);
    const list = json<{ projects: Array<{ id: string }>; count: number }>(listed);
    assert.equal(list.count, 1);
    assert.equal(list.projects[0]!.id, project.id);

    // 名称是便利别名：show 既收 id 也收名字
    const shown = await runCli(['project', 'show', '结算重构', '--json']);
    assert.equal(shown.code, 0, shown.stderr);
    const detail = json<{ id: string; tasks: unknown[]; activity: unknown[] }>(shown);
    assert.equal(detail.id, project.id);
    assert.deepEqual(detail.tasks, []);
    assert.ok(Array.isArray(detail.activity));

    assert.equal(json<{ status: string }>(await runCli(['project', 'resume', project.id, '--json'])).status, 'active');
    assert.equal(json<{ status: string }>(await runCli(['project', 'pause', project.id, '--json'])).status, 'paused');
    assert.equal(json<{ status: string }>(await runCli(['project', 'resume', project.id, '--json'])).status, 'active');

    const archived = await runCli(['project', 'archive', project.id, '--json']);
    assert.equal(archived.code, 0, archived.stderr);
    assert.equal(json<{ status: string }>(archived).status, 'archived');
  });

  it('人类可读输出说清楚状态与下一步该敲什么，活动流也是中文而不是原始 JSON', async () => {
    await runCli(['project', 'create', '结算重构']);
    const shown = await runCli(['project', 'show', '结算重构']);
    assert.equal(shown.code, 0, shown.stderr);
    assert.match(shown.stdout, /结算重构/);
    assert.match(shown.stdout, /draft/);
    assert.match(shown.stdout, /coagent project resume/);
    assert.match(shown.stdout, /项目已创建/, '活动流要走项目域的渲染器');
    assert.doesNotMatch(shown.stdout, /project\.lifecycle\.created/, '不该退化成一行原始事件类型');
  });

  it('watch project:<id> 与 show 看的是同一批事件，渲染也是同一套', async () => {
    const project = json<{ id: string }>(await runCli(['project', 'create', 'p1', '--json']));
    const watched = await runCli([
      'watch',
      `project:${project.id}`,
      '--since',
      '0',
      '--max-events',
      '1',
      '--timeout',
      '20',
    ]);
    assert.equal(watched.code, 0, watched.stderr);
    assert.match(watched.stdout, /项目已创建/);
    assert.doesNotMatch(watched.stdout, /project\.lifecycle\.created/);
  });

  it('找不到项目时退出码 3（未找到），错误只出 stderr 且不是堆栈', async () => {
    const missing = await runCli(['project', 'show', 'prj_nope']);
    assert.equal(missing.code, 3);
    assert.equal(missing.stdout, '');
    assert.match(missing.stderr, /找不到项目/);
    assert.doesNotMatch(missing.stderr, /at .*\.ts:\d+/);
  });

  it('非法迁移退出码 4（冲突），并告诉人当前能做什么', async () => {
    const project = json<{ id: string }>(await runCli(['project', 'create', 'p1', '--json']));
    const bad = await runCli(['project', 'pause', project.id]);
    assert.equal(bad.code, 4);
    assert.match(bad.stderr, /draft/);
    assert.match(bad.stderr, /activate|archive/);
  });

  it('重名退出码 4，并提示这是别名冲突', async () => {
    await runCli(['project', 'create', '结算重构']);
    const again = await runCli(['project', 'create', '结算重构']);
    assert.equal(again.code, 4);
    assert.match(again.stderr, /结算重构/);
  });

  it('--activate 一步到位，省掉建完再启动那一步', async () => {
    const created = await runCli(['project', 'create', 'p1', '--activate', '--json']);
    assert.equal(json<{ status: string }>(created).status, 'active');
  });

  it('create/list 的 --leader 对 agent: 前缀与裸名称采用同一套别名解析', async () => {
    const agentResult = await runCli([
      'agent',
      'create',
      'guide',
      '--vendor',
      'codex',
      '--cwd',
      dataRoot,
      '--no-start',
      '--json',
    ]);
    assert.equal(agentResult.code, 0, agentResult.stderr);
    const agent = json<{ id: string }>(agentResult);

    for (const [name, leader] of [
      ['typed-leader', 'agent:guide'],
      ['bare-leader', 'guide'],
    ] as const) {
      const created = await runCli(['project', 'create', name, '--leader', leader, '--json']);
      assert.equal(created.code, 0, created.stderr);
      assert.equal(json<{ leaderAgentId: string | null }>(created).leaderAgentId, agent.id);
    }

    for (const leader of ['agent:guide', 'guide']) {
      const listed = await runCli(['project', 'list', '--leader', leader, '--json']);
      assert.equal(listed.code, 0, listed.stderr);
      assert.equal(json<{ count: number }>(listed).count, 2);
    }
  });

  /**
   * 升格的**正路**在领域服务 / REST / MCP 三个 seam 上都验过了（见
   * project-service / project-api / project-mcp）。这里只钉住 CLI 这一层的两件事：
   * `--from` 认得 `<type>:<id>` 目标格式，且来源不存在时报未找到而不是建出孤儿项目。
   */
  it('project create --from 的来源不存在时报未找到，不留下孤儿项目', async () => {
    const created = await runCli(['project', 'create', 'p2', '--from', 'conversation:cnv_nope']);
    assert.equal(created.code, 3);
    assert.match(created.stderr, /找不到会话/);
    assert.equal(json<{ count: number }>(await runCli(['project', 'list', '--json'])).count, 0);
  });

  it('project create --from 只接受 conversation / task 目标，写错前缀立刻报用法错', async () => {
    const wrong = await runCli(['project', 'create', 'p2', '--from', 'agent:w1']);
    assert.equal(wrong.code, 2);
    assert.match(wrong.stderr, /conversation|task/);
  });
});
