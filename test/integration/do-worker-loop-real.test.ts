import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startFakePgServer, type FakePgServer } from '../helpers/pg-server.js';
import { cliEnv } from '../helpers/cli-env.js';
import { removeTempDir } from '../helpers/tmpdir.js';
import { resolveExecutable } from '../../src/kernel/adapters/spawn.js';
import { buildMcpConfig, MCP_SERVER_NAME } from '../../src/kernel/mcp/config.js';

/**
 * `coagent do` 全流程打在**真** Claude Code 上。
 *
 * ## 为什么它默认不跑
 *
 * 两条理由，缺一不可：
 *
 * 1. **额度**（SPEC §2 约束 2）：真跑一次要发起若干轮模型调用，每次 `npm test`
 *    都烧订阅额度是不可接受的。所以要显式开 `COAGENTHUB_TEST_REAL_CLAUDE=1`。
 * 2. **本机 `claude` 在无头调用下未登录**：`claude auth status` 返回
 *    `loggedIn: false, authMethod: "none"`。这不是本票能解决的问题，
 *    因此 03 号票交付时**这条用例从未真实通过过**——平台侧的每一层都由
 *    do-worker-loop.test.ts 用假 CLI（走真 MCP 协议、真状态机、真事件流）验过，
 *    唯独"真实模型会不会照着平台协议层提示词去 ack / 写 result.md / submit"
 *    没有证据。用户登录之后跑这一条即可补上。
 *
 * ## 默认那一档验的是什么
 *
 * `校验注入格式` 那条**默认就跑**且零成本：它只比对我们构造的 MCP 配置形状
 * 与真 CLI 自己写出来的 .mcp.json 是否一致，不发起任何模型调用。
 * 这挡住的是最隐蔽的一类失败——配置字段名写错时 CLI 只是静默地不连工具面，
 * 表现为"Worker 干完活但从不 submit_task"。
 */

const REAL_ENABLED = process.env.COAGENTHUB_TEST_REAL_CLAUDE === '1';
const COMMAND = process.env.COAGENTHUB_CLAUDE_COMMAND ?? 'claude';
const INSTALLED = resolveExecutable(COMMAND) !== null;

const ROOT = path.resolve(fileURLToPath(import.meta.url), '../../..');
const CLI = path.join(ROOT, 'src', 'cli', 'index.ts');

let pgServer: FakePgServer | null = null;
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
        timeout: 600_000,
        windowsHide: true,
        encoding: 'utf8' as const,
        maxBuffer: 32 * 1024 * 1024,
        env: cliEnv({
          dataRoot,
          pgUrl: pgServer?.url,
          extraEnv: { COAGENTHUB_CLAUDE_COMMAND: COMMAND },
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

/** 读一次登录态。`claude auth status` 是本地查询，不发模型请求。 */
function authStatus(): Promise<{ loggedIn: boolean; authMethod?: string }> {
  return new Promise((resolve) => {
    execFile(COMMAND, ['auth', 'status'], { timeout: 30_000, windowsHide: true }, (error, stdout) => {
      if (error) return resolve({ loggedIn: false });
      try {
        resolve(JSON.parse(String(stdout)));
      } catch {
        resolve({ loggedIn: /logged\s*in|已登录/i.test(String(stdout)) });
      }
    });
  });
}

before(() => {
  dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent-realdo-'));
  agentCwd = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent-realdocwd-'));
});

after(async () => {
  if (pgServer !== null) {
    await runCli(['daemon', 'stop']);
    await pgServer.stop();
  }
  removeTempDir(agentCwd);
});

describe('真 Claude Code 的 do → Worker → inbox 闭环', () => {
  it('我们注入的 MCP 配置形状与真 CLI 自己写出来的一致（零成本，默认就跑）', { skip: !INSTALLED }, async () => {
    const probeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent-mcpshape-'));
    try {
      await new Promise<void>((resolve) => {
        execFile(
          COMMAND,
          ['mcp', 'add', '--transport', 'http', MCP_SERVER_NAME, 'http://127.0.0.1:9/mcp/tok', '-s', 'project'],
          { cwd: probeDir, timeout: 60_000, windowsHide: true },
          () => resolve(),
        );
      });
      const written = path.join(probeDir, '.mcp.json');
      assert.ok(fs.existsSync(written), '真 CLI 没写出 .mcp.json，无法比对格式');

      const theirs = JSON.parse(fs.readFileSync(written, 'utf8'));
      const ours = buildMcpConfig('http://127.0.0.1:9', 'tok');

      // 只比结构与字段名，不比 URL 值本身
      assert.deepEqual(
        Object.keys(theirs.mcpServers[MCP_SERVER_NAME]).sort(),
        Object.keys((ours.mcpServers as Record<string, object>)[MCP_SERVER_NAME]!).sort(),
        `字段名对不上：真 CLI 写的是 ${JSON.stringify(theirs)}，我们注入的是 ${JSON.stringify(ours)}`,
      );
      assert.equal(theirs.mcpServers[MCP_SERVER_NAME].type, 'http');
    } finally {
      removeTempDir(probeDir);
    }
  });

  it(
    '真 Worker 走完 ack → 干活 → result.md → submit，人放行后任务完成',
    { skip: !REAL_ENABLED || !INSTALLED },
    async () => {
      const auth = await authStatus();
      assert.ok(
        auth.loggedIn,
        `本机 claude 未登录（authMethod=${auth.authMethod ?? 'none'}）。` +
          '请先在交互式终端里登录 Claude Code，再跑这条用例。',
      );

      pgServer = await startFakePgServer();

      const created = await runCli(['agent', 'create', 'real-worker', '--cwd', agentCwd]);
      assert.equal(created.code, 0, `建 Worker 失败：${created.stderr}`);

      const started = await runCli([
        'do',
        `在 ${agentCwd} 下新建一个文件 hello.txt，内容写「你好」。完成后按平台协议提交。`,
        '--wait',
        '--timeout',
        '480',
        '--json',
      ]);
      assert.equal(started.code, 0, `do 失败：${started.stderr}`);
      const body = JSON.parse(started.stdout) as {
        task: { id: string; status: string; resultStatus: string | null; dir: string };
      };

      assert.equal(body.task.status, 'submitted', `实得 ${body.task.status}`);
      assert.ok(
        ['SUCCESS', 'SUCCESS_WITH_NOTES'].includes(String(body.task.resultStatus)),
        `真 Worker 报的结果状态是 ${body.task.resultStatus}`,
      );

      const approved = await runCli(['inbox', 'approve', `task:${body.task.id}`, '--json']);
      assert.equal(approved.code, 0, `approve 失败：${approved.stderr}`);
      assert.equal(JSON.parse(approved.stdout).task.status, 'completed');
    },
  );
});
