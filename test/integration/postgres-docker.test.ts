import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { ensurePostgres, postgresStatus, stopPostgres } from '../../src/kernel/docker/postgres.js';
import { isDockerAvailable, runDocker } from '../../src/kernel/docker/docker-cli.js';
import { DEFAULT_PG_IMAGE, resolvePgStorage, type PostgresConfig } from '../../src/shared/config.js';
import { runMigrations } from '../../src/kernel/db/migrate.js';
import { EventLog } from '../../src/kernel/events/event-log.js';
import type { Queryable } from '../../src/kernel/db/queryable.js';

/**
 * 01 票验收项的**真 Docker** 验证：
 *   - 自动创建 / 启动 PostgreSQL 容器；
 *   - 重复调用幂等；
 *   - 数据落在数据卷里，容器重启后事件仍在（真相在 PG）。
 *
 * 与 daemon-cli.test.ts 的分工：那边用进程外 PGlite 验 CLI/守护进程的编排逻辑
 * （快、不依赖 Docker），这边验真容器路径本身。两边共用同一套迁移与同一个 EventLog。
 *
 * ⚠️ 安全约定：本测试只碰**自己创建的、带随机后缀的**容器与卷（coagenthub-test-*），
 * 全部按精确名字定位。任何情况下都不得出现按状态/前缀批量 stop/rm 的操作——
 * 开发机上通常还跑着别的项目的容器。
 */

const SUFFIX = randomBytes(4).toString('hex');
const CONTAINER = `coagenthub-test-pg-${SUFFIX}`;
const VOLUME = `coagenthub-test-pgdata-${SUFFIX}`;

let dockerReady = false;
let pgConfig: PostgresConfig;
let pgdataDir: string;

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const port = (srv.address() as net.AddressInfo).port;
      srv.close(() => resolve(port));
    });
  });
}

function makeConfig(hostPort: number): PostgresConfig {
  const user = 'coagent';
  const password = `test-${SUFFIX}`;
  const database = 'coagenthub';
  return {
    containerName: CONTAINER,
    image: DEFAULT_PG_IMAGE,
    hostPort,
    user,
    password,
    database,
    // auto = 产品默认路径，正是 01 票要验的那条；卷名带随机后缀作为回退兜底，
    // 绝不与用户已有的卷重名
    storage: 'auto',
    volumeName: VOLUME,
    connectionString: `postgres://${user}:${password}@127.0.0.1:${hostPort}/${database}`,
    displayUrl: `postgres://${user}@127.0.0.1:${hostPort}/${database}`,
  };
}

before(async () => {
  dockerReady = await isDockerAvailable();
  if (!dockerReady) return;
  pgdataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent-pgdata-'));
  pgConfig = makeConfig(await freePort());
});

after(async () => {
  if (!dockerReady) return;
  // 精确按名字清理本测试自己建的东西；失败也不影响测试结论，但要留痕
  await runDocker(['rm', '-f', CONTAINER], { allowFailure: true, timeoutMs: 60_000 }).catch(
    () => undefined,
  );
  await runDocker(['volume', 'rm', '-f', VOLUME], { allowFailure: true, timeoutMs: 60_000 }).catch(
    () => undefined,
  );
  fs.rmSync(pgdataDir, { recursive: true, force: true });
});

/** 建一个直连该容器的 Queryable。 */
async function connect(): Promise<{ db: Queryable; close: () => Promise<void> }> {
  const { Pool } = await import('pg');
  const pool = new Pool({ connectionString: pgConfig.connectionString, max: 4 });
  return {
    db: {
      query: async (sql, params) => {
        const res = await pool.query(sql, params as unknown[]);
        return { rows: res.rows };
      },
    },
    close: async () => {
      await pool.end();
    },
  };
}

