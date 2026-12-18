// 2024 Adult Compendium of Physical Activities → exercise_type (SPEC §6.5).
// MET values are stored unaltered (the Compendium's terms). The tables are
// fetched from pacompendium.com at import time and cached locally; nothing
// from the Compendium is committed to the repository (SPEC §19.7).
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { Db } from '@metabolism/db';
import { uuidv7 } from '@metabolism/db';
import { cacheDir, type CompendiumManifest } from './manifest.js';

export interface Activity {
  code: string;
  met: number;
  heading: string;
  name: string;
}

const decode = (s: string) =>
  s
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#8217;|&#039;|&#39;/g, "'")
    .replace(/&#8211;/g, '–')
    .replace(/&#8220;|&#8221;/g, '"')
    .replace(/&#(\d+);/g, (_m, d) => String.fromCharCode(Number(d)))
    .replace(/\s+/g, ' ')
    .trim();

/** Parse the activity table rows (code, MET, description) out of one heading page. */
export function parseCompendiumPage(html: string, heading: string): Activity[] {
  const out: Activity[] = [];
  for (const row of html.matchAll(/<tr[^>]*>([\s\S]*?)<\/tr>/g)) {
    const cells = [...row[1]!.matchAll(/<t[dh][^>]*>([\s\S]*?)<\/t[dh]>/g)].map((c) => decode(c[1]!));
    if (cells.length < 3) continue;
    const [code, met, name] = cells as [string, string, string];
    if (!/^\d{5}$/.test(code)) continue;
    const m = Number(met);
    if (!Number.isFinite(m) || m <= 0) continue;
    out.push({ code, met: m, heading, name });
  }
  return out;
}

export function rowsSha(rows: Activity[]): string {
  const text = [...rows].sort((a, b) => a.code.localeCompare(b.code)).map((r) => `${r.code}|${r.met}|${r.heading}|${r.name}`).join('\n');
  return createHash('sha256').update(text).digest('hex');
}

export async function fetchCompendium(m: CompendiumManifest, log: (s: string) => void = () => {}): Promise<Activity[]> {
  const dir = path.join(cacheDir(), m.name);
  await mkdir(dir, { recursive: true });
  const rows: Activity[] = [];
  for (const p of m.pages) {
    const file = path.join(dir, `${p.url.replace(/\/+$/, '').split('/').pop()}.html`);
    let html: string;
    if (existsSync(file)) html = await readFile(file, 'utf8');
    else {
      log(`fetching ${p.url}`);
      const res = await fetch(p.url, { headers: { 'user-agent': 'metabolism-datasets/0.1 (self-hosted activity log)' } });
      if (!res.ok) throw new Error(`${p.url}: HTTP ${res.status}`);
      html = await res.text();
      await writeFile(file, html);
    }
    const got = parseCompendiumPage(html, p.heading);
    if (!got.length) throw new Error(`${p.url}: no activity rows found (page layout changed?)`);
    rows.push(...got);
  }
  // A code can appear on two heading pages; keep the first.
  const seen = new Set<string>();
  return rows.filter((r) => (seen.has(r.code) ? false : (seen.add(r.code), true)));
}

export function verifyCompendium(m: CompendiumManifest, rows: Activity[]): void {
  const sha = rowsSha(rows);
  if (m.rows_sha256 && sha !== m.rows_sha256) {
    throw new Error(`${m.name}: parsed rows sha256 ${sha} ≠ pinned ${m.rows_sha256} (${rows.length} rows vs ${m.rows}). Upstream changed; re-pin after review.`);
  }
}

export async function publishCompendium(db: Db, m: CompendiumManifest, rows: Activity[], importerGit: string) {
  return db.transaction().execute(async (tx) => {
    if (await tx.selectFrom('dataset_release').select('id').where('name', '=', m.name).executeTakeFirst()) {
      return { noop: true, inserted: 0, unchanged: 0, superseded: 0, withdrawn: 0 };
    }
    const releaseId = uuidv7();
    await tx
      .insertInto('dataset_release')
      .values({ id: releaseId, source_id: 'compendium', name: m.name, released_on: m.released_on ?? null, manifest: JSON.stringify(m), sha256: rowsSha(rows), importer_git: importerGit, stats: JSON.stringify({ activities: rows.length }) })
      .execute();
    const existing = await tx.selectFrom('exercise_type').select(['id', 'code', 'met', 'name', 'major_heading']).where('source_id', '=', 'compendium').where('is_current', '=', true).execute();
    const byCode = new Map(existing.map((e) => [e.code!, e]));
    let unchanged = 0;
    let superseded = 0;
    const insert: { id: string; source_id: string; release_id: string; code: string; major_heading: string; name: string; met: number }[] = [];
    const retire: string[] = [];
    for (const r of rows) {
      const old = byCode.get(r.code);
      byCode.delete(r.code);
      if (old && Number(old.met) === r.met && old.name === r.name && old.major_heading === r.heading) {
        unchanged++;
        continue;
      }
      if (old) {
        retire.push(old.id);
        superseded++;
      }
      insert.push({ id: uuidv7(), source_id: 'compendium', release_id: releaseId, code: r.code, major_heading: r.heading, name: r.name, met: r.met });
    }
    const withdrawn = [...byCode.values()].map((e) => e.id);
    if (retire.length + withdrawn.length) await tx.updateTable('exercise_type').set({ is_current: false }).where('id', 'in', [...retire, ...withdrawn]).execute();
    for (let i = 0; i < insert.length; i += 500) await tx.insertInto('exercise_type').values(insert.slice(i, i + 500)).execute();
    return { noop: false, inserted: insert.length, unchanged, superseded, withdrawn: withdrawn.length };
  });
}
