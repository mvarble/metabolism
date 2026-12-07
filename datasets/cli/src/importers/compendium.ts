/**
 * 2024 Adult Compendium of Physical Activities → exercise_type (SPEC §6.5).
 *
 * The Compendium asks users not to alter MET values and to cite it. Rather than
 * committing a copy, we fetch the per-heading pages at import time, parse the
 * tables, and pin a sha256 of the parsed rows so upstream edits are noticed.
 */
import { createHash } from "node:crypto";
import type pg from "pg";
import { fetchText } from "../http.js";
import type { Manifest } from "../manifest.js";

export interface CompendiumRow {
  code: string;
  major_heading: string;
  met: string;
  name: string;
}

function decodeEntities(s: string): string {
  return s
    .replace(/&#(\d+);/g, (_, d: string) => String.fromCodePoint(Number(d)))
    .replace(/&#x([0-9a-f]+);/gi, (_, h: string) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#039;|&apos;/g, "'");
}

function text(html: string): string {
  return decodeEntities(html.replace(/<[^>]+>/g, "")).replace(/\s+/g, " ").trim();
}

/** Parse one heading page: rows of (5-digit code, MET, description). */
export function parseCompendiumPage(html: string): CompendiumRow[] {
  const title = /<title>(.*?)<\/title>/s.exec(html);
  const heading = title ? text(title[1]!).split(/\s+[–-]\s+/)[0]!.trim() : "Unknown";
  const rows: CompendiumRow[] = [];
  for (const tr of html.matchAll(/<tr[^>]*>(.*?)<\/tr>/gs)) {
    const cells = [...tr[1]!.matchAll(/<td[^>]*>(.*?)<\/td>/gs)].map((m) => text(m[1]!));
    if (cells.length < 3) continue;
    const [code, met, name] = cells as [string, string, string];
    if (!/^\d{5}$/.test(code)) continue;
    if (!/^\d+(\.\d+)?$/.test(met)) continue;
    rows.push({ code, major_heading: heading, met, name });
  }
  return rows;
}

export function rowsDigest(rows: CompendiumRow[]): string {
  const canonical = [...rows]
    .sort((a, b) => a.code.localeCompare(b.code))
    .map((r) => [r.code, r.major_heading, r.met, r.name].join("\t"))
    .join("\n");
  return createHash("sha256").update(canonical).digest("hex");
}

export async function fetchCompendium(m: Manifest, log: (s: string) => void = () => {}): Promise<CompendiumRow[]> {
  if (!m.urls?.length) throw new Error(`${m.name} lists no urls`);
  const all: CompendiumRow[] = [];
  for (const url of m.urls) {
    const rows = parseCompendiumPage(await fetchText(url));
    log(`${url}: ${rows.length} activities`);
    if (rows.length === 0) throw new Error(`${url}: no activity rows parsed (page layout changed?)`);
    all.push(...rows);
  }
  // A code appearing on two pages keeps its first occurrence.
  const seen = new Set<string>();
  return all.filter((r) => (seen.has(r.code) ? false : (seen.add(r.code), true)));
}

export interface CompendiumStats {
  [k: string]: unknown;
  rows: number;
  inserted: number;
  unchanged: number;
  superseded: number;
}

export async function importCompendium(
  client: pg.ClientBase,
  m: Manifest,
  rows: CompendiumRow[],
  opts: { importerGit: string; acceptChanges?: boolean },
): Promise<CompendiumStats> {
  const digest = rowsDigest(rows);
  if (digest !== m.sha256 && !opts.acceptChanges) {
    throw new Error(
      `${m.name}: parsed rows hash ${digest} ≠ pinned ${m.sha256}. The Compendium pages changed; ` +
        `review and re-pin (datasets pin-compendium) or pass --accept-upstream-change.`,
    );
  }
  if (m.expected_rows && rows.length !== m.expected_rows && !opts.acceptChanges) {
    throw new Error(`${m.name}: parsed ${rows.length} rows, expected ${m.expected_rows}`);
  }
  await client.query("BEGIN");
  try {
    const rel = await client.query<{ id: string }>(
      `INSERT INTO dataset_release (source_id, name, released_on, manifest, sha256, importer_git, stats)
       VALUES ('compendium', $1, $2, $3, $4, $5, '{}') RETURNING id`,
      [m.name, m.released_on ?? null, JSON.stringify(m), digest, opts.importerGit],
    );
    const releaseId = rel.rows[0]!.id;
    const { rows: live } = await client.query<{ id: string; code: string; met: string; name: string; major_heading: string }>(
      `SELECT id, code, met::text AS met, name, major_heading FROM exercise_type WHERE source_id = 'compendium' AND is_current`,
    );
    const liveByCode = new Map(live.map((l) => [l.code, l]));
    const stats: CompendiumStats = { rows: rows.length, inserted: 0, unchanged: 0, superseded: 0 };
    const ins = { code: [] as string[], heading: [] as string[], name: [] as string[], met: [] as string[] };
    const retire: string[] = [];
    for (const r of rows) {
      const l = liveByCode.get(r.code);
      if (l && Number(l.met) === Number(r.met) && l.name === r.name && l.major_heading === r.major_heading) {
        stats.unchanged++;
        continue;
      }
      if (l) {
        retire.push(l.id);
        stats.superseded++;
      } else stats.inserted++;
      ins.code.push(r.code);
      ins.heading.push(r.major_heading);
      ins.name.push(r.name);
      ins.met.push(r.met);
    }
    if (retire.length) await client.query(`UPDATE exercise_type SET is_current = false WHERE id = ANY($1)`, [retire]);
    await client.query(
      `INSERT INTO exercise_type (source_id, release_id, code, major_heading, name, met)
       SELECT 'compendium', $5, * FROM unnest($1::text[], $2::text[], $3::text[], $4::numeric[])`,
      [ins.code, ins.heading, ins.name, ins.met, releaseId],
    );
    await client.query(`UPDATE dataset_release SET stats = $2 WHERE id = $1`, [releaseId, JSON.stringify(stats)]);
    await client.query("COMMIT");
    return stats;
  } catch (e) {
    await client.query("ROLLBACK");
    throw e;
  }
}
