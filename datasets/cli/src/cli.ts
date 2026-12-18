#!/usr/bin/env node
// `datasets` CLI (SPEC §6.3).
import { execSync } from 'node:child_process';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { createDb, migrate, seedNutrients } from '@metabolism/db';
import { fetchCompendium, publishCompendium, rowsSha, verifyCompendium } from './compendium.js';
import { publishFdc, stageFdc } from './fdc.js';
import {
  type ArchiveManifest, type CompendiumManifest, type Manifest,
  archiveFileName, cacheDir, checkUpstream, fetchArchive, getManifest, loadManifests, manifestsDir, pinArchive, repoRoot,
} from './manifest.js';
import { existsSync } from 'node:fs';

const log = (s: string) => console.error(s);

function importerGit(): string {
  if (process.env.IMPORTER_GIT) return process.env.IMPORTER_GIT;
  try {
    return execSync('git rev-parse HEAD', { cwd: repoRoot(), stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim();
  } catch {
    return 'unknown';
  }
}

function usage(): never {
  console.error(`usage: datasets <command>
  list                          manifests and local/LFS availability
  fetch <name>|--all            download + verify into ${cacheDir()}
  pin <url> --name N --kind K   create a manifest from a live FDC URL
  pin-compendium <name>         (re)compute rows_sha256 for a Compendium manifest
  import <name>|--all [--dry-run]  stage → transform → publish; prints a coverage report
  check-upstream                HEAD every manifest URL; non-zero exit if anything changed
  profile <name>                coverage/density report without publishing`);
  process.exit(2);
}

async function names(arg: string | undefined): Promise<Manifest[]> {
  if (!arg) usage();
  const all = await loadManifests();
  if (arg === '--all') return all;
  return [await getManifest(arg)];
}

async function stageOne(m: Manifest) {
  if (m.kind === 'compendium_html') {
    const rows = await fetchCompendium(m, log);
    verifyCompendium(m, rows);
    return { kind: 'compendium' as const, rows, stats: { activities: rows.length } };
  }
  const file = await fetchArchive(m, log);
  const staged = await stageFdc(m, file, log);
  return { kind: 'fdc' as const, staged, stats: staged.stats };
}

async function main() {
  const [cmd, ...rest] = process.argv.slice(2);
  const flag = (f: string) => rest.includes(f);
  const opt = (f: string) => {
    const i = rest.indexOf(f);
    return i >= 0 ? rest[i + 1] : undefined;
  };
  switch (cmd) {
    case 'list': {
      for (const m of await loadManifests()) {
        let where = 'remote';
        if (m.kind === 'compendium_html') where = existsSync(path.join(cacheDir(), m.name)) ? 'cached' : 'remote';
        else if (existsSync(path.join(cacheDir(), archiveFileName(m)))) where = 'cached';
        else if (m.lfs_path && existsSync(path.join(repoRoot(), m.lfs_path))) where = 'lfs';
        console.log(`${m.name.padEnd(42)} ${m.kind.padEnd(16)} ${where}`);
      }
      return;
    }
    case 'fetch': {
      for (const m of await names(rest[0])) {
        if (m.kind === 'compendium_html') {
          const rows = await fetchCompendium(m, log);
          verifyCompendium(m, rows);
          console.log(`${m.name}: ${rows.length} activities`);
        } else console.log(`${m.name}: ${await fetchArchive(m, log)}`);
      }
      return;
    }
    case 'pin': {
      const url = rest[0];
      const name = opt('--name');
      const kind = opt('--kind') as ArchiveManifest['kind'] | undefined;
      if (!url || !name || !kind) usage();
      const m = await pinArchive(url, name, kind);
      console.log(`wrote ${path.join(manifestsDir(), `${name}.json`)} (sha256 ${m.sha256}); review required_members before committing`);
      return;
    }
    case 'pin-compendium': {
      const m = (await getManifest(rest[0] ?? '')) as CompendiumManifest;
      const rows = await fetchCompendium(m, log);
      m.rows_sha256 = rowsSha(rows);
      m.rows = rows.length;
      await writeFile(path.join(manifestsDir(), `${m.name}.json`), JSON.stringify(m, null, 2) + '\n');
      console.log(`${m.name}: ${rows.length} rows, sha256 ${m.rows_sha256}`);
      return;
    }
    case 'profile':
    case 'import': {
      const dry = cmd === 'profile' || flag('--dry-run');
      const url = process.env.DATABASE_URL;
      if (!dry && !url) throw new Error('DATABASE_URL is required');
      const list = await names(rest[0]);
      const conn = dry ? null : createDb(url!, 2);
      if (conn) {
        await migrate(url!, log);
        await seedNutrients(url!);
      }
      let failed = false;
      try {
        for (const m of list) {
          try {
            const s = await stageOne(m);
            console.log(`${m.name}: staged ${JSON.stringify(s.stats)}`);
            if (!conn) continue;
            const r = s.kind === 'compendium'
              ? await publishCompendium(conn.db, m as CompendiumManifest, s.rows, importerGit())
              : await publishFdc(conn.db, m as ArchiveManifest, s.staged, importerGit());
            console.log(`${m.name}: ${r.noop ? 'already imported (no-op)' : `published ${JSON.stringify(r)}`}`);
          } catch (e) {
            failed = true;
            console.error(`${m.name}: FAILED ${(e as Error).message}`);
          }
        }
      } finally {
        await conn?.db.destroy();
      }
      if (failed) process.exitCode = 1;
      return;
    }
    case 'check-upstream': {
      const res = await checkUpstream();
      for (const r of res) console.log(`${r.ok ? 'ok     ' : 'CHANGED'} ${r.name}: ${r.detail}`);
      if (res.some((r) => !r.ok)) process.exitCode = 1;
      return;
    }
    default:
      usage();
  }
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
