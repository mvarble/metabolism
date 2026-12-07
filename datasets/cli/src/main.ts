#!/usr/bin/env node
/**
 * metabolism datasets CLI (SPEC §6.3).
 *
 *   list                               manifests and where their archives are available
 *   fetch <name...> | --all            download/copy into the cache and verify
 *   import <name...> | --all           stage → transform → publish (idempotent per release)
 *   pin <url> --name N --kind K        create a manifest for an FDC archive
 *   pin-compendium [--name N]          (re)pin the Compendium pages by parsed-row hash
 *   check-upstream                     HEAD every archive URL and report ETag/size drift
 */
import { execSync } from "node:child_process";
import { existsSync } from "node:fs";
import { basename, join } from "node:path";
import { parseArgs } from "node:util";
import pg from "pg";
import { DOWNLOAD_ATTEMPTS, fetchArchive, listMembers, sha256File, VerificationError } from "./archive.js";
import { download, head } from "./http.js";
import { fetchCompendium, importCompendium, rowsDigest } from "./importers/compendium.js";
import { importFdc } from "./importers/fdc.js";
import { loadManifest, loadManifests, writeManifest, type Manifest, type ManifestKind } from "./manifest.js";
import { cacheDir, repoRoot } from "./paths.js";

const log = (s: string) => console.error(`[datasets] ${s}`);

const COMPENDIUM_PAGES = [
  "bicycling", "conditioning-exercise", "dancing", "fishing-hunting", "home-activities", "home-repair",
  "inactivity", "lawn-garden", "miscellaneous", "music-playing", "occupation", "religious-activities",
  "running", "self-care", "sexual-activity", "sports", "transportation", "video-games",
  "volunteer-activities", "walking", "water-activities", "winter-activities",
].map((s) => `https://pacompendium.com/${s}`);

const FDC_CITATION = (year: string) =>
  `U.S. Department of Agriculture, Agricultural Research Service. FoodData Central, ${year}. fdc.nal.usda.gov.`;

const REQUIRED: Partial<Record<ManifestKind, string[]>> = {
  fdc_foundation: ["food.csv", "food_nutrient.csv", "nutrient.csv", "food_portion.csv", "measure_unit.csv", "foundation_food.csv", "food_category.csv", "food_calorie_conversion_factor.csv", "food_nutrient_conversion_factor.csv"],
  fdc_sr_legacy: ["food.csv", "food_nutrient.csv", "nutrient.csv", "food_portion.csv", "measure_unit.csv", "sr_legacy_food.csv", "food_category.csv", "food_calorie_conversion_factor.csv", "food_nutrient_conversion_factor.csv"],
  fdc_fndds: ["food.csv", "food_nutrient.csv", "nutrient.csv", "food_portion.csv", "measure_unit.csv", "survey_fndds_food.csv", "wweia_food_category.csv"],
};

const IMPORT_ORDER: ManifestKind[] = ["compendium_2024", "fdc_foundation", "fdc_sr_legacy", "fdc_fndds"];

function importerGit(): string {
  if (process.env.GIT_SHA) return process.env.GIT_SHA;
  try {
    return execSync("git rev-parse --short HEAD", { cwd: repoRoot(), stdio: ["ignore", "pipe", "ignore"] }).toString().trim();
  } catch {
    return "unknown";
  }
}

async function withClient<T>(fn: (c: pg.Client) => Promise<T>): Promise<T> {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error("DATABASE_URL is not set");
  const c = new pg.Client({ connectionString: url });
  await c.connect();
  try {
    return await fn(c);
  } finally {
    await c.end();
  }
}

function selectManifests(names: string[], all: boolean): Manifest[] {
  const ms = all ? loadManifests() : names.map(loadManifest);
  return ms.sort((a, b) => IMPORT_ORDER.indexOf(a.kind) - IMPORT_ORDER.indexOf(b.kind));
}

export async function importManifest(c: pg.ClientBase, m: Manifest, opts: { acceptChanges?: boolean; keepStaging?: boolean } = {}): Promise<unknown> {
  const done = await c.query(`SELECT 1 FROM dataset_release WHERE name = $1`, [m.name]);
  if (done.rowCount) {
    log(`${m.name}: already imported, skipping`);
    return null;
  }
  if (m.kind === "compendium_2024") {
    const rows = await fetchCompendium(m, log);
    return importCompendium(c, m, rows, { importerGit: importerGit(), acceptChanges: opts.acceptChanges ?? false });
  }
  const archive = await fetchArchive(m, log);
  log(`${m.name}: using ${archive.origin} copy ${archive.path}`);
  return importFdc(c, m, archive.path, { importerGit: importerGit(), log, keepStaging: opts.keepStaging ?? false });
}

