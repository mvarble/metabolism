import { Kysely, PostgresDialect } from 'kysely';
import pg from 'pg';
import type { DB } from './types.js';

// Match the codegen settings: numeric → number, date → 'YYYY-MM-DD' string,
// int8 (bigserial ids, counts) → number.
pg.types.setTypeParser(1700, (v) => (v === null ? null : Number(v)));
pg.types.setTypeParser(1082, (v) => v);
pg.types.setTypeParser(20, (v) => (v === null ? null : Number(v)));

export type { DB } from './types.js';
export * from './types.js';
export { migrate, loadMigrations } from './migrate.js';
export { uuidv7 } from './uuid.js';
export { seedNutrients, loadNutrientRows, mappingsDir } from './seed.js';

export type Db = Kysely<DB>;

export function createDb(databaseUrl: string, max = 10): { db: Db; pool: pg.Pool } {
  const pool = new pg.Pool({ connectionString: databaseUrl, max });
  const db = new Kysely<DB>({ dialect: new PostgresDialect({ pool }) });
  return { db, pool };
}
