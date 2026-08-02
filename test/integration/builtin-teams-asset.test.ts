import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createTaskTestEnv, type TaskTestEnv } from '../helpers/task-env.js';
import { removeTempDir } from '../helpers/tmpdir.js';
import { ensureBuiltinTeams } from '../../src/kernel/teams/builtin.js';
import { loadTeamAsset } from '../../src/kernel/teams/store.js';
import { TeamAssetService, type TeamAgentPort } from '../../src/kernel/teams/service.js';
import { loadWorkspaceRepoRegistry } from '../../src/kernel/repos/store.js';

/**
 * 20 号票票面第 4 条：模板目录是**可携带资产**——原样拷到另一个 workspace
 * （另一个 teamsRoot）就能直接用；以及 §六.3 的静态部分：身份提示词不含
 * 厂商专有指令（真 codex 抽验归门控阶段，不在本票）。
 *
 * 这里不拉进程：要证的是"文件本身自足"，loadTeamAsset 的严格 schema +
 * 实例化落记录已经足够。进程级的验证在 builtin-teams-e2e.test.ts。
 */

let env: TaskTestEnv;
let teamsRoot2: string;
let agentHomeRoot: string;

beforeEach(async () => {
  env = await createTaskTestEnv();
  teamsRoot2 = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent-b20-teams2-'));
  agentHomeRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent-b20-homes2-'));
});

afterEach(async () => {
  await env.close();
  removeTempDir(teamsRoot2);
  removeTempDir(agentHomeRoot);
});

/** 递归收集目录下全部文件的相对路径。 */
function listFiles(root: string, prefix = ''): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    const relative = prefix === '' ? entry.name : `${prefix}/${entry.name}`;
    if (entry.isDirectory()) out.push(...listFiles(path.join(root, entry.name), relative));
    else out.push(relative);
  }
  return out.sort();
}

/** 第二个 workspace 的团队服务：同样的端口形状，落在另一个 teamsRoot 上。 */
function secondWorkspaceService(): TeamAssetService {
  const agents: TeamAgentPort = {
    async create(input) {
      return env.agentStore.create({
        ...input,
        cwd: input.cwd ?? path.join(agentHomeRoot, `home-${input.name}`),
        sessionId: `session-${input.name}`,
      });
    },
    async list(filter) {
      return env.agentStore.list(filter);
    },
    async liveLeaders(teamId) {
      return env.agentStore.liveLeadersOf(teamId);
    },
  };
  return new TeamAssetService({
    teamsRoot: teamsRoot2,
    eventLog: env.eventLog,
    agents,
    workspaceRepos: () => loadWorkspaceRepoRegistry(env.reposFile),
  });
}

describe('可携带资产（票面第 4 条）：三个模板目录原样拷到另一个 workspace 直接用', () => {
  it('拷贝 → loadTeamAsset 全过 → 实例化每个成员成功 → 身份层逐字是拷过去的那份', async () => {
    const written = ensureBuiltinTeams(env.teamsRoot);
    assert.deepEqual([...written].sort(), ['coding', 'research', 'writing']);

    // 原样拷贝（用户场景：团队目录 git clone / 直接复制到另一台机器）
    for (const team of written) {
      fs.cpSync(path.join(env.teamsRoot, team), path.join(teamsRoot2, team), { recursive: true });
    }

    const service2 = secondWorkspaceService();
    for (const team of written) {
      // 严格 schema 装载：任何一处不合规都会在这里炸（loadTeamAsset 不返回半份资产）
      const asset = loadTeamAsset(teamsRoot2, team, loadWorkspaceRepoRegistry(env.reposFile));
      assert.equal(asset.name, team);
      assert.ok(asset.members.length >= 3, `${team} 至少三个成员`);

      for (const member of asset.members) {
        const result = await service2.instantiate({ team, member: member.name });
        assert.equal(result.agent.vendor, member.vendor);
        assert.equal(result.agent.role, member.role);
        assert.equal(
          result.agent.systemPrompt,
          member.identityPrompt,
          `${team}/${member.name} 的身份层应逐字来自拷过去的 prompts/${member.name}.md`,
        );
        assert.ok((result.agent.systemPrompt ?? '').length > 100, '身份层不该是空壳');
      }
    }

    // 另一个 workspace 的注册表是空的：coding 的出厂 repos.yaml（注释示例 + repos: []）
    // 照样装载——它本来就没有任何路径要解析
    const coding = loadTeamAsset(teamsRoot2, 'coding', loadWorkspaceRepoRegistry(env.reposFile));
    assert.deepEqual(coding.repos, []);
  });

  it('提示词与 yaml 不含原 workspace 的任何路径与专有事实', async () => {
    ensureBuiltinTeams(env.teamsRoot);
    for (const team of ['coding', 'research', 'writing']) {
      fs.cpSync(path.join(env.teamsRoot, team), path.join(teamsRoot2, team), { recursive: true });
    }

    // 先证明断言本身不是空集：三套模板加起来得有相当体量的文件
    const files = listFiles(teamsRoot2);
    assert.ok(files.length >= 10, `模板文件数不对劲：${files.join(', ')}`);
    const totalChars = files
      .map((f) => fs.readFileSync(path.join(teamsRoot2, f), 'utf8'))
      .join('\n').length;
    assert.ok(totalChars > 5000, '模板内容体量不对劲');

    for (const file of files) {
      const content = fs.readFileSync(path.join(teamsRoot2, file), 'utf8');
      // 不含原 workspace 的任何路径（teamsRoot 在临时目录里，撞名即泄路径）
      assert.ok(!content.includes(env.teamsRoot), `${file} 含原 teamsRoot 路径`);
      assert.ok(!content.includes(teamsRoot2), `${file} 含目标 teamsRoot 路径`);
      assert.ok(!content.includes(env.tasksRoot), `${file} 含任务目录根路径`);
      assert.ok(!content.includes(env.reposFile), `${file} 含注册表路径`);
      assert.ok(!content.includes(os.tmpdir()), `${file} 含本机临时目录`);
      // 不含机器专有形态：盘符绝对路径、unix 家目录
      assert.doesNotMatch(content, /[A-Za-z]:[\\/]/, `${file} 含盘符路径`);
      assert.doesNotMatch(content, /\/Users\/|\/home\/[a-z]/, `${file} 含 unix 家目录路径`);
      // 不含宿主专有语法（设计素材 §二.3 清掉的那些）
      assert.ok(!content.includes('@@@'), `${file} 含 @@@ 宿主语法`);
      assert.doesNotMatch(content, /ws-block:|<group:>/, `${file} 含宿主专有语法`);
    }
  });
});

