import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { buildRunArgs, buildMountArg } from '../../src/kernel/docker/postgres.js';

const pg = {
  containerName: 'coagenthub-postgres',
  image: 'postgres:16-alpine',
  hostPort: 55432,
  user: 'coagent',
  password: 's3cret',
  database: 'coagenthub',
};

describe('PostgreSQL 容器启动参数', () => {
  it('端口只绑回环地址，不对局域网暴露数据库', () => {
    const args = buildRunArgs(pg as any, { mode: 'volume', source: 'coagenthub-pgdata', reason: '' });
    const p = args[args.indexOf('-p') + 1];
    assert.equal(p, '127.0.0.1:55432:5432');
  });

  it('注入 POSTGRES_USER / PASSWORD / DB 三个初始化环境变量', () => {
    const args = buildRunArgs(pg as any, { mode: 'volume', source: 'v', reason: '' });
    const envs = args.filter((_, i) => args[i - 1] === '-e');
    assert.ok(envs.includes('POSTGRES_USER=coagent'));
    assert.ok(envs.includes('POSTGRES_PASSWORD=s3cret'));
    assert.ok(envs.includes('POSTGRES_DB=coagenthub'));
  });

  it('容器名、镜像、detach、重启策略就位', () => {
    const args = buildRunArgs(pg as any, { mode: 'volume', source: 'v', reason: '' });
    assert.equal(args[0], 'run');
    assert.ok(args.includes('-d'));
    assert.equal(args[args.indexOf('--name') + 1], 'coagenthub-postgres');
    assert.equal(args[args.length - 1], 'postgres:16-alpine', '镜像必须是最后一个参数');
    assert.equal(args[args.indexOf('--restart') + 1], 'unless-stopped');
  });

  it('每个参数是独立数组元素，不拼 shell 字符串（Windows 路径含空格也安全）', () => {
    const args = buildRunArgs(pg as any, {
      mode: 'bind',
      source: 'C:\\Users\\张 三\\.coagenthub\\pgdata',
      reason: '',
    });
    const mount = args[args.indexOf('-v') + 1]!;
    assert.ok(mount.includes('张 三'), '路径中的空格与中文应原样保留在单个参数里');
    assert.ok(!args.some((a) => a.includes('"')), '不应有为绕过 shell 而加的引号');
  });
});

describe('数据卷挂载参数', () => {
  it('具名卷：卷名:容器路径', () => {
    assert.equal(
      buildMountArg({ mode: 'volume', source: 'coagenthub-pgdata', reason: '' }),
      'coagenthub-pgdata:/var/lib/postgresql/data',
    );
  });

  it('Windows 绝对路径 bind：保留盘符与反斜杠交给 Docker Desktop 解析', () => {
    assert.equal(
      buildMountArg({ mode: 'bind', source: 'C:\\Users\\u\\.coagenthub\\pgdata', reason: '' }),
      'C:\\Users\\u\\.coagenthub\\pgdata:/var/lib/postgresql/data',
    );
  });

  it('POSIX 绝对路径 bind', () => {
    assert.equal(
      buildMountArg({ mode: 'bind', source: '/home/u/.coagenthub/pgdata', reason: '' }),
      '/home/u/.coagenthub/pgdata:/var/lib/postgresql/data',
    );
  });
});