describe('真 Docker PostgreSQL 容器托管 (01 票核心验收项)', { skip: false }, () => {
  it('首次调用创建容器并等到可连接', async (t) => {
    if (!dockerReady) return t.skip('Docker 不可用，跳过真容器验证');

    const messages: string[] = [];
    const result = await ensurePostgres({
      postgres: pgConfig,
      pgdataDir,
      log: (m) => messages.push(m),
    });

    assert.equal(result.created, true, '首次应新建容器');
    assert.equal(result.containerName, CONTAINER);

    const status = await postgresStatus(CONTAINER);
    assert.equal(status.state, 'running', '容器应处于运行态');
    assert.ok(
      messages.some((m) => m.includes('PostgreSQL')),
      '应有中文进度日志说明数据落在哪、正在做什么',
    );

    // 01 票验收项：数据卷落在 ~/.coagenthub/pgdata。
    // 本机（Docker Desktop / WSL2 后端）应走 bind，数据文件真的出现在宿主目录里；
    // 若某些后端触发了 0700 权限回退，则必须是「明确回退到具名卷 + 说明文案」而非静默。
    if (result.storage.mode === 'bind') {
      assert.equal(result.storage.source, pgdataDir);
      const entries = fs.readdirSync(pgdataDir);
      assert.ok(
        entries.includes('PG_VERSION') && entries.includes('base'),
        `PostgreSQL 数据文件应真的落在宿主目录 ${pgdataDir}，实得条目：${entries.join(', ')}`,
      );
    } else {
      assert.equal(result.storage.source, VOLUME, '回退也只能落到本测试自己的卷上');
      assert.match(result.storage.reason, /权限/, '回退必须带说明，不能静默换地方');
    }
  });

  it('重复调用幂等：不重建容器、不报错、依然可连接', async (t) => {
    if (!dockerReady) return t.skip('Docker 不可用，跳过真容器验证');

    const before = await runDocker(['inspect', '-f', '{{.Id}}', CONTAINER]);
    const result = await ensurePostgres({ postgres: pgConfig, pgdataDir });
    const after = await runDocker(['inspect', '-f', '{{.Id}}', CONTAINER]);

    assert.equal(result.created, false, '容器已在跑就不该再建');
    assert.equal(
      after.stdout.trim(),
      before.stdout.trim(),
      '幂等 ensure 不应替换容器（容器 Id 必须不变）',
    );
  });

  it('迁移可在真 PostgreSQL 上跑通，事件写入后可读回', async (t) => {
    if (!dockerReady) return t.skip('Docker 不可用，跳过真容器验证');

    const { db, close } = await connect();
    try {
      const migration = await runMigrations(db);
      assert.ok(
        migration.applied.includes('001_event_log'),
        '首次应在真 PG 上应用事件日志迁移',
      );

      const log = new EventLog(db);
      const event = await log.append({
        type: 'task.delegated',
        teamId: 'tem_core',
        projectId: 'prj_007',
        taskId: 'tsk_042',
        payload: { text: '真 PG 上的一条事件' },
      });
      assert.match(event.id, /^evt_/);

      const found = await log.query({ taskId: 'tsk_042' });
      assert.equal(found.length, 1);
      assert.deepEqual(found[0]!.payload, { text: '真 PG 上的一条事件' });
    } finally {
      await close();
    }
  });

  it('容器停掉后再 ensure 会重新启动它，且数据卷里的事件还在', async (t) => {
    if (!dockerReady) return t.skip('Docker 不可用，跳过真容器验证');

    await stopPostgres(CONTAINER);
    const stopped = await postgresStatus(CONTAINER);
    assert.notEqual(stopped.state, 'running', '前置：容器确实已停');

    const result = await ensurePostgres({ postgres: pgConfig, pgdataDir });
    assert.equal(result.created, false, '已存在的容器应被 start 而不是重建');
    assert.equal((await postgresStatus(CONTAINER)).state, 'running');

    // 真相在 PG：容器重启后先前写入的事件必须还在（数据卷生效的证据）
    const { db, close } = await connect();
    try {
      const found = await new EventLog(db).query({ taskId: 'tsk_042' });
      assert.equal(found.length, 1, '容器重启后事件不应丢失');
      assert.deepEqual(found[0]!.payload, { text: '真 PG 上的一条事件' });
    } finally {
      await close();
    }
  });

  it('容器只把端口绑在回环地址上，不对局域网暴露数据库', async (t) => {
    if (!dockerReady) return t.skip('Docker 不可用，跳过真容器验证');

    const inspect = await runDocker([
      'inspect',
      '-f',
      '{{json .NetworkSettings.Ports}}',
      CONTAINER,
    ]);
    const ports = JSON.parse(inspect.stdout.trim()) as Record<
      string,
      Array<{ HostIp: string; HostPort: string }> | null
    >;
    const bindings = ports['5432/tcp'] ?? [];
    assert.ok(bindings.length > 0, '5432 应有端口映射');
    for (const binding of bindings) {
      assert.equal(binding.HostIp, '127.0.0.1', `数据库端口不得绑到 ${binding.HostIp}`);
    }
  });

  it('各平台默认都落 ~/.coagenthub/pgdata (SPEC §11)', () => {
    // Windows 也不例外：它是首要目标平台，没理由在数据位置上偏离 SPEC。
    // 少数 Docker 后端上 bind 会踩 initdb 的 0700 限制，那条路由 ensurePostgres
    // 的显式回退兜底（并告知用户），而不是预先对整个平台一刀切。
    for (const platform of ['linux', 'darwin', 'win32'] as const) {
      const storage = resolvePgStorage('auto', platform, {
        pgdata: '/home/u/.coagenthub/pgdata',
        volumeName: 'v',
      });
      assert.equal(storage.mode, 'bind', `${platform} 上 auto 应落宿主 pgdata 目录`);
      assert.equal(storage.source, '/home/u/.coagenthub/pgdata');
    }
  });
});
