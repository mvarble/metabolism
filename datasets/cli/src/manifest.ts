import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { repoRoot } from "./paths.js";

export type ManifestKind = "fdc_foundation" | "fdc_sr_legacy" | "fdc_fndds" | "compendium_2024";

/** One pinned upstream release (SPEC §6.2). */
export interface Manifest {
  name: string;
  source: string;
  kind: ManifestKind;
  released_on?: string;
  /** archive URL (zip) — absent for multi-page sources such as the Compendium */
  url?: string;
  /** several pages fetched and parsed at import time */
  urls?: string[];
  /** path of the Git LFS mirror relative to the repo root */
  lfs_path?: string;
  /** sha256 of the archive; for multi-page sources, of the parsed canonical rows */
  sha256: string;
  bytes?: number;
  http?: { etag?: string; last_modified?: string };
  required_members?: string[];
  expected_rows?: number;
  licence: string;
  citation: string;
  notes?: string;
}

export function manifestsDir(): string {
  return join(repoRoot(), "datasets", "manifests");
}

export function loadManifests(): Manifest[] {
  return readdirSync(manifestsDir())
    .filter((f) => f.endsWith(".json"))
    .sort()
    .map((f) => JSON.parse(readFileSync(join(manifestsDir(), f), "utf8")) as Manifest);
}

export function loadManifest(name: string): Manifest {
  const m = loadManifests().find((x) => x.name === name);
  if (!m) throw new Error(`No manifest named ${name} in ${manifestsDir()}`);
  return m;
}

export function writeManifest(m: Manifest): string {
  const path = join(manifestsDir(), `${m.name}.json`);
  writeFileSync(path, JSON.stringify(m, null, 2) + "\n");
  return path;
}
