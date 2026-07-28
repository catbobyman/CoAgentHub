import type { Queryable } from './queryable.js';
import { MIGRATIONS, type Migration } from './migrations.js';

const BOOTSTRAP_SQL = `
CREATE TABLE IF NOT EXISTS schema_migrations (
  version    TEXT PRIMARY KEY,
  applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
`;

export interface MigrationResult {
  applied: string[];
  alreadyApplied: string[];
}

/**
 * 幂等地把迁移推到最新。
 *
 * 每条迁移包在事务里：中途失败不会留下半张表，重跑即可。
 * 守护进程每次启动都调用它，因此必须对"已是最新"零开销且安全。
 */
/** 跑一段可能含多条语句的 DDL。见 Queryable.exec 的注释。 */
async function runScript(db: Queryable, sql: string): Promise<void> {
  if (db.exec) {
    await db.exec(sql);
    return;
  }
  await db.query(sql);
}

export async function runMigrations(
  db: Queryable,
  migrations: readonly Migration[] = MIGRATIONS,
): Promise<MigrationResult> {
  await runScript(db, BOOTSTRAP_SQL);

  const { rows } = await db.query<{ version: string }>('SELECT version FROM schema_migrations');
  const done = new Set(rows.map((r) => r.version));

  const applied: string[] = [];
  const alreadyApplied: string[] = [];

  for (const migration of migrations) {
    if (done.has(migration.version)) {
      alreadyApplied.push(migration.version);
      continue;
    }
    await db.query('BEGIN');
    try {
      await runScript(db, migration.sql);
      await db.query('INSERT INTO schema_migrations (version) VALUES ($1)', [migration.version]);
      await db.query('COMMIT');
      applied.push(migration.version);
    } catch (error) {
      await db.query('ROLLBACK').catch(() => undefined);
      throw error;
    }
  }

  return { applied, alreadyApplied };
}
