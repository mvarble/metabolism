// Writes packages/api-contract/openapi.json (SPEC §9.1). `--check` fails on drift.
import { readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { createDb } from '@metabolism/db';
import { buildApp } from './app.js';
import { loadConfig } from './config.js';

const out = fileURLToPath(new URL('../../../packages/api-contract/openapi.json', import.meta.url));
const config = loadConfig({ DATABASE_URL: 'postgres://unused@127.0.0.1:1/x', PUBLIC_URL: 'https://metabolism.example', LOG_LEVEL: 'silent' });
const { db } = createDb(config.databaseUrl, 1);
const app = await buildApp(db, config);
await app.ready();
const text = JSON.stringify(app.swagger(), null, 2) + '\n';
await app.close();
await db.destroy();
if (process.argv.includes('--check')) {
  const cur = await readFile(out, 'utf8').catch(() => '');
  if (cur !== text) {
    console.error('openapi.json is out of date; run `pnpm openapi`');
    process.exit(1);
  }
  console.log('openapi.json is up to date');
} else {
  await writeFile(out, text);
  console.log(`wrote ${out}`);
}
