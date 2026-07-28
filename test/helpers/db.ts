import type { Queryable } from '../../src/kernel/db/queryable.js';
import { runMigrations } from '../../src/kernel/db/migrate.js';

export interface TestDb {
  db: Queryable;
  /** 'pglite' = 进程内 WASM Postgres；'pg' = 真 Docker PostgreSQL */
  backend: 'pglite' | 'pg';
  close: () => Promise<void>;
}

/**
 * 建一个已跑完迁移的空库。
 *
 * 默认用 PGlite（真 Postgres 引擎编译到 WASM，进程内跑，不需要 Docker），
 * 让事件日志的行为在任何机器上都可验证。设了 COAGENTHUB_TEST_PG 则跑真 PG，
 * 同一套断言两边都必须通过——这样"Docker 起不来"只降级为"少验一个后端"，
 * 而不是"事件日志完全没验"。
 */
export async function createTestDb(): Promise<TestDb> {
  const realPg = process.env.COAGENTHUB_TEST_PG;

  if (realPg) {
    const { Pool } = await import('pg');
    const pool = new Pool({ connectionString: realPg, max: 4 });
    const schema = `test_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
    await pool.query(`CREATE SCHEMA "${schema}"`);
    // 让本连接池的所有会话都落在这个一次性 schema 里，测试之间互不干扰
    pool.on('connect', (client) => {
      void client.query(`SET search_path TO "${schema}"`);
    });
    await pool.query(`SET search_path TO "${schema}"`);
    const db: Queryable = {
      query: async (sql, params) => {
        const res = await pool.query(sql, params as any[]);
        return { rows: res.rows };
      },
    };
    await runMigrations(db);
    return {
      db,
      backend: 'pg',
      close: async () => {
        await pool.query(`DROP SCHEMA "${schema}" CASCADE`).catch(() => undefined);
        await pool.end();
      },
    };
  }

  const { PGlite } = await import('@electric-sql/pglite');
  const lite = new PGlite();
  const db: Queryable = {
    query: async (sql, params) => {
      const res = await lite.query(sql, params as any[]);
      return { rows: res.rows as any[] };
    },
    exec: async (sql) => {
      await lite.exec(sql);
    },
  };
  await runMigrations(db);
  return { db, backend: 'pglite', close: async () => lite.close() };
}
