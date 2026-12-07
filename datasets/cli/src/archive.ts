import { createHash } from "node:crypto";
import { createReadStream, existsSync, readFileSync } from "node:fs";
import { copyFile, mkdir, stat } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import type { Readable } from "node:stream";
import yauzl from "yauzl";
import { download } from "./http.js";
import type { Manifest } from "./manifest.js";
import { cacheDir, repoRoot } from "./paths.js";

export async function sha256File(path: string): Promise<string> {
  const h = createHash("sha256");
  for await (const chunk of createReadStream(path)) h.update(chunk as Buffer);
  return h.digest("hex");
}

function isLfsPointer(path: string): boolean {
  const head = readFileSync(path, { encoding: "utf8", flag: "r" }).slice(0, 200);
  return head.startsWith("version https://git-lfs.github.com/spec/");
}

export interface Fetched {
  path: string;
  origin: "cache" | "lfs" | "upstream";
}

export class VerificationError extends Error {}

/**
 * Obtain a manifest's archive: cache → Git LFS mirror → upstream URL (SPEC §6.1),
 * and verify checksum, size and member list. Throws VerificationError on mismatch.
 */
export async function fetchArchive(m: Manifest, log: (s: string) => void = () => {}): Promise<Fetched> {
  if (!m.url) throw new Error(`${m.name} has no archive URL`);
  const cached = join(cacheDir(), m.source, basename(new URL(m.url).pathname));
  let origin: Fetched["origin"] = "cache";

  if (!existsSync(cached) || (await sha256File(cached)) !== m.sha256) {
    const lfs = m.lfs_path ? join(repoRoot(), m.lfs_path) : null;
    if (lfs && existsSync(lfs) && !isLfsPointer(lfs)) {
      log(`copying LFS mirror ${m.lfs_path}`);
      await mkdir(dirname(cached), { recursive: true });
      await copyFile(lfs, cached);
      origin = "lfs";
    } else {
      // FDC's load-balanced origin has served two different files under one URL
      // (research §2.1), so retry until the pinned bytes arrive.
      origin = "upstream";
      for (let attempt = 1; ; attempt++) {
        log(`downloading ${m.url}${attempt > 1 ? ` (attempt ${attempt})` : ""}`);
        const r = await download(m.url, cached);
        if (r.sha256 === m.sha256) break;
        log(`got sha256 ${r.sha256.slice(0, 12)}… etag ${r.etag ?? "?"} (${r.bytes} bytes); pinned ${m.sha256.slice(0, 12)}…`);
        if (attempt >= DOWNLOAD_ATTEMPTS) {
          throw new VerificationError(`${m.name}: upstream never served the pinned archive in ${attempt} attempts`);
        }
        await new Promise((res) => setTimeout(res, 1000 * attempt));
      }
    }
  }
  await verifyArchive(m, cached);
  return { path: cached, origin };
}

export const DOWNLOAD_ATTEMPTS = Number(process.env.DATASETS_DOWNLOAD_ATTEMPTS ?? 6);

export async function verifyArchive(m: Manifest, path: string): Promise<void> {
  const st = await stat(path);
  if (m.bytes != null && st.size !== m.bytes) {
    throw new VerificationError(`${m.name}: size ${st.size} ≠ pinned ${m.bytes} (upstream may have replaced the file in place)`);
  }
  const sum = await sha256File(path);
  if (sum !== m.sha256) throw new VerificationError(`${m.name}: sha256 ${sum} ≠ pinned ${m.sha256}`);
  if (m.required_members?.length) {
    const names = new Set((await listMembers(path)).map((n) => basename(n)));
    const missing = m.required_members.filter((r) => !names.has(r));
    if (missing.length) throw new VerificationError(`${m.name}: archive lacks ${missing.join(", ")}`);
  }
}

function openZip(path: string): Promise<yauzl.ZipFile> {
  return new Promise((resolve, reject) =>
    yauzl.open(path, { lazyEntries: true, autoClose: false }, (err, zip) => (err || !zip ? reject(err) : resolve(zip))),
  );
}

export async function listMembers(path: string): Promise<string[]> {
  const zip = await openZip(path);
  const names: string[] = [];
  await new Promise<void>((resolve, reject) => {
    zip.on("entry", (e: yauzl.Entry) => {
      names.push(e.fileName);
      zip.readEntry();
    });
    zip.on("end", resolve);
    zip.on("error", reject);
    zip.readEntry();
  });
  zip.close();
  return names;
}

/**
 * Open the member whose basename is `member` and call `use` with its stream.
 * Returns false if the archive has no such member.
 */
export async function withMember<T>(path: string, member: string, use: (s: Readable) => Promise<T>): Promise<T | undefined> {
  const zip = await openZip(path);
  try {
    const entry = await new Promise<yauzl.Entry | null>((resolve, reject) => {
      zip.on("entry", (e: yauzl.Entry) => (basename(e.fileName) === member ? resolve(e) : zip.readEntry()));
      zip.on("end", () => resolve(null));
      zip.on("error", reject);
      zip.readEntry();
    });
    if (!entry) return undefined;
    const stream = await new Promise<Readable>((resolve, reject) =>
      zip.openReadStream(entry, (err, s) => (err || !s ? reject(err) : resolve(s))),
    );
    return await use(stream);
  } finally {
    zip.close();
  }
}
