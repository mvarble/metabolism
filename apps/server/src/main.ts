import { createDb, migrate, seedNutrients } from '@metabolism/db';
import { buildApp } from './app.js';
import { bootstrap } from './bootstrap.js';
import { loadConfig } from './config.js';

const config = loadConfig();
const log = (m: string) => console.log(JSON.stringify({ level: 30, time: Date.now(), msg: m }));

for (let attempt = 1; ; attempt++) {
  try {
    const applied = await migrate(config.databaseUrl, log);
    if (applied.length) log(`applied ${applied.length} migration(s)`);
    await seedNutrients(config.databaseUrl);
    break;
  } catch (e) {
    if (attempt >= 30) throw e;
    log(`database not ready (${(e as Error).message}); retrying`);
    await new Promise((r) => setTimeout(r, 2000));
  }
}

const { db } = createDb(config.databaseUrl, 10);
await bootstrap(db, config, log);
const app = await buildApp(db, config);
await app.listen({ port: config.port, host: config.host });

// First start: import the pinned datasets in the background so the catalogue fills itself.
if (process.env.IMPORT_DATASETS_ON_START !== 'false') {
  const releases = await db.selectFrom('dataset_release').select('name').execute();
  const { loadManifests, fetchArchive, stageFdc, publishFdc, fetchCompendium, verifyCompendium, publishCompendium } = await import('@metabolism/datasets');
  const pending = (await loadManifests()).filter((m) => !releases.some((r) => r.name === m.name));
  if (pending.length) {
    void (async () => {
      for (const m of pending) {
        try {
          log(`importing dataset ${m.name}`);
          if (m.kind === 'compendium_html') {
            const rows = await fetchCompendium(m, log);
            verifyCompendium(m, rows);
            log(`${m.name}: ${JSON.stringify(await publishCompendium(db, m, rows, process.env.IMPORTER_GIT ?? 'image'))}`);
          } else {
            const staged = await stageFdc(m, await fetchArchive(m, log), log);
            log(`${m.name}: ${JSON.stringify(await publishFdc(db, m, staged, process.env.IMPORTER_GIT ?? 'image'))}`);
          }
        } catch (e) {
          log(`dataset ${m.name} failed: ${(e as Error).message}`);
        }
      }
    })();
  }
}

for (const sig of ['SIGTERM', 'SIGINT'] as const) {
  process.on(sig, () => {
    void app.close().then(() => db.destroy()).then(() => process.exit(0));
  });
}
