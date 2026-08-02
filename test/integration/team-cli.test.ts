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
import { ERROR_EXIT_CODE } from '../../src/shared/errors.js';

/**
 * `coagent team list|show|create|add|remove|spawn`（05 号票第 5、6 条；SPEC §13）。
 *
 * 全程经真的 CLI 子进程 + 真的守护进程 + 真的 REST，只有 PostgreSQL 换成进程内的
 * PGlite（线路协议仍是真的）。**团队目录是真文件**——本票的核心契约是"文件为真相"，
 * 用假文件系统验它等于不验。
 *
 * 这里同时是"内置模板随包分发"的唯一端到端证据：守护进程一起来，
 * `~/.coagenthub/teams/coding/` 就该在盘上，且 `team list` 读得到。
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

const teamsDir = (): string => path.join(dataRoot, 'teams');

beforeEach(async () => {
  pgServer = await startFakePgServer();
  dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent-teamcli-'));
});

afterEach(async () => {
  await runCli(['daemon', 'stop', '--quiet']).catch(() => undefined);
  await pgServer?.stop();
  removeTempDir(dataRoot);
});

interface TeamListJson {
  teams: Array<{
    name: string;
    title: string;
    dir: string;
    memberCount: number;
    members: Array<{ name: string; role: string; vendor: string; promptChars: number }>;
  }>;
  broken: Array<{ name: string; message: string }>;
  count: number;
}

interface TeamJson {
  name: string;
  title: string;
  dir: string;
  files: { teamYaml: string; reposYaml: string | null; promptsDir: string };
  memberCount: number;
  members: Array<{
    name: string;
    role: string;
    vendor: string;
    model: string | null;
    promptFile: string;
    identityPrompt?: string;
    instances: Array<{ id: string; name: string; state: string }>;
  }>;
  repos: Array<{ name: string; path: string; exists: boolean }>;
  unmatchedInstances: Array<{ name: string }>;
}

describe('内置三套模板随包分发（05 号票第 6 条出 v0，20 号票精修为三套）', () => {
  it('守护进程一起来，coding / research / writing 就在盘上，且 list 读得到', async () => {
    const listed = await runCli(['team', 'list', '--json']);
    assert.equal(listed.code, 0, listed.stderr);
    const list = json<TeamListJson>(listed);

    assert.equal(list.count, 3);
    assert.deepEqual(
      list.teams.map((t) => t.name),
      ['coding', 'research', 'writing'],
    );
    const coding = list.teams.find((t) => t.name === 'coding')!;
    assert.deepEqual(
      coding.members.map((m) => [m.name, m.role]),
      [
        ['lead', 'leader'],
        ['dev', 'worker'],
        ['reviewer', 'worker'],
      ],
    );
    // 身份提示词不是空壳
    for (const member of coding.members) {
      assert.ok(member.promptChars > 80, `coding/${member.name} 的身份提示词太短`);
    }

    // 真文件，不是内存里的东西
    assert.ok(fs.existsSync(path.join(teamsDir(), 'coding', 'team.yaml')));
    assert.ok(fs.existsSync(path.join(teamsDir(), 'coding', 'prompts', 'dev.md')));
    assert.ok(fs.existsSync(path.join(teamsDir(), 'research', 'prompts', 'searcher.md')));
    assert.ok(fs.existsSync(path.join(teamsDir(), 'writing', 'prompts', 'editor.md')));
    assert.deepEqual(list.broken, []);
  });

  it('写出内置模板这件事会被说出来 —— 静默冒出一个目录与静默不冒出同样糟', async () => {
    const started = await runCli(['daemon', 'start']);
    assert.equal(started.code, 0, started.stderr);
    assert.match(`${started.stdout}\n${started.stderr}`, /内置团队模板/);
  });

  it('人改了内置模板，平台不覆盖（重启守护进程也不覆盖）', async () => {
    await runCli(['team', 'list', '--quiet']);
    const promptFile = path.join(teamsDir(), 'coding', 'prompts', 'dev.md');
    fs.writeFileSync(promptFile, '# 我改过了\n', 'utf8');

    await runCli(['daemon', 'restart']);
    const shown = await runCli(['team', 'show', 'coding', '--json']);
    const team = json<TeamJson>(shown);
    assert.equal(team.members.find((m) => m.name === 'dev')!.identityPrompt, '# 我改过了\n');
  });
});

describe('coagent team create / show / add / remove', () => {
  it('create → show → add → remove 全程可用', async () => {
    const created = await runCli([
      'team',
      'create',
      'fieldwork',
      '--title',
      '调研小队',
      '--leader',
      'lead',
      '--member',
      'digger',
      '--json',
    ]);
    assert.equal(created.code, 0, created.stderr);
    const team = json<TeamJson>(created);
    assert.equal(team.name, 'fieldwork');
    assert.equal(team.memberCount, 2);
    assert.ok(fs.existsSync(path.join(teamsDir(), 'fieldwork', 'prompts', 'digger.md')));

    const added = await runCli(['team', 'add', 'fieldwork', 'writer', '--vendor', 'codex', '--json']);
    assert.equal(added.code, 0, added.stderr);
    assert.equal(json<{ promptCreated: boolean }>(added).promptCreated, true);

    const shown = json<TeamJson>(await runCli(['team', 'show', 'fieldwork', '--json']));
    assert.equal(shown.memberCount, 3);
    assert.equal(shown.members.find((m) => m.name === 'writer')!.vendor, 'codex');

    const removed = await runCli(['team', 'remove', 'fieldwork', 'writer', '--json']);
    assert.equal(removed.code, 0, removed.stderr);
    assert.equal(json<{ removed: string }>(removed).removed, 'writer');
    // 身份提示词文件保留：那是模板作者写的内容
    assert.ok(fs.existsSync(path.join(teamsDir(), 'fieldwork', 'prompts', 'writer.md')));
  });

  it('人类可读输出必须告诉人**去改哪个文件** —— 团队是文件资产，不是设置界面', async () => {
    await runCli(['team', 'create', 'fieldwork', '--member', 'digger', '--quiet']);
    const shown = await runCli(['team', 'show', 'fieldwork']);
    assert.equal(shown.code, 0, shown.stderr);

    assert.match(shown.stdout, /team\.yaml/);
    assert.match(shown.stdout, /prompts/);
    assert.match(shown.stdout, /直接改/);
    // 三层裁剪：人只需要写身份层，这一点要说清楚，否则模板作者会去抄平台协议
    const created = await runCli(['team', 'create', 'another', '--member', 'x']);
    assert.match(created.stdout, /平台协议层/);
    assert.match(created.stdout, /它是谁、擅长什么/);
  });

  it('add 会明说"重写 team.yaml，注释不保留"；remove 会明说"Agent 仍在"', async () => {
    await runCli(['team', 'create', 'fieldwork', '--member', 'digger', '--quiet']);
    const added = await runCli(['team', 'add', 'fieldwork', 'writer']);
    assert.match(added.stdout, /注释不会保留/);

    await runCli(['team', 'spawn', 'fieldwork', 'digger', '--no-start', '--quiet']);
    const removed = await runCli(['team', 'remove', 'fieldwork', 'digger']);
    assert.match(removed.stdout, /仍在/);
    assert.match(removed.stdout, /fieldwork-digger/);
  });

  it('团队名写错 → 退出码 3（not_found），错误是中文一句话', async () => {
    const missing = await runCli(['team', 'show', 'nope']);
    // 退出码从错误码表派生，不手写数字（手写会让同一个码在不同命令上不一致）
    assert.equal(missing.code, ERROR_EXIT_CODE.not_found);
    assert.match(missing.stderr, /找不到团队/);
    assert.equal(missing.stdout, '', 'stdout 只出结果（SPEC §13）');
  });

  it('--vendor / --role 写错在 CLI 侧就报错，不发一个必然失败的请求', async () => {
    const badVendor = await runCli(['team', 'create', 'x', '--vendor', 'gpt']);
    assert.notEqual(badVendor.code, 0);
    assert.match(badVendor.stderr, /claude-code/);

    const badRole = await runCli(['team', 'add', 'coding', 'y', '--role', 'manager']);
    assert.notEqual(badRole.code, 0);
    assert.match(badRole.stderr, /leader \/ worker/);
  });
});

describe('文件为真相（票上第 1 条）', () => {
  it('手改 team.yaml 之后，下一条命令就是新值 —— 不必重启守护进程', async () => {
    await runCli(['team', 'create', 'fieldwork', '--member', 'digger', '--quiet']);
    assert.equal(
      json<TeamJson>(await runCli(['team', 'show', 'fieldwork', '--json'])).members[0]!.vendor,
      'claude-code',
    );

    fs.writeFileSync(
      path.join(teamsDir(), 'fieldwork', 'team.yaml'),
      [
        'title: 我自己改的',
        'members:',
        '  - name: digger',
        '    role: worker',
        '    vendor: codex',
        '    model: gpt-5-codex',
      ].join('\n'),
      'utf8',
    );

    const after = json<TeamJson>(await runCli(['team', 'show', 'fieldwork', '--json']));
    assert.equal(after.title, '我自己改的');
    assert.equal(after.members[0]!.vendor, 'codex');
    assert.equal(after.members[0]!.model, 'gpt-5-codex');
  });

  it('手写的 repos.yaml 直接生效，路径不存在会被标出来但不算错', async () => {
    await runCli(['team', 'create', 'fieldwork', '--member', 'digger', '--quiet']);
    fs.writeFileSync(
      path.join(teamsDir(), 'fieldwork', 'repos.yaml'),
      [
        'repos:',
        '  - name: app',
        `    path: ${dataRoot.replace(/\\/g, '/')}`,
        '  - name: gone',
        // 完整绝对路径（Windows 拒绝 `/nope/nope` 这种根相对路径）但确实不存在
        `    path: ${path.join(dataRoot, 'nope', 'nope').replace(/\\/g, '/')}`,
      ].join('\n'),
      'utf8',
    );

    const shown = await runCli(['team', 'show', 'fieldwork', '--json']);
    const team = json<TeamJson>(shown);
    assert.deepEqual(
      team.repos.map((r) => [r.name, r.exists]),
      [
        ['app', true],
        ['gone', false],
      ],
    );

    const human = await runCli(['team', 'show', 'fieldwork']);
    assert.match(human.stdout, /这个路径此刻不存在/);
  });

  it('写坏了要当场知道：错误带文件名与行号，且这个团队进 broken 而不是消失', async () => {
    await runCli(['team', 'create', 'fieldwork', '--member', 'digger', '--quiet']);
    fs.writeFileSync(
      path.join(teamsDir(), 'fieldwork', 'team.yaml'),
      ['members:', '  - name: digger', '    role: worker', '    vender: codex'].join('\n'),
      'utf8',
    );

    const listed = await runCli(['team', 'list', '--json']);
    assert.equal(listed.code, 0, '一个团队写坏了不该让整条 list 失败');
    const list = json<TeamListJson>(listed);
    assert.equal(list.broken.length, 1);
    assert.equal(list.broken[0]!.name, 'fieldwork');
    assert.match(list.broken[0]!.message, /vender/);
    assert.match(list.broken[0]!.message, /vendor/);

    // 人类可读输出要把它顶到最前面
    const human = await runCli(['team', 'list']);
    assert.match(human.stdout, /读不进来/);
    assert.ok(human.stdout.indexOf('读不进来') < human.stdout.indexOf('coding'));
  });

  it('YAML 写法超出子集时报错带行号，人能直接跳过去改', async () => {
    await runCli(['team', 'create', 'fieldwork', '--member', 'digger', '--quiet']);
    fs.writeFileSync(
      path.join(teamsDir(), 'fieldwork', 'team.yaml'),
      ['members:', '  - name: digger', '    role: worker', '    vendor: yes'].join('\n'),
      'utf8',
    );
    const list = json<TeamListJson>(await runCli(['team', 'list', '--json']));
    assert.equal(list.broken.length, 1);
    assert.match(list.broken[0]!.message, /第 4 行/);
    assert.match(list.broken[0]!.message, /true/);
  });
});

describe('coagent team spawn：人这一侧的按模板实例化', () => {
  it('成功提示使用真实存在的 do --agent 选项', async () => {
    const spawned = await runCli([
      'team',
      'spawn',
      'coding',
      'dev',
      '--cwd',
      dataRoot,
      '--no-start',
    ]);
    assert.equal(spawned.code, 0, spawned.stderr);
    assert.match(spawned.stdout, /coagent do .* --direct --agent coding-dev/);
    assert.doesNotMatch(spawned.stdout, /--assignee/);
  });

  it('按模板起一个 Agent，身份来自文件，团队归属落库', async () => {
    // 注意别在这之前手工建出 teams/fieldwork —— `team create` 遇到已存在的目录会
    // 正确地拒绝（"团队目录里可能有你自己的内容，平台不覆盖它"）。
    await runCli(['team', 'create', 'fieldwork', '--member', 'digger', '--vendor', 'codex', '--quiet']);
    fs.writeFileSync(
      path.join(teamsDir(), 'fieldwork', 'prompts', 'digger.md'),
      '# 我是检索员，只信一手资料\n',
      'utf8',
    );

    // --no-start：只登记不拉起进程，不烧任何额度
    const spawned = await runCli([
      'team',
      'spawn',
      'fieldwork',
      'digger',
      '--cwd',
      dataRoot,
      '--no-start',
      '--json',
    ]);
    assert.equal(spawned.code, 0, spawned.stderr);
    const result = json<{ agent: { name: string; vendor: string; state: string }; promptFile: string }>(
      spawned,
    );
    assert.equal(result.agent.name, 'fieldwork-digger');
    assert.equal(result.agent.vendor, 'codex');
    assert.equal(result.agent.state, 'sleeping');
    assert.equal(result.promptFile, 'prompts/digger.md');

    // team show 里能看出这个成员位已经有人
    const team = json<TeamJson>(await runCli(['team', 'show', 'fieldwork', '--json']));
    assert.equal(team.members[0]!.instances.length, 1);
    assert.equal(team.members[0]!.instances[0]!.name, 'fieldwork-digger');

    // agent list 里也看得到它，且带着团队归属
    const agents = json<{ agents: Array<{ name: string; teamId: string | null }> }>(
      await runCli(['agent', 'list', '--json']),
    );
    assert.equal(agents.agents.find((a) => a.name === 'fieldwork-digger')!.teamId, 'fieldwork');
  });

  it('内置模板的 leader 成员起得出来（06 号票解锁），第二个被挡住', async () => {
    const spawned = await runCli([
      'team',
      'spawn',
      'coding',
      'lead',
      '--cwd',
      dataRoot,
      '--no-start',
      '--json',
    ]);
    assert.equal(spawned.code, 0, spawned.stderr);
    assert.equal(json<{ agent: { name: string } }>(spawned).agent.name, 'coding-lead');

    // 一个团队只能有一个 Leader（SPEC §5）：换个名字也不行
    const second = await runCli([
      'team',
      'spawn',
      'coding',
      'lead',
      '--name',
      'coding-lead-2',
      '--cwd',
      dataRoot,
      '--no-start',
    ]);
    assert.notEqual(second.code, 0);
    assert.match(second.stderr, /plan\.md/);
  });
});

/**
 * 团队频道（SPEC §7：会话组织是"人机频道 / **每团队频道** / 任务线程"）。
 *
 * 内核侧本来就齐了——事件带 team_id、`GET /api/events?teamId=`、WS 过滤器都在。
 * 缺的是人的入口，而缺着的症状是"平台说有团队频道，人却没有任何办法看它"。
 */
