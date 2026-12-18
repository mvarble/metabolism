import pg from 'pg';
import type { TestProject } from 'vitest/node';
import { migrate, seedNutrients } from '@metabolism/db';

let container: { stop: () => Promise<unknown> } | undefined;

export async function setup(project: TestProject) {
  let base = process.env.TEST_DATABASE_URL;
  if (!base) {
    // Lazy: testcontainers needs Node ≥ 24. Set TEST_DATABASE_URL to use an existing server instead.
    const { PostgreSqlContainer } = await import('@testcontainers/postgresql');
    const c = await new PostgreSqlContainer('postgres:18').withDatabase('postgres').withUsername('test').withPassword('test').start();
    container = c;
    base = c.getConnectionUri();
  }
  const admin = new pg.Client({ connectionString: base });
  await admin.connect();
  await admin.query('DROP DATABASE IF EXISTS metabolism_tmpl WITH (FORCE)');
  await admin.query('CREATE DATABASE metabolism_tmpl');
  await admin.end();
  const tmpl = withDb(base, 'metabolism_tmpl');
  await migrate(tmpl);
  await seedNutrients(tmpl);
  project.provide('pgBase', base);
}

export async function teardown() {
  await container?.stop();
}

export function withDb(url: string, name: string): string {
  const u = new URL(url);
  u.pathname = `/${name}`;
  return u.toString();
}

declare module 'vitest' {
  export interface ProvidedContext {
    pgBase: string;
  }
}
