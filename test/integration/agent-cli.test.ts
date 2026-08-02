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

/**
 * `coagent agent|say|watch` 的端到端：真 CLI 进程 → 真守护进程 → 真 REST/WS。
 *
 * 唯一被替换掉的是最末端的 `claude` 可执行文件——换成假 CLI（见
 * test/helpers/fake-claude-cli.mjs 顶部关于订阅额度的说明）。经
 * COAGENTHUB_CLAUDE_COMMAND / _COMMAND_ARGS 注入，走的是与生产完全相同的配置路径。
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
        timeout: 90_000,
        windowsHide: true,
        encoding: 'utf8' as const,
        env: cliEnv({
          dataRoot,
          pgUrl: pgServer.url,
          extraEnv: {
            // 把 Claude Code 换成假 CLI —— 走的是真实的配置项，不是测试后门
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

/**
 * 每个用例一套独立的库与数据根。
 *
 * 数据库必须**逐用例**新建，不能全文件共用一个：Agent 名称是唯一的
 * （`say agent:<name>` 不能有歧义），共用一个库会让第二个用例建同名 Agent 时
 * 撞 conflict，而且它解析到的是上一个用例那个工作目录已被删掉的旧记录——
 * 症状是莫名其妙的"工作目录不存在"，与真实缺陷长得一模一样。
 */
beforeEach(async () => {
  pgServer = await startFakePgServer();
  dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent-agentcli-'));
  agentCwd = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent-agentcwd-'));
});

afterEach(async () => {
  // 守护进程停机会连带停掉它起的全部 Agent 子进程，不留孤儿
  await runCli(['daemon', 'stop']);
  await pgServer?.stop();
  removeTempDir(agentCwd);
});

async function createAgent(name = 'w1', extra: string[] = []): Promise<CliResult> {
  return runCli(['agent', 'create', name, '--cwd', agentCwd, ...extra]);
}

