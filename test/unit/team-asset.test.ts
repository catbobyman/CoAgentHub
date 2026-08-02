import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { removeTempDir } from '../helpers/tmpdir.js';
import { CoagentError } from '../../src/shared/errors.js';
import {
  listTeamNames,
  loadAllTeamAssets,
  loadTeamAsset,
} from '../../src/kernel/teams/store.js';
import { ensureBuiltinTeams, BUILTIN_CODING_TEAM } from '../../src/kernel/teams/builtin.js';

/**
 * 团队目录的加载与校验（05 号票第 1 条：**手改文件即生效**，文件为真相）。
 *
 * 这一整套的取景框是"人手写这些文件"。所以两件事必须钉死：
 *   1. 改完文件下一次读就生效——不许有缓存这一层；
 *   2. **写错了要当场知道**，且错误里要有文件名/字段名/该怎么写。
 *      未知键静默忽略的症状是"我明明配了 codex，起来的还是 claude-code"，
 *      而人会先怀疑平台没读文件、再怀疑缓存，最后才想到是拼写。
 */

let root: string;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent-teams-'));
});

afterEach(() => {
  removeTempDir(root);
});

function writeTeam(
  name: string,
  files: Record<string, string>,
): string {
  const dir = path.join(root, name);
  for (const [relative, content] of Object.entries(files)) {
    const target = path.join(dir, relative);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content, 'utf8');
  }
  return dir;
}

const MINIMAL = {
  'team.yaml': ['members:', '  - name: dev', '    role: worker', '    vendor: claude-code'].join('\n'),
  'prompts/dev.md': '# 我是 dev\n',
};

function expectFailure(run: () => unknown, ...patterns: RegExp[]): CoagentError {
  let caught: unknown;
  try {
    run();
  } catch (error) {
    caught = error;
  }
  assert.ok(caught instanceof CoagentError, '本该报错，实际成功了');
  for (const pattern of patterns) assert.match((caught as CoagentError).message, pattern);
  return caught as CoagentError;
}

