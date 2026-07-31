import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { TeamAssetService, type TeamAgentPort } from '../../src/kernel/teams/service.js';
import { canonicalPathContains } from '../../src/kernel/teams/paths.js';
import { CoagentError } from '../../src/shared/errors.js';
import { removeTempDir } from '../helpers/tmpdir.js';

let teamsRoot: string;
let sandbox: string;

const noAgents: TeamAgentPort = {
  async create() {
    throw new Error('本测试不会实例化 Agent');
  },
  async list() {
    return [];
  },
  async liveLeaders() {
    return [];
  },
};

function service(): TeamAssetService {
  return new TeamAssetService({
    teamsRoot,
    // 仓库匹配是纯文件查询，不碰事件日志；这里刻意不引入数据库。
    eventLog: undefined as never,
    agents: noAgents,
  });
}

function writeTeam(name: string, repos: ReadonlyArray<{ name: string; path: string }>): void {
  const dir = path.join(teamsRoot, name);
  fs.mkdirSync(path.join(dir, 'prompts'), { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'team.yaml'),
    ['members:', '  - name: dev', '    role: worker', '    vendor: claude-code'].join('\n'),
    'utf8',
  );
  fs.writeFileSync(path.join(dir, 'prompts', 'dev.md'), '# dev\n', 'utf8');
  fs.writeFileSync(
    path.join(dir, 'repos.yaml'),
    ['repos:', ...repos.flatMap((repo) => [
      `  - name: ${repo.name}`,
      `    path: ${repo.path.replace(/\\/g, '/')}`,
    ])].join('\n'),
    'utf8',
  );
}

beforeEach(() => {
  teamsRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent-route-teams-'));
  sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent-route-repos-'));
});

afterEach(() => {
  removeTempDir(teamsRoot);
  removeTempDir(sandbox);
});

