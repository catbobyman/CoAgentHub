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
import { APPROVAL_EVENT_TYPES } from '../../src/kernel/approvals/service.js';

/**
 * 人类介入原语的 CLI 端到端（15 号票；SPEC §13）。
 *
 * 链路上除了最末端的 `claude` 可执行文件，其余全是真的：真 CLI 进程、真守护进程、
 * 真 REST、真 PostgreSQL 线路协议、真任务目录、真事件流。
 *
 * ## 为什么必须有这一层
 *
 * 内核那几套（approval-flow / human-intervention）打的是 `createApiServer` 起出来的
 * 服务对象。它们证明不了两件事，而这两件恰恰是用户唯一接触到的：
 *   1. `coagent say task:<id> --interrupt` 这条命令**存在**且参数解析对；
 *   2. 审批那一族条目在 `coagent inbox` 上渲染成人看得懂的样子、`approve` 认得它。
 * 都是"内核对了但产品面没接上"型的缺口——21 号票 §6.2 记的正是这一类。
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

function runCli(args: string[], extraEnv: Record<string, string> = {}): Promise<CliResult> {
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
            ...extraEnv,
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

/**
 * 解开一次 MCP over HTTP 的响应。
 *
 * StreamableHTTP 在客户端接受 `text/event-stream` 时回的是 SSE 帧而不是裸 JSON，
 * 而 `accept` 里**必须**带上它（服务端会拒掉只要 JSON 的请求）。所以这里照 SSE
 * 的形状取 `data:` 那一行——这条用例刻意不套官方客户端，为的就是把"真实 HTTP
 * 报文长什么样"钉在测试里。
 */
async function readMcpResponse(response: Response): Promise<any> {
  const text = await response.text();
  if (text.trimStart().startsWith('{')) return JSON.parse(text);
  const line = text
    .split(/\r?\n/)
    .find((l) => l.startsWith('data:'));
  assert.ok(line !== undefined, `MCP 响应既不是 JSON 也不是 SSE：${text.slice(0, 300)}`);
  return JSON.parse(line.slice('data:'.length).trim());
}

function daemonBase(): string {
  const state = JSON.parse(fs.readFileSync(path.join(dataRoot, 'daemon.json'), 'utf8')) as {
    host: string;
    port: number;
  };
  return `http://${state.host}:${state.port}`;
}

beforeEach(async () => {
  pgServer = await startFakePgServer();
  dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'coagenthub-test-intv-'));
  agentCwd = fs.mkdtempSync(path.join(os.tmpdir(), 'coagenthub-test-intvcwd-'));
});

afterEach(async () => {
  // 守护进程停机会连带停掉它起的全部 Agent 子进程，不留孤儿
  await runCli(['daemon', 'stop']);
  await pgServer?.stop();
  removeTempDir(agentCwd);
  removeTempDir(dataRoot);
});

interface DoResponse {
  task: { id: string; title: string; status: string };
}

describe('coagent say task:<id> —— 人往任务线程插话（15 号票）', () => {
  it('说一句 → 线程里看得见、投给了线程上的成员；--interrupt 走同一条命令', async () => {
    const created = await runCli(['agent', 'create', 'coagenthub-test-w', '--cwd', agentCwd]);
    assert.equal(created.code, 0, `建 Worker 失败：${created.stderr}`);

    const started = await runCli(['do', '给订单服务加限流', '--json', '--direct', '--agent', 'coagenthub-test-w']);
    assert.equal(started.code, 0, `do 失败：${started.stderr}`);
    const taskId = json<DoResponse>(started).task.id;
    assert.match(taskId, /^tsk_/);

    // 默认排队
    const said = await runCli(['say', `task:${taskId}`, '需求改了：阈值按租户算', '--json']);
    assert.equal(said.code, 0, `say task 失败：${said.stderr}\n${said.stdout}`);
    const posted = json<{ taskId: string; deliveredTo: string[]; interrupt: boolean }>(said);
    assert.equal(posted.taskId, taskId);
    assert.equal(posted.interrupt, false, '不带 --interrupt 就是排队');
    assert.ok(posted.deliveredTo.length >= 1, '至少投给了承接方');

    // 打断
    const interrupted = await runCli([
      'say',
      `task:${taskId}`,
      '停，你在改错的文件',
      '--interrupt',
      '--json',
    ]);
    assert.equal(interrupted.code, 0, `say --interrupt 失败：${interrupted.stderr}`);
    assert.equal(json<{ interrupt: boolean }>(interrupted).interrupt, true);

    // 人插话必须出现在任务线程上——这才是人回看时找得到的地方
    const watched = await runCli([
      'watch',
      `task:${taskId}`,
      '--since',
      '0',
      '--max-events',
      '200',
      '--timeout',
      '10',
    ]);
    assert.match(watched.stdout, /你插话.*租户/);
    assert.match(watched.stdout, /你插话（已打断当前回合）/, '打断要在时间流上单独标出来');
  });

  it('人机频道明确拒绝 --interrupt，并指出该用哪条命令（不静默忽略）', async () => {
    await runCli(['agent', 'create', 'coagenthub-test-w2', '--cwd', agentCwd]);
    const started = await runCli(['do', '随便做点什么', '--json', '--direct', '--agent', 'coagenthub-test-w2']);
    const conversationId = json<{ conversation: { id: string } }>(started).conversation.id;

    const said = await runCli(['say', `conversation:${conversationId}`, '喂', '--interrupt']);
    assert.equal(said.code, 2, '用法错误的稳定退出码');
    assert.match(said.stderr, /say task:/, '要告诉他正确的命令是哪一条');
  });

  it('任务不存在时报 not_found（退出码 3），不是记一条谁也看不到的消息', async () => {
    await runCli(['agent', 'create', 'coagenthub-test-w3', '--cwd', agentCwd]);
    const said = await runCli(['say', 'task:tsk_nope', '在吗']);
    assert.equal(said.code, 3, `实得退出码 ${said.code}：${said.stderr}`);
  });
});