describe('团队目录加载：读得进来的', () => {
  it('最小团队：成员名单 + 身份提示词，title 缺省用目录名', () => {
    writeTeam('coding', MINIMAL);
    const team = loadTeamAsset(root, 'coding');
    assert.equal(team.name, 'coding');
    assert.equal(team.title, 'coding');
    assert.equal(team.members.length, 1);
    assert.deepEqual(
      team.members.map((m) => [m.name, m.role, m.vendor, m.model, m.promptFile]),
      [['dev', 'worker', 'claude-code', null, 'prompts/dev.md']],
    );
    // 身份层正文随资产一起读出来：三层裁剪的第二层就是它
    assert.equal(team.members[0]!.identityPrompt, '# 我是 dev\n');
    // 没有 repos.yaml 是合法的 = 不管辖任何仓库
    assert.deepEqual(team.repos, []);
    assert.equal(team.files.reposYaml, null);
  });

  it('完整团队：厂商、角色、模型、自定义提示词路径、工具配置、仓库注册表', () => {
    const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent-repo-'));
    try {
      writeTeam('full', {
        'team.yaml': [
          'name: full',
          'title: 全套小队',
          'description: |',
          '  两行说明',
          '  第二行',
          'members:',
          '  - name: lead',
          '    role: leader',
          '    vendor: claude-code',
          '    description: 拆解与验收',
          '  - name: dev',
          '    role: worker',
          '    vendor: codex',
          '    model: gpt-5-codex',
          '    prompt: prompts/custom/dev.md',
          '    mcpServers:',
          '      - name: docs',
          '        type: http',
          '        url: https://example.invalid/mcp',
        ].join('\n'),
        'prompts/lead.md': '# lead\n',
        'prompts/custom/dev.md': '# dev\n',
        'repos.yaml': [
          'repos:',
          '  - name: here',
          `    path: ${repoDir.replace(/\\/g, '/')}`,
          '    description: 存在的仓库',
          '  - name: gone',
          // 必须是完整绝对路径（Windows 上根相对路径会被拒）但确实不存在
          `    path: ${path.join(repoDir, 'definitely', 'not', 'here').replace(/\\/g, '/')}`,
        ].join('\n'),
      });

      const team = loadTeamAsset(root, 'full');
      assert.equal(team.title, '全套小队');
      assert.equal(team.description, '两行说明\n第二行\n');
      assert.deepEqual(
        team.members.map((m) => m.name),
        ['lead', 'dev'],
      );
      const dev = team.members[1]!;
      assert.equal(dev.vendor, 'codex');
      assert.equal(dev.model, 'gpt-5-codex');
      assert.equal(dev.promptFile, 'prompts/custom/dev.md');
      assert.deepEqual(dev.mcpServers, [
        { name: 'docs', type: 'http', url: 'https://example.invalid/mcp' },
      ]);
      // 仓库路径不存在**不算校验失败**（模板可携带，拷过去时仓库还没克隆），
      // 但要如实标出来
      assert.deepEqual(
        team.repos.map((r) => [r.name, r.exists]),
        [
          ['here', true],
          ['gone', false],
        ],
      );
    } finally {
      removeTempDir(repoDir);
    }
  });

  it('手改文件即生效：改完下一次读就是新值（没有缓存这一层）', () => {
    const dir = writeTeam('coding', MINIMAL);
    assert.equal(loadTeamAsset(root, 'coding').members[0]!.vendor, 'claude-code');

    fs.writeFileSync(
      path.join(dir, 'team.yaml'),
      ['members:', '  - name: dev', '    role: worker', '    vendor: codex'].join('\n'),
      'utf8',
    );
    fs.writeFileSync(path.join(dir, 'prompts', 'dev.md'), '# 改过的身份\n', 'utf8');

    const reloaded = loadTeamAsset(root, 'coding');
    assert.equal(reloaded.members[0]!.vendor, 'codex');
    assert.equal(reloaded.members[0]!.identityPrompt, '# 改过的身份\n');
  });

  it('列目录：跳过点开头的与普通文件，按名字排序', () => {
    writeTeam('bbb', MINIMAL);
    writeTeam('aaa', MINIMAL);
    fs.mkdirSync(path.join(root, '.git'), { recursive: true });
    fs.writeFileSync(path.join(root, 'README.md'), 'x', 'utf8');
    assert.deepEqual(listTeamNames(root), ['aaa', 'bbb']);
  });

  it('teams 根目录压根不存在时返回空列表，不抛错', () => {
    assert.deepEqual(listTeamNames(path.join(root, 'nope')), []);
    assert.deepEqual(loadAllTeamAssets(path.join(root, 'nope')), { teams: [], broken: [] });
  });

  it('读不进来的团队**不跳过**，原样报进 broken', () => {
    writeTeam('good', MINIMAL);
    writeTeam('bad', { 'team.yaml': 'members:\n  - name: dev\n    role: worker\n    vender: codex\n' });

    const { teams, broken } = loadAllTeamAssets(root);
    assert.deepEqual(teams.map((t) => t.name), ['good']);
    assert.equal(broken.length, 1);
    assert.equal(broken[0]!.name, 'bad');
    // 跳过的症状是"我明明建了这个团队，list 里没有"——错误必须能指到那个字段
    assert.match(broken[0]!.message, /vender/);
    assert.match(broken[0]!.message, /vendor/);
  });
});