describe('repos.yaml 按调用目录路由团队（SPEC §13）', () => {
  it('已解析的路径身份保留大小写，不把 Repo 与 repo 合并', () => {
    const root = path.join(path.parse(sandbox).root, 'workspace', 'Repo');

    assert.equal(canonicalPathContains(root, path.join(root, 'src')), true);
    assert.equal(
      canonicalPathContains(root, path.join(path.dirname(root), 'repo', 'src')),
      false,
    );
  });

  it('当前目录位于登记仓库内即命中；嵌套登记取最深仓库根', async () => {
    const monorepo = path.join(sandbox, 'mono');
    const api = path.join(monorepo, 'services', 'api');
    const cwd = path.join(api, 'src', 'handlers');
    fs.mkdirSync(cwd, { recursive: true });
    writeTeam('platform', [{ name: 'mono', path: monorepo }]);
    writeTeam('backend', [{ name: 'api', path: api }]);

    const resolved = await service().resolveRepositoryRoute(cwd);

    assert.equal(resolved.match?.teamName, 'backend');
    assert.equal(resolved.match?.repositoryName, 'api');
    assert.equal(path.resolve(resolved.match!.repositoryPath), api);
    assert.deepEqual(resolved.unreadableTeams, []);
  });

  it('团队成员资产读坏时，其更深 repos 登记仍决定归属但在建会话前失败', async () => {
    const monorepo = path.join(sandbox, 'mono');
    const api = path.join(monorepo, 'services', 'api');
    const cwd = path.join(api, 'src');
    fs.mkdirSync(cwd, { recursive: true });
    writeTeam('platform', [{ name: 'mono', path: monorepo }]);
    writeTeam('backend', [{ name: 'api', path: api }]);
    fs.writeFileSync(
      path.join(teamsRoot, 'backend', 'team.yaml'),
      'membres: []\n',
      'utf8',
    );

    await assert.rejects(service().resolveRepositoryRoute(cwd), (error: unknown) => {
      assert.ok(error instanceof CoagentError);
      assert.equal(error.code, 'precondition_failed');
      assert.match(error.message, /backend/);
      assert.match(error.message, /团队配置/);
      return true;
    });
  });

  it('有候选时遇到无法可靠读取的 repos.yaml 必须 fail-closed', async () => {
    const repo = path.join(sandbox, 'orders');
    fs.mkdirSync(repo, { recursive: true });
    writeTeam('backend', [{ name: 'orders', path: repo }]);
    writeTeam('corrupt', []);
    fs.writeFileSync(
      path.join(teamsRoot, 'corrupt', 'repos.yaml'),
      ['repos:', '  - name: unknown', '    path: relative/repo'].join('\n'),
      'utf8',
    );

    await assert.rejects(service().resolveRepositoryRoute(repo), (error: unknown) => {
      assert.ok(error instanceof CoagentError);
      assert.equal(error.code, 'precondition_failed');
      assert.match(error.message, /corrupt/);
      assert.match(error.message, /repos\.yaml/);
      return true;
    });
  });

  it('目录里存在但目标断掉的 repos.yaml 链接也必须 fail-closed', async () => {
    writeTeam('detached', []);
    const file = path.join(teamsRoot, 'detached', 'repos.yaml');
    fs.unlinkSync(file);
    fs.symlinkSync(
      path.join(sandbox, 'missing-registry'),
      file,
      process.platform === 'win32' ? 'junction' : 'dir',
    );
    try {
      await assert.rejects(service().resolveRepositoryRoute(sandbox), (error: unknown) => {
        assert.ok(error instanceof CoagentError);
        assert.equal(error.code, 'precondition_failed');
        assert.match(error.message, /detached/);
        assert.match(error.message, /repos\.yaml/);
        return true;
      });
    } finally {
      fs.unlinkSync(file);
    }
  });

  it('调用 cwd 必须是已存在的真实目录，不得在仓库内用词法路径伪造命中', async () => {
    const repo = path.join(sandbox, 'orders');
    const missing = path.join(repo, 'not-created');
    fs.mkdirSync(repo, { recursive: true });
    writeTeam('backend', [{ name: 'orders', path: repo }]);

    await assert.rejects(service().resolveRepositoryRoute(missing), (error: unknown) => {
      assert.ok(error instanceof CoagentError);
      assert.equal(error.code, 'invalid_request');
      assert.match(error.message, /cwd|调用目录/);
      assert.match(error.message, /存在|真实目录/);
      return true;
    });
  });

  it('已存在的普通文件也不能冒充调用 cwd', async () => {
    const repo = path.join(sandbox, 'orders');
    const file = path.join(repo, 'README.md');
    fs.mkdirSync(repo, { recursive: true });
    fs.writeFileSync(file, '# orders\n', 'utf8');
    writeTeam('backend', [{ name: 'orders', path: repo }]);

    await assert.rejects(service().resolveRepositoryRoute(file), (error: unknown) => {
      assert.ok(error instanceof CoagentError);
      assert.equal(error.code, 'invalid_request');
      assert.match(error.message, /目录/);
      return true;
    });
  });

  it('repos.yaml 指向已存在的普通文件时必须 fail-closed，不能当作未命中', async () => {
    const file = path.join(sandbox, 'orders.txt');
    fs.writeFileSync(file, 'not a repository directory\n', 'utf8');
    writeTeam('backend', [{ name: 'orders', path: file }]);

    await assert.rejects(service().resolveRepositoryRoute(sandbox), (error: unknown) => {
      assert.ok(error instanceof CoagentError);
      assert.equal(error.code, 'precondition_failed');
      assert.match(error.message, /backend/);
      assert.match(error.message, /orders/);
      assert.match(error.message, /目录/);
      return true;
    });
  });

  it('repos 登记的符号链接循环不得当作未 clone 后静默跳过', async () => {
    const loop = path.join(sandbox, 'loop');
    fs.symlinkSync(loop, loop, process.platform === 'win32' ? 'junction' : 'dir');
    try {
      writeTeam('looped', [{ name: 'looped-repo', path: loop }]);

      await assert.rejects(service().resolveRepositoryRoute(sandbox), (error: unknown) => {
        assert.ok(error instanceof CoagentError);
        assert.equal(error.code, 'precondition_failed');
        assert.match(error.message, /looped/);
        assert.match(error.message, /ELOOP|符号链接|解析/);
        return true;
      });
    } finally {
      fs.unlinkSync(loop);
    }
  });

  it('repos 登记的 junction/symlink 别名与物理 cwd 视为同一仓库', async () => {
    const physical = path.join(sandbox, 'physical');
    const cwd = path.join(physical, 'src');
    const alias = path.join(sandbox, 'alias');
    fs.mkdirSync(cwd, { recursive: true });
    fs.symlinkSync(physical, alias, process.platform === 'win32' ? 'junction' : 'dir');
    try {
      writeTeam('backend', [{ name: 'orders', path: alias }]);

      const fromPhysical = await service().resolveRepositoryRoute(cwd);
      const fromAlias = await service().resolveRepositoryRoute(path.join(alias, 'src'));

      assert.equal(fromPhysical.match?.teamName, 'backend');
      assert.equal(fromAlias.match?.teamName, 'backend');
    } finally {
      fs.unlinkSync(alias);
    }
  });

  it('仓库内指向外部的 junction/symlink 不会把外部 cwd 误算进仓库', async () => {
    const repo = path.join(sandbox, 'repo');
    const outside = path.join(sandbox, 'outside');
    const outsideCwd = path.join(outside, 'src');
    const escape = path.join(repo, 'escape');
    fs.mkdirSync(repo, { recursive: true });
    fs.mkdirSync(outsideCwd, { recursive: true });
    fs.symlinkSync(outside, escape, process.platform === 'win32' ? 'junction' : 'dir');
    try {
      writeTeam('backend', [{ name: 'orders', path: repo }]);

      const resolved = await service().resolveRepositoryRoute(path.join(escape, 'src'));

      assert.equal(resolved.match, null);
    } finally {
      fs.unlinkSync(escape);
    }
  });

  it('尚未 clone 的 repos 登记仍可加载，但不会命中已存在的其他 cwd', async () => {
    const missingRepo = path.join(sandbox, 'not-cloned');
    writeTeam('portable', [{ name: 'future', path: missingRepo }]);

    const resolved = await service().resolveRepositoryRoute(sandbox);

    assert.equal(resolved.match, null);
    assert.deepEqual(resolved.unreadableTeams, []);
  });

  it('路径前缀相同但不在仓库树内时不误命中，并如实报告读坏的团队', async () => {
    const repo = path.join(sandbox, 'shop');
    const sibling = path.join(sandbox, 'shop-old');
    fs.mkdirSync(repo, { recursive: true });
    fs.mkdirSync(sibling, { recursive: true });
    writeTeam('shop', [{ name: 'shop', path: repo }]);
    fs.mkdirSync(path.join(teamsRoot, 'broken'), { recursive: true });
    fs.writeFileSync(path.join(teamsRoot, 'broken', 'team.yaml'), 'membres: []\n', 'utf8');

    const resolved = await service().resolveRepositoryRoute(sibling);

    assert.equal(resolved.match, null);
    assert.deepEqual(resolved.unreadableTeams.map((team) => team.name), ['broken']);
  });

  it('同一最深根的正常与 broken 团队登记仍 conflict，而不是忽略 broken', async () => {
    const repo = path.join(sandbox, 'shared');
    fs.mkdirSync(repo, { recursive: true });
    writeTeam('alpha', [{ name: 'shared-a', path: repo }]);
    writeTeam('beta', [{ name: 'shared-b', path: repo }]);
    fs.writeFileSync(path.join(teamsRoot, 'beta', 'team.yaml'), 'membres: []\n', 'utf8');

    await assert.rejects(service().resolveRepositoryRoute(repo), (error: unknown) => {
      assert.ok(error instanceof CoagentError);
      assert.equal(error.code, 'conflict');
      assert.match(error.message, /alpha/);
      assert.match(error.message, /beta/);
      assert.match(error.message, /--team/);
      return true;
    });
  });

  it('相对调用目录在领域边界直接拒绝，不能按 daemon cwd 猜', async () => {
    await assert.rejects(service().resolveRepositoryRoute('relative/repo'), (error: unknown) => {
      assert.ok(error instanceof CoagentError);
      assert.equal(error.code, 'invalid_request');
      assert.match(error.message, /绝对路径/);
      return true;
    });
  });

  it(
    'Windows 拒绝会继承 daemon 当前驱动器的根相对路径',
    { skip: process.platform !== 'win32' },
    async () => {
      for (const directory of ['\\repo', '/repo']) {
        await assert.rejects(service().resolveRepositoryRoute(directory), (error: unknown) => {
          assert.ok(error instanceof CoagentError);
          assert.equal(error.code, 'invalid_request');
          assert.match(error.message, /驱动器|UNC/);
          return true;
        });
      }
    },
  );

  it(
    'Windows 拒绝 repos.yaml 中未指定驱动器的根相对登记',
    { skip: process.platform !== 'win32' },
    async () => {
      writeTeam('rooted', [{ name: 'ambiguous', path: '\\repo' }]);

      await assert.rejects(service().resolveRepositoryRoute(sandbox), (error: unknown) => {
        assert.ok(error instanceof CoagentError);
        assert.equal(error.code, 'precondition_failed');
        assert.match(error.message, /rooted/);
        assert.match(error.message, /驱动器|UNC/);
        return true;
      });
    },
  );

  it(
    '普通 Windows 大小写不敏感卷仍由 realpath 统一登记别名',
    { skip: process.platform !== 'win32' },
    async () => {
      const repo = path.join(sandbox, 'Repo');
      const cwd = path.join(repo, 'src');
      fs.mkdirSync(cwd, { recursive: true });
      writeTeam('backend', [{ name: 'orders', path: path.join(sandbox, 'REPO') }]);

      const resolved = await service().resolveRepositoryRoute(cwd);

      assert.equal(resolved.match?.teamName, 'backend');
    },
  );
});