describe('coagent watch team:<名字>：团队频道 = 同一条事件流按 team_id 的投影', () => {
  it('旁听得到团队里发生的事，且用的是同一套渲染', async () => {
    const spawned = await runCli([
      'team',
      'spawn',
      'coding',
      'dev',
      '--cwd',
      dataRoot,
      '--no-start',
      '--json',
    ]);
    assert.equal(spawned.code, 0, spawned.stderr);

    const watched = await runCli([
      'watch',
      'team:coding',
      '--since',
      '0',
      '--max-events',
      '1',
      '--timeout',
      '20',
      '--jsonl',
    ]);
    assert.equal(watched.code, 0, watched.stderr);
    const first = JSON.parse(watched.stdout.split(/\r?\n/)[0]!) as {
      teamId: string;
      type: string;
    };
    assert.equal(first.teamId, 'coding', '团队频道里的每一条都带着 team_id');
    // 机器协议只让 stdout 承载逐行事件，并压制非必要进度；目标解析成功已由上面的
    // teamId 与真实事件证明，不应再要求一条污染自动化诊断通道的提示。
    assert.equal(watched.stderr, '');
  });

  it('团队不存在时立刻报 not_found（退出码 3），不订一条永远没事件的流', async () => {
    const missing = await runCli(['watch', 'team:no-such-team', '--max-events', '1', '--timeout', '10']);
    assert.equal(missing.code, ERROR_EXIT_CODE.not_found, missing.stderr);
    assert.equal(missing.stdout, '');
    assert.match(missing.stderr, /no-such-team/);
  });
});