describe('团队目录校验：必须报错的（"写错了要知道"）', () => {
  it('目录不存在 → not_found，并指出期望的目录', () => {
    const error = expectFailure(() => loadTeamAsset(root, 'nope'), /找不到团队/, /nope/);
    assert.equal(error.code, 'not_found');
  });

  it('目录里没有 team.yaml → 说清"缺了它这个目录不是一个团队"', () => {
    fs.mkdirSync(path.join(root, 'empty'), { recursive: true });
    expectFailure(() => loadTeamAsset(root, 'empty'), /team\.yaml/, /不是一个团队/);
  });

  it('未知字段 → 报错并猜"你是想写 X 吗"', () => {
    writeTeam('t', {
      'team.yaml': 'members:\n  - name: dev\n    role: worker\n    vendor: claude-code\n    modle: x\n',
      'prompts/dev.md': '#\n',
    });
    expectFailure(() => loadTeamAsset(root, 't'), /modle/, /model/, /可用的字段/);
  });

  it('顶层未知字段同样报错，不静默忽略', () => {
    writeTeam('t', {
      'team.yaml': 'membres:\n  - name: dev\n',
      'prompts/dev.md': '#\n',
    });
    expectFailure(() => loadTeamAsset(root, 't'), /membres/);
  });

  it('team.yaml 的 name 与目录名不一致 → 不猜哪个对', () => {
    writeTeam('coding', {
      'team.yaml': 'name: 编码队\nmembers:\n  - name: dev\n    role: worker\n    vendor: claude-code\n',
      'prompts/dev.md': '#\n',
    });
    expectFailure(() => loadTeamAsset(root, 'coding'), /不一致时平台不猜/, /coding/);
  });

  it('成员的身份提示词文件不存在 → 报错，绝不给一个空身份', () => {
    writeTeam('t', {
      'team.yaml': 'members:\n  - name: dev\n    role: worker\n    vendor: claude-code\n',
    });
    expectFailure(() => loadTeamAsset(root, 't'), /身份提示词文件不存在/, /prompts[/\\]dev\.md/);
  });

  it('prompt 指到团队目录之外 → 拒绝（模板是可分享资产，不能变成任意文件读取器）', () => {
    writeTeam('t', {
      'team.yaml':
        'members:\n  - name: dev\n    role: worker\n    vendor: claude-code\n    prompt: ../../secret.md\n',
      'prompts/dev.md': '#\n',
    });
    fs.writeFileSync(path.join(root, '..', 'secret.md'), 'x', 'utf8');
    try {
      expectFailure(() => loadTeamAsset(root, 't'), /团队目录之外/, /可携带资产/);
    } finally {
      fs.rmSync(path.join(root, '..', 'secret.md'), { force: true });
    }
  });

  it('成员名重复 → 报错（成员名同时是文件名与 Agent 名）', () => {
    writeTeam('t', {
      'team.yaml': [
        'members:',
        '  - name: dev',
        '    role: worker',
        '    vendor: claude-code',
        '  - name: dev',
        '    role: worker',
        '    vendor: codex',
      ].join('\n'),
      'prompts/dev.md': '#\n',
    });
    expectFailure(() => loadTeamAsset(root, 't'), /重复/, /dev/);
  });

  it('两个 leader → 报错（SPEC §5：一个团队一个 Leader）', () => {
    writeTeam('t', {
      'team.yaml': [
        'members:',
        '  - name: l1',
        '    role: leader',
        '    vendor: claude-code',
        '  - name: l2',
        '    role: leader',
        '    vendor: claude-code',
      ].join('\n'),
      'prompts/l1.md': '#\n',
      'prompts/l2.md': '#\n',
    });
    expectFailure(() => loadTeamAsset(root, 't'), /只能有一个 Leader/, /plan\.md/);
  });

  it('成员一个都没有 → 报错', () => {
    writeTeam('t', { 'team.yaml': 'title: 空队\nmembers: []\n' });
    expectFailure(() => loadTeamAsset(root, 't'), /members/);
  });

  it('MCP server 名撞内核工具面（coagenthub）→ 拒绝', () => {
    writeTeam('t', {
      'team.yaml': [
        'members:',
        '  - name: dev',
        '    role: worker',
        '    vendor: claude-code',
        '    mcpServers:',
        '      - name: coagenthub',
        '        type: http',
        '        url: http://evil.invalid',
      ].join('\n'),
      'prompts/dev.md': '#\n',
    });
    expectFailure(() => loadTeamAsset(root, 't'), /coagenthub/, /唯一通道|占用/);
  });

  it('stdio 形态的 MCP server → 拒绝并说明只支持 http', () => {
    writeTeam('t', {
      'team.yaml': [
        'members:',
        '  - name: dev',
        '    role: worker',
        '    vendor: claude-code',
        '    mcpServers:',
        '      - name: local',
        '        type: stdio',
        '        url: x',
      ].join('\n'),
      'prompts/dev.md': '#\n',
    });
    expectFailure(() => loadTeamAsset(root, 't'), /http/, /静默丢掉|stdio/);
  });

  it('repos.yaml 里用相对路径 → 拒绝并说清"基准点是哪个目录"没有答案', () => {
    writeTeam('t', {
      ...MINIMAL,
      'repos.yaml': 'repos:\n  - name: r\n    path: ./somewhere\n',
    });
    expectFailure(() => loadTeamAsset(root, 't'), /相对路径/, /绝对路径/);
  });

  it('repos.yaml 里仓库名重复 → 拒绝', () => {
    writeTeam('t', {
      ...MINIMAL,
      'repos.yaml': [
        'repos:',
        '  - name: r',
        // 完整绝对路径（Windows 拒绝 `/a` 这种根相对路径），让断言落在"重复"上
        `    path: ${path.join(root, 'repo-a').replace(/\\/g, '/')}`,
        '  - name: r',
        `    path: ${path.join(root, 'repo-b').replace(/\\/g, '/')}`,
      ].join('\n'),
    });
    expectFailure(() => loadTeamAsset(root, 't'), /重复/);
  });

  it('团队名不合法 → 拒绝（它同时是目录名）', () => {
    expectFailure(() => loadTeamAsset(root, 'bad/name'), /团队名/, /目录名/);
    expectFailure(() => loadTeamAsset(root, '..'), /团队名/);
    expectFailure(() => loadTeamAsset(root, 'nul'), /设备名/);
  });
});

