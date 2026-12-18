import { createHash } from 'node:crypto';
import { createReadStream, existsSync } from 'node:fs';
import { mkdir, readdir, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { listZipMembers } from './zip.js';

export interface ArchiveManifest {
  name: string;
  source: string;
  kind: 'foundation' | 'sr_legacy' | 'fndds' | 'branded';
  released_on?: string;
  url: string;
  lfs_path?: string;
  sha256: string;
  bytes: number;
  http?: { etag?: string; last_modified?: string };
  required_members: string[];
  licence: string;
  citation: string;
  notes?: string;
}

export interface CompendiumManifest {
  name: string;
  source: 'compendium';
  kind: 'compendium_html';
  released_on?: string;
  pages: { heading: string; url: string }[];
  /** sha256 of the normalised parsed rows (code|met|heading|name\n…). */
  rows_sha256: string;
  rows: number;
  licence: string;
  citation: string;
  notes?: string;
}

export type Manifest = ArchiveManifest | CompendiumManifest;

export const repoRoot = (): string => process.env.REPO_ROOT ?? fileURLToPath(new URL('../../../', import.meta.url));
export const manifestsDir = (): string => process.env.MANIFESTS_DIR ?? path.join(repoRoot(), 'datasets/manifests');
export const cacheDir = (): string => process.env.DATASETS_CACHE ?? path.join(repoRoot(), '.cache/datasets');

export async function loadManifests(): Promise<Manifest[]> {
  const dir = manifestsDir();
  const files = (await readdir(dir)).filter((f) => f.endsWith('.json')).sort();
  return Promise.all(files.map(async (f) => JSON.parse(await readFile(path.join(dir, f), 'utf8')) as Manifest));
}

export async function getManifest(name: string): Promise<Manifest> {
  const m = (await loadManifests()).find((x) => x.name === name);
  if (!m) throw new Error(`no manifest named ${name}`);
  return m;
}

export function archiveFileName(m: ArchiveManifest): string {
  return decodeURIComponent(new URL(m.url).pathname.split('/').pop()!).replace(/\s+/g, '_');
}

export async function sha256File(p: string): Promise<string> {
  const h = createHash('sha256');
  for await (const chunk of createReadStream(p)) h.update(chunk as Buffer);
  return h.digest('hex');
}

/** Throws unless size, sha256 and required members all match the manifest. */
export async function verifyArchive(m: ArchiveManifest, file: string): Promise<void> {
  const st = await stat(file);
  if (st.size !== m.bytes) throw new Error(`${m.name}: size ${st.size} ≠ pinned ${m.bytes}`);
  const sha = await sha256File(file);
  if (sha !== m.sha256) throw new Error(`${m.name}: sha256 ${sha} ≠ pinned ${m.sha256}`);
  const members = new Set((await listZipMembers(file)).map((n) => path.basename(n)));
  const missing = m.required_members.filter((r) => !members.has(r));
  if (missing.length) throw new Error(`${m.name}: archive lacks ${missing.join(', ')}`);
}

async function isLfsPointer(p: string): Promise<boolean> {
  const st = await stat(p);
  if (st.size > 1024) return false;
  return (await readFile(p, 'utf8')).startsWith('version https://git-lfs');
}

/**
 * Fetch order (SPEC §6.1): local cache → LFS object in the checkout → upstream.
 * Upstream is retried a few times on mismatch because FDC has served a stale
 * archive under the same URL (research §2.1).
 */
export async function fetchArchive(m: ArchiveManifest, log: (s: string) => void = () => {}): Promise<string> {
  const dir = cacheDir();
  await mkdir(dir, { recursive: true });
  const dest = path.join(dir, archiveFileName(m));
  if (existsSync(dest)) {
    try {
      await verifyArchive(m, dest);
      log(`${m.name}: cached ${dest}`);
      return dest;
    } catch (e) {
      log(`${m.name}: cached copy invalid (${(e as Error).message}); refetching`);
      await unlink(dest);
    }
  }
  if (m.lfs_path) {
    const lfs = path.join(repoRoot(), m.lfs_path);
    if (existsSync(lfs) && !(await isLfsPointer(lfs))) {
      await verifyArchive(m, lfs);
      log(`${m.name}: using LFS object ${lfs}`);
      return lfs;
    }
  }
  const tmp = `${dest}.part`;
  let lastErr: Error | null = null;
  for (let attempt = 1; attempt <= 6; attempt++) {
    log(`${m.name}: downloading ${m.url} (attempt ${attempt})`);
    const res = await fetch(m.url, { headers: { 'user-agent': 'metabolism-datasets/0.1 (self-hosted nutrition log)' } });
    if (!res.ok || !res.body) {
      lastErr = new Error(`${m.url}: HTTP ${res.status}`);
    } else {
      await writeFile(tmp, Buffer.from(await res.arrayBuffer()));
      try {
        await verifyArchive(m, tmp);
        await rename(tmp, dest);
        return dest;
      } catch (e) {
        lastErr = e as Error;
        log(`${m.name}: ${lastErr.message}`);
      }
    }
    await new Promise((r) => setTimeout(r, 2000 * attempt));
  }
  await unlink(tmp).catch(() => {});
  throw lastErr ?? new Error('download failed');
}

/** `pin`: create a manifest from a live URL. */
export async function pinArchive(url: string, name: string, kind: ArchiveManifest['kind']): Promise<ArchiveManifest> {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
  const buf = Buffer.from(await res.arrayBuffer());
  await mkdir(cacheDir(), { recursive: true });
  const m: ArchiveManifest = {
    name,
    source: 'fdc',
    kind,
    url,
    sha256: createHash('sha256').update(buf).digest('hex'),
    bytes: buf.length,
    http: { etag: res.headers.get('etag') ?? undefined, last_modified: res.headers.get('last-modified') ?? undefined },
    required_members: [],
    licence: 'CC0-1.0',
    citation: 'U.S. Department of Agriculture, Agricultural Research Service. FoodData Central. fdc.nal.usda.gov.',
  };
  const file = path.join(cacheDir(), archiveFileName(m));
  await writeFile(file, buf);
  m.required_members = (await listZipMembers(file)).map((n) => path.basename(n)).filter((n) => n.endsWith('.csv')).sort();
  await writeFile(path.join(manifestsDir(), `${name}.json`), JSON.stringify(m, null, 2) + '\n');
  return m;
}

/** `check-upstream`: HEAD every archive URL and compare ETag/size. */
export async function checkUpstream(): Promise<{ name: string; ok: boolean; detail: string }[]> {
  const out = [];
  for (const m of await loadManifests()) {
    if (m.kind === 'compendium_html') continue;
    try {
      const res = await fetch(m.url, { method: 'HEAD' });
      const etag = res.headers.get('etag');
      const len = Number(res.headers.get('content-length'));
      const ok = res.ok && (!m.http?.etag || etag === m.http.etag) && (!len || len === m.bytes);
      out.push({ name: m.name, ok, detail: `HTTP ${res.status} etag=${etag} bytes=${len}` });
    } catch (e) {
      out.push({ name: m.name, ok: false, detail: (e as Error).message });
    }
  }
  return out;
}