describe('coagent agent 命令面', () => {
  it('create → list → show 全链路可用，且状态是运行中', async () => {
    const created = await createAgent();
    assert.equal(created.code, 0, `创建失败：${created.stderr}`);
    assert.match(created.stdout, /Agent 已创建/);

    const list = await runCli(['agent', 'list', '--json']);
    assert.equal(list.code, 0);
    const listed = JSON.parse(list.stdout);
    assert.equal(listed.count, 1);
    assert.equal(listed.agents[0].name, 'w1');
    assert.equal(listed.agents[0].state, 'active');
    assert.equal(listed.agents[0].cwd, fs.realpathSync(agentCwd), 'cwd 必须落成绝对路径供日后 resume');

    const show = await runCli(['agent', 'show', 'w1', '--json']);
    assert.equal(show.code, 0);
    const shown = JSON.parse(show.stdout);
    assert.equal(shown.vendor, 'claude-code');
    assert.ok(typeof shown.pid === 'number', 'show 应报告常驻进程 pid');
  });

  it('say 注入消息 → agent logs 看得到往返（同一条事件日志的投影）', async () => {
    const created = await createAgent();
    assert.equal(created.code, 0, `创建失败：${created.stderr}
${created.stdout}`);
    const said = await runCli(['say', 'agent:w1', '你好呀']);
    assert.equal(said.code, 0, `say 失败：${said.stderr}`);

    // Agent 回复是异步的，轮询到出现为止
    let logs: CliResult | null = null;
    for (let i = 0; i < 40; i++) {
      logs = await runCli(['agent', 'logs', 'w1']);
      if (/回合结束/.test(logs.stdout)) break;
      await new Promise((r) => setTimeout(r, 500));
    }
    assert.ok(logs && /你 → 你好呀/.test(logs.stdout), `应看到注入的消息：${logs?.stdout}`);
    assert.ok(/Agent → .*你好呀/.test(logs!.stdout), `应看到 Agent 的回复：${logs!.stdout}`);
    assert.ok(/回合结束（成功）/.test(logs!.stdout));
  });

  it('watch 实时收到事件流（与 logs 同源）', async () => {
    await createAgent();

    // 先起 watch，再发消息，验的是实时推送而不是补投
    const watching = runCli([
      '--quiet',
      '--jsonl',
      'watch',
      'agent:w1',
      '--max-events',
      '4',
      '--timeout',
      '30',
    ]);
    await new Promise((r) => setTimeout(r, 1500));
    const said = await runCli(['say', 'agent:w1', '在干嘛']);
    assert.equal(said.code, 0);

    const result = await watching;
    assert.equal(result.code, 0, `watch 失败：${result.stderr}`);
    const events = result.stdout
      .split('\n')
      .filter((line) => line.trim().length > 0)
      .map((line) => JSON.parse(line));
    assert.ok(events.length > 0, 'watch 应收到事件');
    assert.ok(
      events.every((e) => typeof e.seq === 'number' && e.agentId),
      '每条都应是带 agentId 的内核事件',
    );
    assert.ok(
      events.some((e) => e.type === 'agent.message.text'),
      `应收到 Agent 的文本事件，实得：${events.map((e) => e.type).join(',')}`,
    );
  });

  it('watch 的目标不存在时立刻报 agent_not_found（退出码 3），不干等', async () => {
    await runCli(['daemon', 'start']);
    const result = await runCli(['watch', 'agent:nobody', '--timeout', '30']);
    assert.equal(result.code, 3, '未找到应为退出码 3');
    assert.match(result.stdout + result.stderr, /找不到 Agent/);
  });

  it('sleep 停进程保会话，再 say 自动唤醒并 resume', async () => {
    await createAgent();

    // 先真的说一句话，让 CLI 侧的会话建立起来——没建立过的会话没得续，
    // 那种情况下重启只能是"开新会话"，不是这条用例要验的东西。
    await runCli(['say', 'agent:w1', '先聊一句']);
    for (let i = 0; i < 40; i++) {
      if (/会话就绪/.test((await runCli(['agent', 'logs', 'w1'])).stdout)) break;
      await new Promise((r) => setTimeout(r, 500));
    }

    const slept = await runCli(['agent', 'sleep', 'w1', '--json']);
    assert.equal(slept.code, 0);
    assert.equal(JSON.parse(slept.stdout).state, 'sleeping');

    const sessionBefore = JSON.parse((await runCli(['agent', 'show', 'w1', '--json'])).stdout).sessionId;
    assert.ok(sessionBefore, '休眠后会话 id 必须留着，否则无从续接');

    const said = await runCli(['say', 'agent:w1', '醒醒']);
    assert.equal(said.code, 0);

    let logs: CliResult | null = null;
    for (let i = 0; i < 40; i++) {
      logs = await runCli(['agent', 'logs', 'w1']);
      if (/唤醒，已 resume 续接原会话/.test(logs.stdout)) break;
      await new Promise((r) => setTimeout(r, 500));
    }
    assert.ok(
      logs && /唤醒，已 resume 续接原会话/.test(logs.stdout),
      `唤醒必须显示为续接原会话而不是首次启动：${logs?.stdout}`,
    );
    // SPEC §2 约束 4：resume 必须回原 cwd
    assert.match(logs!.stdout, new RegExp(`cwd=${agentCwd.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&')}`));

    const sessionAfter = JSON.parse((await runCli(['agent', 'show', 'w1', '--json'])).stdout).sessionId;
    assert.equal(sessionAfter, sessionBefore, '唤醒后必须还是同一个会话，上下文才算延续');
  });

  it('未知 Agent 的 say 报 agent_not_found，退出码 3，不打堆栈', async () => {
    await runCli(['daemon', 'start']);
    const result = await runCli(['say', 'agent:nobody', 'hi']);
    assert.equal(result.code, 3);
    assert.match(result.stdout + result.stderr, /找不到 Agent/);
    assert.ok(!/at .*\.ts:\d+/.test(result.stderr), '不应打印堆栈');
  });

  /**
   * 15 号票起 `task:` 成了 `say` 的合法目标（人往任务线程插话），所以它不再是
   * "写错了前缀"。这条用例改成钉住**仍然不支持**的那一类前缀。
   *
   * 换成 `project:`：项目上没有"对着它说话"的语义（项目活动流是投影，不是线程），
   * 而人最可能顺手试的正是它。静默当成 Agent 名称的后果是一条投给不存在对象的消息，
   * 而 CLI 会说"发出去了"。
   */
  it('目标类型写错报用法错误，不静默当成名称', async () => {
    await runCli(['daemon', 'start']);
    const result = await runCli(['say', 'project:prj_1', 'hi']);
    assert.equal(result.code, 2, '参数不合法应为退出码 2');
    // 断言"报了用法错误并指出实得的是什么"，不钉合法目标的**枚举写法**：
    // 26 号票把文案从"agent 目标、task 目标或 conversation 目标"改成
    // "agent、task、conversation 或 team 目标"，钉写法的断言当场就红了，
    // 而这条用例真正要守的是"不静默当成名称"，与枚举怎么排版无关。
    assert.match(result.stdout + result.stderr, /只接受.*目标/);
    assert.match(result.stdout + result.stderr, /project:prj_1/, '要说清是哪个目标写错了');
  });

  /**
   * 而 `task:` 现在是合法目标——写对了前缀、对象不存在，那是 not_found（退出码 3），
   * 不是用法错误。两者必须分得开：脚本靠退出码区分"我命令敲错了"与"那个任务没了"。
   */
  it('task: 目标合法，对象不存在时报 not_found（退出码 3）而不是用法错误', async () => {
    await runCli(['daemon', 'start']);
    const result = await runCli(['say', 'task:tsk_nope', 'hi']);
    assert.equal(result.code, 3, `实得退出码 ${result.code}：${result.stderr}`);
  });

  it('--json 时 stdout 是纯 JSON（进度提示不污染管道）', async () => {
    const created = await createAgent('w-json', ['--json']);
    assert.equal(created.code, 0);
    const parsed = JSON.parse(created.stdout);
    assert.equal(parsed.name, 'w-json');
  });
});

