import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { resolveDataPaths } from '../../src/shared/paths.js';

describe('用户数据目录约定 (~/.coagenthub/)', () => {
  it('所有路径都挂在数据根下，且为绝对路径', () => {
    const p = resolveDataPaths({ home: path.resolve('/tmp/fakehome') });

    assert.equal(p.root, path.resolve('/tmp/fakehome', '.coagenthub'));
    for (const [key, value] of Object.entries(p)) {
      assert.ok(path.isAbsolute(value), `${key} 应为绝对路径，实得 ${value}`);
      assert.ok(
        value === p.root || value.startsWith(p.root + path.sep),
        `${key} 应位于数据根之内，实得 ${value}`,
      );
    }
  });

  it('落地 SPEC §11 要求的固定子路径', () => {
    const p = resolveDataPaths({ home: path.resolve('/tmp/fakehome') });
    const rel = (abs: string) => path.relative(p.root, abs).split(path.sep).join('/');

    assert.equal(rel(p.pgdata), 'pgdata');
    assert.equal(rel(p.teams), 'teams');
    assert.equal(rel(p.tasks), 'tasks');
    assert.equal(rel(p.logs), 'logs');
    assert.equal(rel(p.configFile), 'config.json');
    assert.equal(rel(p.daemonStateFile), 'daemon.json');
    assert.equal(rel(p.daemonLogFile), 'logs/daemon.log');
  });

  it('COAGENTHUB_HOME 覆写数据根，用于测试隔离与多实例', () => {
    const overridden = path.resolve('/tmp/elsewhere/hub');
    const p = resolveDataPaths({
      home: path.resolve('/tmp/fakehome'),
      env: { COAGENTHUB_HOME: overridden },
    });
    assert.equal(p.root, overridden);
    assert.equal(p.pgdata, path.join(overridden, 'pgdata'));
  });
});