/**
 * 配置自相矛盾时**守护进程起不来**（15 号票收尾）。
 *
 * 这条是那道闸门唯一的端到端证据：单测证明判据会返回拒绝，但证明不了那个拒绝
 * 真的走到了用户面前。而这条矛盾（要了逐操作审批、却用一个实测零回调的静态档位）
 * 恰恰是"没有任何运行时症状"的那一类——收件箱永远是空的，而"没人发审批"与
 * "今天没干危险的事"在任何视图里长得一模一样。所以它必须在启动那一刻就喊停。
 */
describe('自相矛盾的审批配置让守护进程起不来（15 号票）', () => {
  it('只开 approvalMode 而不改默认 permissionMode → daemon start 失败并说明要两项一起改', async () => {
    const started = await runCli(['daemon', 'start'], {
      COAGENTHUB_AGENT_APPROVAL_MODE: 'required',
    });
    assert.notEqual(started.code, 0, `守护进程不该在自相矛盾的配置下起来：${started.stdout}`);
    const output = started.stdout + started.stderr;
    assert.match(output, /自相矛盾/);
    assert.match(output, /两项一起改/, '不说清怎么改，用户只会以为平台坏了');
    assert.match(output, /"default"/);
  });

  it('两项一起改就能起来——出路是真的走得通的，不是一句空话', async () => {
    const started = await runCli(['daemon', 'start'], {
      COAGENTHUB_AGENT_APPROVAL_MODE: 'required',
      COAGENTHUB_AGENT_PERMISSION_MODE: 'default',
    });
    assert.equal(started.code, 0, `按错误文案给的出路改完却起不来：${started.stderr}`);
  });
});

describe('coagent inbox 上的审批条目（15 号票）', () => {
  /**
   * 审批请求由内核直接造（`POST /api/inbox` 不存在，也不该存在——审批条目的唯一
   * 来源是 CLI 的 `--permission-prompt-tool` 回调）。这里绕过那次回调、直接打
   * MCP 端点上的审批桥，验的是**CLI 这一侧**：条目渲染得对不对、approve 认不认得它。
   * 真实回调链路由 claude-code-real.test.ts 的门控用例覆盖（要真 CLI）。
   */
  it('审批条目在 list 上标成"等你审批"，approve 之后如实说操作在继续', async () => {
    // 开逐操作审批**必须两项一起改**：permissionMode 默认是 accept-edits，
    // 而实测那一档下审批桥零回调，所以只设 approvalMode 会被判据当场拒绝、
    // 守护进程压根起不来。这不是测试的将就，正是产品要求用户做的那两步
    // （见 adapters/approval.ts 的 approvalModeConflict）。
    const approvalEnv = {
      COAGENTHUB_AGENT_APPROVAL_MODE: 'required',
      COAGENTHUB_AGENT_PERMISSION_MODE: 'default',
    };
    await runCli(['agent', 'create', 'coagenthub-test-appr', '--cwd', agentCwd], approvalEnv);

    const base = daemonBase();
    // 取这个 Agent 的 MCP token：审批桥挂在它自己那条 /mcp/<token> 上
    const agentJson = await runCli(['agent', 'show', 'coagenthub-test-appr', '--json']);
    const agentId = json<{ id: string }>(agentJson).id;
    const tokenRow = await pgServer.query<{ mcp_token: string }>(
      `SELECT mcp_token FROM agents WHERE id = $1`,
      [agentId],
    );
    const token = tokenRow[0]!.mcp_token;

    // 直接以 MCP 协议调审批桥（不 await：它会挂起等人）
    const call = fetch(`${base}/mcp/${token}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: {
          name: 'approval_prompt',
          arguments: { tool_name: 'Bash', input: { command: 'rm -rf ./build' } },
        },
      }),
    });

    // 等条目出现在收件箱里
    let itemId = '';
    for (let i = 0; i < 60 && itemId === ''; i++) {
      const listed = await daemonFetch(dataRoot, `${base}/api/inbox`);
      const body: any = await listed.json();
      const item = body.items.find((x: any) => x.type === APPROVAL_EVENT_TYPES.requested);
      if (item !== undefined) itemId = item.id;
      else await new Promise((r) => setTimeout(r, 250));
    }
    assert.notEqual(itemId, '', '审批请求没进收件箱');

    const listed = await runCli(['inbox', 'list']);
    assert.equal(listed.code, 0);
    assert.match(listed.stdout, /等你审批（操作挂起中）/, '标签要让人看出"有东西正卡着"');
    assert.match(listed.stdout, /rm -rf \.\/build/, '人要判断的正是那条命令，标题里必须有');

    const approved = await runCli(['inbox', 'approve', itemId, '--note', '看过了']);
    assert.equal(approved.code, 0, `approve 失败：${approved.stderr}`);
    assert.match(approved.stdout, /已放行/);
    assert.match(approved.stdout, /正在继续/);

    const response = await readMcpResponse(await call);
    const text = response.result.content[0].text;
    assert.deepEqual(JSON.parse(text), {
      behavior: 'allow',
      updatedInput: { command: 'rm -rf ./build' },
    });
  });
});
