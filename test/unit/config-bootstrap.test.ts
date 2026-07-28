import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { bootstrapConfig, loadConfig, FALLBACK_PG_PASSWORD } from '../../src/shared/config.js';
import { normalizeExternalPgUrl } from '../../src/kernel/daemon.js';

/**
 * 回归测试：PG 口令必须在**建容器之前**就已落盘且稳定。
 *
 * 曾经的缺陷：守护进程先 loadConfig()（此时 config.json 还不存在，口令取兜底值
 * FALLBACK_PG_PASSWORD），之后才 ensureConfigFile() 生成一个随机口令写盘。
 * 结果是容器被用兜底口令初始化（口令一旦 initdb 就烤死在数据卷里），而之后每次
 * 启动都读盘上的随机口令去连——**第二次 `coagent daemon start` 起就永远连不上**。
 *
 * 不变式：任何时候拿到的 config.postgres.password 都必须等于 config.json 里的那个。
 */

function freshHome(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'coagent-bootstrap-'));
}

describe('配置引导：PG 口令先落盘再被使用', () => {
  it('全新数据目录下，拿到的口令就是写进 config.json 的那个（而非兜底值）', () => {
    const home = freshHome();
    try {
      const config = bootstrapConfig({ home, env: { COAGENTHUB_HOME: home } });

      const onDisk = JSON.parse(fs.readFileSync(config.paths.configFile, 'utf8'));
      assert.equal(
        config.postgres.password,
        onDisk.postgres.password,
        '内存里的口令必须与盘上的一致，否则容器会被用另一个口令初始化',
      );
      assert.notEqual(
        config.postgres.password,
        FALLBACK_PG_PASSWORD,
        '首次启动就该用已落盘的随机口令，不能用兜底值去建容器',
      );
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it('重复引导口令不变——否则连不上已有容器', () => {
    const home = freshHome();
    try {
      const first = bootstrapConfig({ home, env: { COAGENTHUB_HOME: home } });
      const second = bootstrapConfig({ home, env: { COAGENTHUB_HOME: home } });
      assert.equal(second.postgres.password, first.postgres.password);

      // 后续任何一次普通 loadConfig 也必须读到同一个口令
      const plain = loadConfig({ home, env: { COAGENTHUB_HOME: home } });
      assert.equal(plain.postgres.password, first.postgres.password);
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it('引导会把数据目录骨架一并建好', () => {
    const home = freshHome();
    try {
      const config = bootstrapConfig({ home, env: { COAGENTHUB_HOME: home } });
      for (const dir of [config.paths.pgdata, config.paths.teams, config.paths.tasks, config.paths.logs]) {
        assert.ok(fs.existsSync(dir), `${dir} 应已创建`);
      }
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  /**
   * 回归：COAGENTHUB_PG_URL 为空串时，曾出现"选了 Docker 托管分支、却拿空连接串去连"
   * 的撕裂状态——pg 退化为连 Unix socket，Windows 上报 EACCES，错误与真实原因毫不相干。
   * 空环境变量在 shell / CI / docker-compose 里是常态，必须等同于未提供。
   */
  it('外部 PG 连接串：空串与纯空白等同于未提供', () => {
    assert.equal(normalizeExternalPgUrl(''), undefined);
    assert.equal(normalizeExternalPgUrl('   '), undefined);
    assert.equal(normalizeExternalPgUrl(undefined), undefined);
    assert.equal(normalizeExternalPgUrl(null), undefined);
    assert.equal(
      normalizeExternalPgUrl('  postgres://u@127.0.0.1:5432/db  '),
      'postgres://u@127.0.0.1:5432/db',
    );
  });

  it('环境变量指定的口令优先于已落盘的（自带 PG 的用户）', () => {
    const home = freshHome();
    try {
      const config = bootstrapConfig({
        home,
        env: { COAGENTHUB_HOME: home, COAGENTHUB_PG_PASSWORD: '用户自己的口令' },
      });
      assert.equal(config.postgres.password, '用户自己的口令');
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
});
