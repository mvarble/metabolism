import { createHash } from "node:crypto";
import { createWriteStream } from "node:fs";
import { mkdir, rename, rm } from "node:fs/promises";
import { dirname } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { EnvHttpProxyAgent, setGlobalDispatcher } from "undici";

const USER_AGENT = "metabolism-datasets/0.1 (+https://github.com/mvarble/metabolism)";
let proxyConfigured = false;

/** Honour HTTPS_PROXY / NO_PROXY for fetch() (Node's fetch ignores them by default). */
export function configureProxy(): void {
  if (proxyConfigured) return;
  proxyConfigured = true;
  if (process.env.HTTPS_PROXY || process.env.https_proxy || process.env.HTTP_PROXY) {
    setGlobalDispatcher(new EnvHttpProxyAgent());
  }
}

export interface DownloadResult {
  path: string;
  sha256: string;
  bytes: number;
  etag?: string;
  last_modified?: string;
}

/** Stream a URL to `dest` (atomically), hashing as it goes. */
export async function download(url: string, dest: string): Promise<DownloadResult> {
  configureProxy();
  const res = await fetch(url, { headers: { "user-agent": USER_AGENT, "cache-control": "no-cache" } });
  if (!res.ok || !res.body) throw new Error(`GET ${url} → HTTP ${res.status}`);
  await mkdir(dirname(dest), { recursive: true });
  const tmp = `${dest}.part`;
  const hash = createHash("sha256");
  let bytes = 0;
  const body = Readable.fromWeb(res.body as import("node:stream/web").ReadableStream);
  body.on("data", (chunk: Buffer) => {
    hash.update(chunk);
    bytes += chunk.length;
  });
  try {
    await pipeline(body, createWriteStream(tmp));
  } catch (e) {
    await rm(tmp, { force: true });
    throw e;
  }
  await rename(tmp, dest);
  const out: DownloadResult = { path: dest, sha256: hash.digest("hex"), bytes };
  const etag = res.headers.get("etag");
  const lm = res.headers.get("last-modified");
  if (etag) out.etag = etag;
  if (lm) out.last_modified = lm;
  return out;
}

export async function fetchText(url: string): Promise<string> {
  configureProxy();
  const res = await fetch(url, { headers: { "user-agent": USER_AGENT } });
  if (!res.ok) throw new Error(`GET ${url} → HTTP ${res.status}`);
  return res.text();
}

export async function head(url: string): Promise<{ status: number; etag: string | null; last_modified: string | null; bytes: number | null }> {
  configureProxy();
  const res = await fetch(url, { method: "HEAD", headers: { "user-agent": USER_AGENT, "cache-control": "no-cache" } });
  const len = res.headers.get("content-length");
  return {
    status: res.status,
    etag: res.headers.get("etag"),
    last_modified: res.headers.get("last-modified"),
    bytes: len ? Number(len) : null,
  };
}
