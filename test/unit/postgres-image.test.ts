import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  ensureImage,
  isInitdbPermissionFailure,
  passwordMismatchError,
  type DockerRunner,
} from '../../src/kernel/docker/postgres.js';
import { CoagentError } from '../../src/shared/errors.js';

/** 记录调用并按脚本返回结果的假 docker。 */
function fakeDocker(
  script: (args: string[]) => { exitCode?: number; stdout?: string; stderr?: string } | Error,
): { run: DockerRunner; calls: string[][] } {
  const calls: string[][] = [];
  const run: DockerRunner = async (args) => {
    calls.push(args);
    const result = script(args);
    if (result instanceof Error) throw result;
    return { stdout: result.stdout ?? '', stderr: result.stderr ?? '', exitCode: result.exitCode ?? 0 };
  };
  return { run, calls };
}

describe('PostgreSQL 镜像准备 (首次启动的数分钟等待是真实体验问题)', () => {
  it('镜像本地已有时不拉取，也不打「正在拉取」的误导性提示', async () => {
    const messages: string[] = [];
    const { run, calls } = fakeDocker((args) =>
      args[0] === 'image' ? { exitCode: 0, stdout: 'sha256:abc' } : { exitCode: 0 },
    );

    const result = await ensureImage('postgres:17-alpine', { run, log: (m) => messages.push(m) });

    assert.equal(result.pulled, false);
    assert.ok(
      !calls.some((c) => c[0] === 'pull'),
      '本地已有镜像时不该再走 docker pull（国内镜像源可能卡数分钟）',
    );
    assert.ok(!messages.some((m) => m.includes('正在拉取')), '不该谎报正在拉取');
  });

  it('镜像缺失时拉取，并在开始前就告诉用户「首次启动较慢」', async () => {
    const messages: string[] = [];
    const { run, calls } = fakeDocker((args) =>
      args[0] === 'image' ? { exitCode: 1, stderr: 'No such image' } : { exitCode: 0 },
    );

    const result = await ensureImage('postgres:17-alpine', { run, log: (m) => messages.push(m) });

    assert.equal(result.pulled, true);
    assert.deepEqual(
      calls.find((c) => c[0] === 'pull'),
      ['pull', 'postgres:17-alpine'],
    );
    const announcement = messages.find((m) => m.includes('拉取'));
    assert.ok(announcement, '开拉之前必须先说一声，否则用户看到的是数分钟静默');
    assert.match(
      announcement!,
      /首次|较慢|分钟/,
      '要明确这是首次启动的一次性等待，而不是卡死',
    );
    assert.match(announcement!, /postgres:17-alpine/, '要说清在拉哪个镜像');
  });

  it('拉取失败时给可操作建议（失效的国内镜像加速器是首要嫌疑）', async () => {
    const { run } = fakeDocker((args) => {
      if (args[0] === 'image') return { exitCode: 1 };
      return new CoagentError('precondition_failed', 'docker 命令执行失败（退出码 1）：i/o timeout');
    });

    await assert.rejects(
      () => ensureImage('postgres:17-alpine', { run }),
      (error: CoagentError) => {
        assert.equal(error.code, 'precondition_failed');
        assert.match(error.message, /拉取/);
        assert.match(error.message, /镜像加速|registry-mirrors|镜像源/, '要点出镜像加速器这个高频原因');
        assert.match(error.message, /docker pull/, '要给一条用户能自己复现的命令');
        return true;
      },
    );
  });

  it('拉取期间周期性报活，让用户知道没卡死', async () => {
    const messages: string[] = [];
    let releasePull: () => void = () => undefined;
    const pullFinished = new Promise<void>((resolve) => {
      releasePull = resolve;
    });

    const { run } = fakeDocker((args) => {
      if (args[0] === 'image') return { exitCode: 1 };
      return { exitCode: 0 };
    });
    // 包一层：让 pull 挂住，直到我们放行
    const slowRun: DockerRunner = async (args, options) => {
      if (args[0] === 'pull') {
        await pullFinished;
        return { stdout: '', stderr: '', exitCode: 0 };
      }
      return run(args, options);
    };

    const promise = ensureImage('postgres:17-alpine', {
      run: slowRun,
      log: (m) => messages.push(m),
      heartbeatMs: 20,
    });
    await new Promise((r) => setTimeout(r, 90));
    releasePull();
    await promise;

    assert.ok(
      messages.filter((m) => m.includes('仍在拉取')).length >= 2,
      `拉取期间应周期性报活，实得：${JSON.stringify(messages)}`,
    );
    assert.ok(
      messages.some((m) => /已等待 \d+ 秒/.test(m)),
      '报活要带已等待时长，用户才能判断是慢还是死',
    );
  });
});

describe('容器口令与配置不一致时的诊断', () => {
  /**
   * 这是个会把人卡死的组合：口令在 initdb 时烤进数据卷，之后只认那一个。
   * config.json 被删/重生成、或换了数据目录而容器还在，都会稳定复现，
   * 而表象只是"连不上"。已在真容器上手工复现并验证过本文案。
   */
  it('给出两条明确出路：改回口令，或删容器重来', () => {
    const error = passwordMismatchError({
      containerName: 'coagenthub-postgres',
      image: 'postgres:17-alpine',
      hostPort: 55432,
      user: 'coagent',
      password: 'x',
      database: 'coagenthub',
      storage: 'auto',
      volumeName: 'coagenthub-pgdata',
      connectionString: '',
      displayUrl: '',
    });

    assert.equal(error.code, 'precondition_failed');
    assert.match(error.message, /口令/);
    assert.match(error.message, /config\.json/, '要指明改哪个文件');
    assert.match(error.message, /docker rm -f coagenthub-postgres/, '要给出重来的具体命令');
    assert.ok(!error.message.includes('x'), '错误文案不得回显口令');
  });
});

describe('bind 挂载下 initdb 权限失败的识别', () => {
  it('识别 initdb 的 0700 权限报错', () => {
    assert.equal(
      isInitdbPermissionFailure(
        'initdb: error: could not change permissions of directory "/var/lib/postgresql/data": Operation not permitted',
      ),
      true,
    );
    assert.equal(
      isInitdbPermissionFailure(
        'data directory "/var/lib/postgresql/data" has group or world access\n' +
          'It must have permissions u=rwx (0700) or u=rwx,g=rx (0750).',
      ),
      true,
    );
  });

  it('普通启动失败不误判为权限问题', () => {
    assert.equal(isInitdbPermissionFailure('FATAL: database files are incompatible with server'), false);
    assert.equal(isInitdbPermissionFailure(''), false);
  });
});
