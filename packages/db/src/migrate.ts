// Applies dbmate-format migrations (`-- migrate:up` / `-- migrate:down`),
// recording versions in `schema_migrations` exactly like dbmate does, so the
// real dbmate CLI can be used against the same database interchangeably.
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';

export function migrationsDir(): string {
  return process.env.MIGRATIONS_DIR ?? fileURLToPath(new URL('../migrations', import.meta.url));
}

export interface MigrationFile {
  version: string;
  name: string;
  up: string;
  down: string;
}

export async function loadMigrations(dir = migrationsDir()): Promise<MigrationFile[]> {
  const files = (await readdir(dir)).filter((f) => /^\d+_.+\.sql$/.test(f)).sort();
  const out: MigrationFile[] = [];
  for (const f of files) {
    const text = await readFile(path.join(dir, f), 'utf8');
    const upIdx = text.indexOf('-- migrate:up');
    const downIdx = text.indexOf('-- migrate:down');
    if (upIdx < 0) throw new Error(`${f}: missing "-- migrate:up"`);
    out.push({
      version: f.split('_')[0]!,
      name: f,
      up: text.slice(upIdx + 13, downIdx < 0 ? undefined : downIdx),
      down: downIdx < 0 ? '' : text.slice(downIdx + 15),
    });
  }
  return out;
}

const LOCK_ID = 727_272_001;

export async function migrate(databaseUrl: string, log: (m: string) => void = () => {}): Promise<string[]> {
  const client = new pg.Client({ connectionString: databaseUrl });
  await client.connect();
  const applied: string[] = [];
  try {
    await client.query('SELECT pg_advisory_lock($1)', [LOCK_ID]);
    await client.query('CREATE TABLE IF NOT EXISTS schema_migrations (version varchar(128) PRIMARY KEY)');
    const done = new Set((await client.query<{ version: string }>('SELECT version FROM schema_migrations')).rows.map((r) => r.version));
    for (const m of await loadMigrations()) {
      if (done.has(m.version)) continue;
      log(`applying ${m.name}`);
      await client.query('BEGIN');
      try {
        await client.query(m.up);
        await client.query('INSERT INTO schema_migrations (version) VALUES ($1)', [m.version]);
        await client.query('COMMIT');
      } catch (e) {
        await client.query('ROLLBACK');
        throw new Error(`migration ${m.name} failed: ${(e as Error).message}`);
      }
      applied.push(m.version);
    }
  } finally {
    await client.query('SELECT pg_advisory_unlock($1)', [LOCK_ID]).catch(() => {});
    await client.end();
  }
  return applied;
}
