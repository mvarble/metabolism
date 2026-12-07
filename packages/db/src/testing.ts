/**
 * Test helpers: create a throwaway database and apply the dbmate migrations
 * (the "-- migrate:up" sections) without needing the dbmate binary.
 */
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";

const MIGRATIONS_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "migrations");

export function migrationUpSql(): string[] {
  return readdirSync(MIGRATIONS_DIR)
    .filter((f) => f.endsWith(".sql"))
    .sort()
    .map((f) => {
      const text = readFileSync(join(MIGRATIONS_DIR, f), "utf8");
      const up = text.split("-- migrate:down")[0] ?? "";
      return up.replace("-- migrate:up", "");
    });
}

export interface TestDatabase {
  url: string;
  drop(): Promise<void>;
}

/**
 * Create a fresh database next to the one in TEST_DATABASE_URL (or DATABASE_URL),
 * apply migrations, and return its URL.
 */
export async function createTestDatabase(prefix = "mtest"): Promise<TestDatabase> {
  const base = process.env.TEST_DATABASE_URL ?? process.env.DATABASE_URL;
  if (!base) throw new Error("Set TEST_DATABASE_URL (or DATABASE_URL) to a Postgres URL with CREATEDB rights");
  const name = `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
  const admin = new pg.Client({ connectionString: base });
  await admin.connect();
  await admin.query(`CREATE DATABASE ${name}`);
  await admin.end();

  const u = new URL(base);
  u.pathname = "/" + name;
  const url = u.toString();
  const c = new pg.Client({ connectionString: url });
  await c.connect();
  for (const sql of migrationUpSql()) await c.query(sql);
  await c.end();

  return {
    url,
    async drop() {
      const a = new pg.Client({ connectionString: base });
      await a.connect();
      await a.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
      await a.end();
    },
  };
}