async function main(argv: string[]): Promise<number> {
  const [cmd, ...rest] = argv;
  const { values, positionals } = parseArgs({
    args: rest,
    allowPositionals: true,
    options: {
      all: { type: "boolean", default: false },
      name: { type: "string" },
      kind: { type: "string" },
      "released-on": { type: "string" },
      lfs: { type: "boolean", default: false },
      "accept-upstream-change": { type: "boolean", default: false },
      "keep-staging": { type: "boolean", default: false },
    },
  });

  switch (cmd) {
    case "list": {
      for (const m of loadManifests()) {
        const lfs = m.lfs_path && existsSync(join(repoRoot(), m.lfs_path)) ? "lfs" : "-";
        const cached = m.url && existsSync(join(cacheDir(), m.source, basename(new URL(m.url).pathname))) ? "cached" : "-";
        console.log(`${m.name.padEnd(45)} ${m.kind.padEnd(16)} ${lfs.padEnd(4)} ${cached}`);
      }
      return 0;
    }
    case "fetch": {
      for (const m of selectManifests(positionals, values.all)) {
        if (!m.url) {
          log(`${m.name}: fetched at import time (no archive)`);
          continue;
        }
        const r = await fetchArchive(m, log);
        console.log(`${m.name}: ok (${r.origin}) ${r.path}`);
      }
      return 0;
    }
    case "import": {
      const ms = selectManifests(positionals, values.all);
      if (!ms.length) throw new Error("Nothing to import: give manifest names or --all");
      await withClient(async (c) => {
        for (const m of ms) {
          log(`importing ${m.name}`);
          const stats = await importManifest(c, m, { acceptChanges: values["accept-upstream-change"], keepStaging: values["keep-staging"] });
          if (stats) console.log(JSON.stringify({ release: m.name, stats }, null, 2));
        }
      });
      return 0;
    }
    case "pin": {
      const url = positionals[0];
      const kind = values.kind as ManifestKind | undefined;
      if (!url || !values.name || !kind || !REQUIRED[kind]) {
        throw new Error("usage: pin <url> --name NAME --kind fdc_foundation|fdc_sr_legacy|fdc_fndds [--released-on YYYY-MM-DD] [--lfs]");
      }
      const dest = join(cacheDir(), "fdc", basename(new URL(url).pathname));
      let r: Awaited<ReturnType<typeof download>>;
      for (let attempt = 1; ; attempt++) {
        r = await download(url, dest);
        const members = new Set((await listMembers(dest)).map((n) => basename(n)));
        const missing = REQUIRED[kind]!.filter((x) => !members.has(x));
        if (!missing.length) break;
        log(`attempt ${attempt}: archive (etag ${r.etag}, ${r.bytes} bytes) lacks ${missing.join(", ")}`);
        if (attempt >= DOWNLOAD_ATTEMPTS) throw new VerificationError(`archive lacks ${missing.join(", ")} — refusing to pin`);
        await new Promise((res) => setTimeout(res, 1000 * attempt));
      }
      const released = values["released-on"];
      const m: Manifest = {
        name: values.name,
        source: "fdc",
        kind,
        ...(released ? { released_on: released } : {}),
        url,
        ...(values.lfs ? { lfs_path: `datasets/archives/fdc/${basename(dest)}` } : {}),
        sha256: r.sha256,
        bytes: r.bytes,
        http: { ...(r.etag ? { etag: r.etag } : {}), ...(r.last_modified ? { last_modified: r.last_modified } : {}) },
        required_members: REQUIRED[kind]!,
        licence: "CC0-1.0",
        citation: FDC_CITATION((released ?? new Date().toISOString()).slice(0, 4)),
      };
      console.log(`wrote ${writeManifest(m)}`);
      if (values.lfs) console.log(`copy ${dest} to ${m.lfs_path} and commit it (tracked by Git LFS)`);
      return 0;
    }
    case "pin-compendium": {
      const name = values.name ?? "compendium_2024_adult";
      const base: Manifest = {
        name,
        source: "compendium",
        kind: "compendium_2024",
        released_on: "2024-01-01",
        urls: COMPENDIUM_PAGES,
        sha256: "",
        licence: "Free for research use with citation; MET values must not be altered (pacompendium.com).",
        citation: "Herrmann SD, Willis EA, Ainsworth BE, et al. 2024 Adult Compendium of Physical Activities: A third update of the energy costs of human activities. J Sport Health Sci. 2024;13(1):6-12.",
        notes: "Fetched from the per-heading HTML tables at import time; not redistributed. sha256 is over the parsed rows.",
      };
      const rows = await fetchCompendium(base, log);
      const m: Manifest = { ...base, sha256: rowsDigest(rows), expected_rows: rows.length };
      console.log(`wrote ${writeManifest(m)} (${rows.length} activities)`);
      return 0;
    }
    case "check-upstream": {
      let drift = 0;
      for (const m of loadManifests()) {
        if (!m.url) continue;
        const h = await head(m.url);
        const changed =
          h.status !== 200 ||
          (m.http?.etag && h.etag && h.etag !== m.http.etag) ||
          (m.bytes != null && h.bytes != null && h.bytes !== m.bytes);
        if (changed) drift++;
        console.log(`${changed ? "CHANGED" : "ok"}\t${m.name}\tstatus=${h.status} etag=${h.etag} bytes=${h.bytes}`);
      }
      return drift ? 2 : 0;
    }
    case "hash": {
      for (const p of positionals) console.log(`${await sha256File(p)}  ${p}`);
      return 0;
    }
    default:
      console.error("usage: datasets <list|fetch|import|pin|pin-compendium|check-upstream|hash> ...");
      return cmd ? 1 : 0;
  }
}

const invokedDirectly = process.argv[1] && /main\.(ts|js)$/.test(process.argv[1]);
if (invokedDirectly) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (e: unknown) => {
      console.error(e instanceof Error ? e.message : e);
      process.exit(1);
    },
  );
}
