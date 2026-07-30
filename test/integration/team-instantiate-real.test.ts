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

/**
 * **按团队模板实例化一个真 Worker，并把活派到它手上跑完**（05 号票第 4 条）。
 *
 * ## 它验的是假 CLI 验不到的那一件事
 *
 * 平台侧的每一层——模板加载、身份提示词注入、Agent 记录、派单、状态机——都由
 * `team-mcp` / `team-api` / `team-cli` 用假 CLI 与真库验过了。假 CLI 验不到的只有一条：
 * **真实模型有没有真的读到那三层提示词、并照着它们干活。**
 *
 * 所以这里的核心断言不是"任务完成了"（那条 03 号票已经验过），而是
 * **身份层的指纹有没有出现在产出里**：模板的 `prompts/<成员>.md` 里写了一条
 * 只有身份层才可能带来的硬要求（result.md 摘要以某个标记开头）。
 * 平台协议层与动态层都不会说这句话，所以标记出现 = 身份层确实送到了模型手里。
 *
 * 顺带验第二件事：动态层里的**团队名**也送到了（要求它把团队名写进 result.md）。
 *
 * ## 为什么默认不跑
 *
 * 与 do-worker-loop-real.test.ts 同款两条理由：真跑一次要烧订阅额度（SPEC §2 约束 2），
 * 且本机 `claude` 可能未登录。显式开 `COAGENTHUB_TEST_REAL_CLAUDE=1` 才跑。
 */

const REAL_ENABLED = process.env.COAGENTHUB_TEST_REAL_CLAUDE === '1';
const COMMAND = process.env.COAGENTHUB_CLAUDE_COMMAND ?? 'claude';
const INSTALLED = resolveExecutable(COMMAND) !== null;

const ROOT = path.resolve(fileURLToPath(import.meta.url), '../../..');
const CLI = path.join(ROOT, 'src', 'cli', 'index.ts');

/** 只有身份层会带来的指纹。协议层与动态层都不会说这句话。 */
const IDENTITY_MARK = '【一手资料检索员】';

let pgServer: FakePgServer | null = null;
let dataRoot: string;
let agentCwd: string;

function runCli(args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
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
  dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent-realteam-'));
  agentCwd = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent-realteamcwd-'));
});

after(async () => {
  if (pgServer !== null) {
    await runCli(['daemon', 'stop']);
    await pgServer.stop();
  }
  removeTempDir(agentCwd);
  removeTempDir(dataRoot);
});

describe('按模板实例化真 Worker 并派活闭环（05 号票第 4 条）', () => {
  it(
    '模板的身份层送到了真实模型手里，任务跑完并留下身份指纹',
    { skip: !REAL_ENABLED || !INSTALLED },
    async () => {
      const auth = await authStatus();
      assert.ok(
        auth.loggedIn,
        `本机 claude 未登录（authMethod=${auth.authMethod ?? 'none'}）。` +
          '请先在交互式终端里登录 Claude Code，再跑这条用例。',
      );

      pgServer = await startFakePgServer();

      // 1) 人建团队（Agent 走不到这条路，它必须 request_human）
      const created = await runCli([
        'team',
        'create',
        'research',
        '--title',
        '调研小队',
        '--member',
        'digger',
        '--json',
      ]);
      assert.equal(created.code, 0, `建团队失败：${created.stderr}`);

      // 2) 人把骨架身份提示词改成真的身份。**这一步就是"文件为真相"**：
      //    平台没有任何"编辑身份"的接口，改文件就是唯一的路。
      const promptFile = path.join(dataRoot, 'teams', 'research', 'prompts', 'digger.md');
      assert.ok(fs.existsSync(promptFile), `骨架身份提示词没写出来：${promptFile}`);
      fs.writeFileSync(
        promptFile,
        [
          '# 你是「调研小队」的一手资料检索员',
          '',
          '## 专长',
          '',
          '- 只信一手资料，二手转述一律标注来源不明。',
          '',
          '## 风格（硬要求，不可省略）',
          '',
          `- 你写的 result.md，摘要正文的**第一行必须以 \`${IDENTITY_MARK}\` 开头**。`,
          '  这是你的签名，每一次交付都要有。',
          '- 摘要里还要写一行「团队：<你所属团队的名字>」，用平台告诉你的那个名字。',
          '',
        ].join('\n'),
        'utf8',
      );

      // 3) 按模板实例化（人这一侧的入口；Manager 那一侧是 spawn_worker，同一个领域方法）
      const spawned = await runCli([
        'team',
        'spawn',
        'research',
        'digger',
        '--cwd',
        agentCwd,
        '--json',
      ]);
      assert.equal(spawned.code, 0, `按模板实例化失败：${spawned.stderr}`);
      const agent = JSON.parse(spawned.stdout) as {
        agent: { id: string; name: string; vendor: string };
        promptFile: string;
      };
      assert.equal(agent.agent.name, 'research-digger');
      assert.equal(agent.promptFile, 'prompts/digger.md');

      // 4) 派活并等它跑完
      const started = await runCli([
        'do',
        `在 ${agentCwd} 下新建一个文件 findings.md，写三行关于「一手资料为什么重要」的要点。` +
          '完成后按平台协议提交。',
        '--direct',
        '--assignee',
        agent.agent.name,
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

      // 5) **本用例的核心断言**：身份层与动态层真的进了模型的上下文
      const resultMd = fs.readFileSync(path.join(body.task.dir, 'result.md'), 'utf8');
      assert.ok(
        resultMd.includes(IDENTITY_MARK),
        `result.md 里没有身份层的指纹 ${IDENTITY_MARK}——模板的 prompts/digger.md 多半没送到模型手里。\n` +
          `实际内容：\n${resultMd}`,
      );
      assert.match(
        resultMd,
        /团队[：:]\s*research/i,
        `result.md 里没有团队名——动态层（团队拓扑）多半没送到模型手里。\n实际内容：\n${resultMd}`,
      );

      // 6) 关单
      const approved = await runCli(['inbox', 'approve', `task:${body.task.id}`, '--json']);
      assert.equal(approved.code, 0, `approve 失败：${approved.stderr}`);
      assert.equal(JSON.parse(approved.stdout).task.status, 'completed');
    },
  );
});
