import type { DB } from "@metabolism/db";
import { Kysely, PostgresDialect, sql } from "kysely";
import pg from "pg";

// Return DATE as 'YYYY-MM-DD' (no timezone shifting) and NUMERIC/INT8 as strings.
pg.types.setTypeParser(1082, (v) => v);
pg.types.setTypeParser(1700, (v) => v);
pg.types.setTypeParser(20, (v) => v);

export type Database = Kysely<DB>;

export function createDb(connectionString: string, max = 10): { db: Database; pool: pg.Pool } {
  const pool = new pg.Pool({ connectionString, max });
  const db = new Kysely<DB>({ dialect: new PostgresDialect({ pool }) });
  return { db, pool };
}

/** numeric string → number (null stays null) */
export function num(v: string | number | null | undefined): number | null {
  if (v == null) return null;
  const n = typeof v === "number" ? v : Number(v);
  return Number.isFinite(n) ? n : null;
}

export { sql };
