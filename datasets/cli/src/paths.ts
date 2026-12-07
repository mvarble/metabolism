import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

let cached: string | null = null;

/** Repository root: METABOLISM_ROOT, else the nearest ancestor containing pnpm-workspace.yaml. */
export function repoRoot(): string {
  if (cached) return cached;
  if (process.env.METABOLISM_ROOT) return (cached = resolve(process.env.METABOLISM_ROOT));
  let dir = dirname(fileURLToPath(import.meta.url));
  for (;;) {
    if (existsSync(join(dir, "pnpm-workspace.yaml"))) return (cached = dir);
    const parent = dirname(dir);
    if (parent === dir) throw new Error("Cannot find repository root; set METABOLISM_ROOT");
    dir = parent;
  }
}

export function cacheDir(): string {
  return process.env.DATASETS_CACHE_DIR ? resolve(process.env.DATASETS_CACHE_DIR) : join(repoRoot(), ".cache", "datasets");
}