describe('厂商中立静态断言（§六.3 的准备）：身份提示词不含厂商专有指令', () => {
  it('三套模板的 prompts/ 不提任何一家 CLI 的名字、旗标与专有语法', () => {
    ensureBuiltinTeams(env.teamsRoot);

    const promptFiles = listFiles(env.teamsRoot).filter((f) => f.includes('/prompts/'));
    // 空集会说谎：先证明真的扫到了全部出厂提示词
    assert.deepEqual(
      promptFiles.sort(),
      [
        'coding/prompts/dev.md',
        'coding/prompts/lead.md',
        'coding/prompts/reviewer.md',
        'coding/prompts/ui.md',
        'research/prompts/lead.md',
        'research/prompts/searcher.md',
        'research/prompts/synthesizer.md',
        'writing/prompts/drafter.md',
        'writing/prompts/editor.md',
        'writing/prompts/lead.md',
      ].sort(),
    );

    // 三家 CLI 的名字与专有旗标/语法。换厂商不该需要改身份提示词一个字——
    // 厂商归属是 team.yaml 成员行的事，不是身份层的事。
    const vendorTokens = [
      /claude/i,
      /codex/i,
      /kimi/i,
      /--append-system-prompt/,
      /--mcp-config/,
      /--add-dir/,
      /--permission-mode/,
      /stream-json/,
      /mcp_servers/,
      /COAGENTHUB_[A-Z_]+/,
    ];
    for (const file of promptFiles) {
      const content = fs.readFileSync(path.join(env.teamsRoot, file), 'utf8');
      for (const token of vendorTokens) {
        assert.doesNotMatch(content, token, `${file} 含厂商专有内容 ${token}`);
      }
    }
  });

  it('team.yaml 的 vendor 归属与提示词解耦：同一套提示词，成员行写哪家就是哪家', async () => {
    ensureBuiltinTeams(env.teamsRoot);
    // 用户换厂商的动作 = 改 team.yaml 成员行（文件是真相）。把 research 全队改成
    // codex，装载与实例化不该有任何一处拦——提示词一个字不用动。
    const teamYamlPath = path.join(env.teamsRoot, 'research', 'team.yaml');
    const before = fs.readFileSync(teamYamlPath, 'utf8');
    fs.writeFileSync(teamYamlPath, before.replaceAll('vendor: claude-code', 'vendor: codex'), 'utf8');

    const asset = loadTeamAsset(env.teamsRoot, 'research');
    for (const member of asset.members) {
      assert.equal(member.vendor, 'codex');
      const result = await env.teamService.instantiate({ team: 'research', member: member.name });
      assert.equal(result.agent.vendor, 'codex');
    }
  });
});