describe('coagent agent：内核重启后的一致性', () => {
  it('守护进程停机会停掉 Agent 子进程，重启后 Agent 记录仍在（真相在 DB）', async () => {
    await createAgent();
    const before = JSON.parse((await runCli(['agent', 'show', 'w1', '--json'])).stdout);
    assert.ok(typeof before.pid === 'number');

    await runCli(['daemon', 'stop']);
    await new Promise((r) => setTimeout(r, 800));
    assert.throws(() => process.kill(before.pid, 0), 'Agent 子进程应随守护进程一起退出');

    await runCli(['daemon', 'start']);
    const after = JSON.parse((await runCli(['agent', 'show', 'w1', '--json'])).stdout);
    assert.equal(after.id, before.id, 'Agent 记录必须还在');
    assert.equal(after.sessionId, before.sessionId, '会话 id 要留着，重启后才能续接');
    assert.equal(after.cwd, before.cwd, 'SPEC §2 约束 4：工作目录必须持久化');
  });
});

describe('coagent agent disable / enable（SPEC §6 的 Disabled 态，票 010）', () => {
  it('disable 后 say 报冲突（退出码 4），enable 后又能唤醒', async () => {
    await createAgent();

    const disabled = await runCli(['agent', 'disable', 'w1', '--reason', '在改它的目录', '--json']);
    assert.equal(disabled.code, 0);
    assert.equal(JSON.parse(disabled.stdout).state, 'disabled');

    const rejected = await runCli(['say', 'agent:w1', '在吗']);
    // 22 号票：这里以前是 7（precondition_failed）。7 那一档在本项目里一路都指
    // "环境里缺东西"（Docker 没起、CLI 没装），处置是去环境里动手然后重试；
    // 而"这个 Agent 被你停用了"重试一万次也没用，是冲突（SPEC §13 点名的那一档）。
    assert.equal(rejected.code, 4, 'conflict 的稳定退出码');
    assert.match(rejected.stderr, /停用/);
    assert.ok(!/at Object|at async/.test(rejected.stderr), '给人看的错误不该带堆栈');
    assert.match(rejected.stderr, /agent enable/, '要告诉人下一步怎么办');

    const enabled = await runCli(['agent', 'enable', 'w1', '--json']);
    assert.equal(enabled.code, 0);
    assert.equal(JSON.parse(enabled.stdout).state, 'sleeping', '启用默认不拉进程');

    const said = await runCli(['say', 'agent:w1', '现在呢']);
    assert.equal(said.code, 0);
  });
});

describe('coagent agent：内核重启后的对账（SPEC §6）', () => {
  it('守护进程被强杀后重启 → 库里的 active 被对账成 sleeping，消息仍能唤醒', async () => {
    // 建模"内核崩了"而不是干净停机：干净停机会自己把状态落成 sleeping，
    // 对账那条路就走不到了。这里直接杀守护进程的 pid（只杀这一个 pid）。
    await createAgent();
    const before = JSON.parse((await runCli(['agent', 'show', 'w1', '--json'])).stdout);
    assert.equal(before.state, 'active');

    const state = JSON.parse(
      fs.readFileSync(path.join(dataRoot, 'daemon.json'), 'utf8'),
    ) as { pid: number };
    process.kill(state.pid, 'SIGKILL');
    await new Promise((r) => setTimeout(r, 1200));
    try {
      process.kill(before.pid, 'SIGKILL'); // 顺手收掉可能被留下的那个 CLI 子进程
    } catch {
      /* 已经没了 */
    }

    await runCli(['daemon', 'start']);
    const after = JSON.parse((await runCli(['agent', 'show', 'w1', '--json'])).stdout);
    assert.equal(after.state, 'sleeping', '库里写着 active 但没有进程 → 对账降级为休眠');
    assert.equal(after.sessionId, before.sessionId, '会话存档要留着');

    const logs = await runCli(['agent', 'logs', 'w1', '-n', '100']);
    assert.match(logs.stdout, /对账|reconcil/i, '对账必须留痕，不能静默修复');

    // "运行中任务不悬死"靠的就是这条：对账之后消息照样能唤醒它
    const said = await runCli(['say', 'agent:w1', '你还在吗']);
    assert.equal(said.code, 0);
  });
});