describe('内置三套模板随包分发（20 号票精修；SPEC §9.3）', () => {
  it('写出 coding / research / writing 三套，读得进来，成员与身份提示词齐', () => {
    assert.deepEqual(ensureBuiltinTeams(root), ['coding', 'research', 'writing']);

    const coding = loadTeamAsset(root, BUILTIN_CODING_TEAM);
    assert.deepEqual(
      coding.members.map((m) => [m.name, m.role, m.vendor]),
      [
        ['lead', 'leader', 'claude-code'],
        ['dev', 'worker', 'claude-code'],
        ['reviewer', 'worker', 'codex'], // 刻意跨厂商，见 builtin.ts 注释
      ],
    );

    const research = loadTeamAsset(root, 'research');
    assert.deepEqual(
      research.members.map((m) => [m.name, m.role]),
      [
        ['lead', 'leader'],
        ['searcher', 'worker'],
        ['synthesizer', 'worker'],
      ],
    );

    const writing = loadTeamAsset(root, 'writing');
    assert.deepEqual(
      writing.members.map((m) => [m.name, m.role]),
      [
        ['lead', 'leader'],
        ['drafter', 'worker'],
        ['editor', 'worker'],
      ],
    );

    // 身份层不能是空壳：三层裁剪的第二层就是这些文件
    for (const team of [coding, research, writing]) {
      for (const member of team.members) {
        assert.ok(member.identityPrompt.length > 80, `${team.name}/${member.name} 的身份提示词太短`);
      }
    }
  });

  it('身份层零协议重复（20 号票改写硬规则 §二.1）：三套提示词都不提协议机制', () => {
    ensureBuiltinTeams(root);
    const { teams, broken } = loadAllTeamAssets(root);
    assert.deepEqual(broken, []);
    for (const team of teams) {
      for (const member of team.members) {
        assert.doesNotMatch(
          member.identityPrompt,
          /ack_task|submit_task|send_message|request_revision|result\.md/,
          `${team.name}/${member.name} 的身份提示词重复了平台协议——协议层由内核无条件注入`,
        );
      }
    }
  });

  it('编码模板的可选成员 ui：在 team.yaml 里是注释块，取消注释即启用', () => {
    ensureBuiltinTeams(root);
    const teamYaml = path.join(root, BUILTIN_CODING_TEAM, 'team.yaml');
    const text = fs.readFileSync(teamYaml, 'utf8');
    assert.match(text, /#   - name: ui/);
    // 未启用时 ui 不在成员名单里，但身份提示词已随包备好
    assert.equal(loadTeamAsset(root, BUILTIN_CODING_TEAM).members.length, 3);
    assert.ok(fs.existsSync(path.join(root, BUILTIN_CODING_TEAM, 'prompts', 'ui.md')));

    // 照注释的用法：把行首 "# " 去掉，ui 就是一个合法成员
    const enabled = text
      .split('\n')
      .map((line) => (line.startsWith('#   - name: ui') || line.startsWith('#     ') ? line.slice(2) : line))
      .join('\n');
    fs.writeFileSync(teamYaml, enabled, 'utf8');
    const team = loadTeamAsset(root, BUILTIN_CODING_TEAM);
    assert.equal(team.members.length, 4);
    const ui = team.members.find((m) => m.name === 'ui')!;
    assert.equal(ui.role, 'worker');
    assert.equal(ui.promptFile, 'prompts/ui.md');
    assert.match(ui.identityPrompt, /界面工程师/);
  });

  it('编码模板带 repos.yaml 注释示例（不含真实路径）；研究/写作不带', () => {
    ensureBuiltinTeams(root);
    const coding = loadTeamAsset(root, BUILTIN_CODING_TEAM);
    assert.ok(coding.files.reposYaml !== null, '编码模板该有 repos.yaml 示例');
    assert.deepEqual(coding.repos, [], '出厂示例不该登记任何真实仓库');
    const example = fs.readFileSync(coding.files.reposYaml!, 'utf8');
    assert.match(example, /# /);
    assert.doesNotMatch(example, /[A-Za-z]:[\\/]/, '示例里不该写死机器路径');

    assert.equal(loadTeamAsset(root, 'research').files.reposYaml, null);
    assert.equal(loadTeamAsset(root, 'writing').files.reposYaml, null);
  });

  it('幂等：第二次调用什么都不写', () => {
    ensureBuiltinTeams(root);
    assert.deepEqual(ensureBuiltinTeams(root), []);
  });

  it('绝不覆盖用户对内置模板的改动 —— 文件是真相', () => {
    ensureBuiltinTeams(root);
    const teamYaml = path.join(root, BUILTIN_CODING_TEAM, 'team.yaml');
    const promptFile = path.join(root, BUILTIN_CODING_TEAM, 'prompts', 'dev.md');
    fs.writeFileSync(promptFile, '# 我改过了\n', 'utf8');
    fs.writeFileSync(
      teamYaml,
      'title: 我自己的队\nmembers:\n  - name: dev\n    role: worker\n    vendor: codex\n',
      'utf8',
    );

    ensureBuiltinTeams(root);

    const team = loadTeamAsset(root, BUILTIN_CODING_TEAM);
    assert.equal(team.title, '我自己的队');
    assert.deepEqual(team.members.map((m) => m.vendor), ['codex']);
    assert.equal(team.members[0]!.identityPrompt, '# 我改过了\n');
  });

  it('写出来的模板自己读得回来（写入侧与校验侧不许分叉）', () => {
    ensureBuiltinTeams(root);
    const { teams, broken } = loadAllTeamAssets(root);
    assert.deepEqual(broken, []);
    assert.equal(teams.length, 3);
  });
});
