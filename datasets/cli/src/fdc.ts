// FDC Foundation / SR Legacy / FNDDS import (SPEC §6.4, research usda-fdc.md).
//
// "stage" parses and validates the archive in memory (these three releases
// are small: SR Legacy is the largest at ~650k nutrient rows); "publish" is a
// single transaction, so a failure leaves the live catalogue untouched.
import { createHash } from 'node:crypto';
import { sql } from 'kysely';
import type { Db, Food } from '@metabolism/db';
import type { Insertable } from 'kysely';
import { loadNutrientRows, uuidv7 } from '@metabolism/db';
import { normalizeUnit, parseQuantityText, UNITS } from '@metabolism/nutrition';
import type { ArchiveManifest } from './manifest.js';
import { csvRows } from './zip.js';

type Kind = 'foundation' | 'sr_legacy' | 'fndds';

const KIND_CONF: Record<Kind, { dataType: string; idFile: string; foodKind: 'generic' | 'survey'; quality: number; keyKind: 'fdc_id' | 'fdc_nbr' }> = {
  foundation: { dataType: 'foundation_food', idFile: 'foundation_food.csv', foodKind: 'generic', quality: 1, keyKind: 'fdc_id' },
  sr_legacy: { dataType: 'sr_legacy_food', idFile: 'sr_legacy_food.csv', foodKind: 'generic', quality: 2, keyKind: 'fdc_id' },
  fndds: { dataType: 'survey_fndds_food', idFile: 'survey_fndds_food.csv', foodKind: 'survey', quality: 3, keyKind: 'fdc_nbr' },
};

export interface NutrientValue {
  nutrient_id: number;
  per_100g: number;
  source_key: string;
  derivation: string | null;
  data_points: number | null;
}

export interface PortionRecord {
  label: string;
  amount: number;
  unit: string | null;
  gram_weight: number | null;
  volume_ml: number | null;
  sort_order: number;
  source_key: string;
}

export interface FoodRecord {
  group_key: string;
  fdc_ids: string[];
  name: string;
  category: string | null;
  kind: 'generic' | 'survey';
  source_quality: number;
  density_g_per_ml: number | null;
  density_source: string | null;
  energy_kcal_per_100g: number | null;
  energy_method: string | null;
  nutrients: NutrientValue[];
  portions: PortionRecord[];
  aliases: { kind: string; value: string; is_primary: boolean }[];
  content_hash: string;
}

export interface StageResult {
  records: FoodRecord[];
  stats: Record<string, unknown>;
}

const num = (s: string | undefined): number | null => {
  if (s == null || s.trim() === '') return null;
  const n = Number(s);
  return Number.isFinite(n) ? n : null;
};

const ENERGY_METHOD: Record<string, string> = {
  '2048': 'atwater_specific', '958': 'atwater_specific',
  '1008': 'reported', '208': 'reported',
  '2047': 'atwater_general', '957': 'atwater_general',
};

/** Unit from free text such as "cup, chopped", "1 fl oz (no ice)", "tbsp". */
export function unitFromText(text: string): string | null {
  const t = text.trim().toLowerCase();
  if (!t) return null;
  const head = t.split(/[,(]/)[0]!.trim();
  const words = head.split(/\s+/);
  const tries = [head, words.slice(0, 2).join(' '), words[0] ?? ''];
  for (const c of tries) {
    const u = normalizeUnit(c) ?? normalizeUnit(c.replace(/s$/, ''));
    if (u) return u;
  }
  const w = words[0] ?? '';
  return /^[a-z]+$/.test(w) && w.length > 1 ? w.replace(/(?<=[^s])s$/, '') : null;
}

export function parsePortion(kind: Kind, r: Record<string, string>, measureUnits: Map<string, string>, i: number): PortionRecord | null {
  let amount = num(r.amount) ?? 1;
  let gram = num(r.gram_weight);
  if (gram != null && gram <= 0) gram = null; // FNDDS "Quantity not specified" 0 g → NULL
  const mu = measureUnits.get(r.measure_unit_id ?? '') ?? 'undetermined';
  const desc = (r.portion_description ?? '').trim();
  const mod = (r.modifier ?? '').trim();
  let unit: string | null;
  let label: string;
  const fmt = (n: number) => String(Math.round(n * 1000) / 1000);
  if (mu !== 'undetermined' && mu !== 'RACC') {
    unit = unitFromText(mu);
    label = [`${fmt(amount)} ${mu}`, kind === 'fndds' ? '' : mod].filter(Boolean).join(', ') + (desc ? ` (${desc})` : '');
  } else if (kind === 'fndds') {
    // Unit and amount live in portion_description ("1 cup", "1 fl oz (no ice)"); modifier is a food code.
    label = desc || 'portion';
    const pq = parseQuantityText(desc.split(/[(,]/)[0]!);
    if (pq) {
      amount = pq.amount;
      unit = pq.unit ?? (pq.word ? unitFromText(pq.word) : null);
    } else unit = null;
  } else {
    const text = mod || desc;
    unit = unitFromText(text);
    label = text ? `${fmt(amount)} ${text}` : `${fmt(amount)} portion`;
    if (mu === 'RACC') label = `${label} (RACC)`;
  }
  const def = unit ? UNITS[unit] : undefined;
  const volume = def?.kind === 'volume' ? Math.round(amount * def.factor * 10000) / 10000 : null;
  if (unit === 'serving') unit = null;
  if (gram == null && volume == null && /not specified/i.test(label)) return null;
  return { label, amount, unit: def ? def.code : unit, gram_weight: gram, volume_ml: volume, sort_order: num(r.seq_num) ?? i, source_key: r.id ?? '' };
}

function median(xs: number[]): number | null {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
}

export async function stageFdc(m: ArchiveManifest, file: string, log: (s: string) => void = () => {}): Promise<StageResult> {
  const kind = m.kind as Kind;
  const conf = KIND_CONF[kind];
  if (!conf) throw new Error(`unsupported FDC kind ${m.kind}`);

  // Canonical nutrient map: source key → {nutrient id, priority}.
  const canon = await loadNutrientRows();
  const keyMap = new Map<string, { id: number; priority: number; code: string }>();
  canon.forEach((r, i) => {
    const keys = (conf.keyKind === 'fdc_id' ? r.fdc_ids : r.fdc_nbrs).split('|').filter(Boolean);
    keys.forEach((k, p) => keyMap.set(k, { id: i + 1, priority: p + 1, code: r.code }));
  });
  const idOf = (code: string) => canon.findIndex((r) => r.code === code) + 1;
  const ENERGY = idOf('energy');
  const P = idOf('protein');
  const F = idOf('fat');
  const C = idOf('carb');
  const A = idOf('alcohol');
  const SG_KEY = conf.keyKind === 'fdc_id' ? '1024' : '227';

  // Upstream nutrient table (to check the join, research §3.1).
  const upstreamIds = new Set<string>();
  const upstreamNbrs = new Set<string>();
  for await (const r of csvRows(file, 'nutrient.csv')) {
    upstreamIds.add(r.id!);
    if (r.nutrient_nbr) upstreamNbrs.add(String(Number(r.nutrient_nbr)));
  }

  // Categories.
  const categories = new Map<string, string>();
  if (kind === 'fndds') {
    for await (const r of csvRows(file, 'wweia_food_category.csv')) categories.set(r.wweia_food_category!, r.wweia_food_category_description!);
  } else {
    for await (const r of csvRows(file, 'food_category.csv')) categories.set(r.id!, r.description!);
  }

  // Identity file: NDB number or FNDDS food code.
  const ident = new Map<string, { key: string; category?: string }>();
  for await (const r of csvRows(file, conf.idFile)) {
    if (kind === 'fndds') ident.set(r.fdc_id!, { key: r.food_code!, category: r.wweia_category_number });
    else if (r.NDB_number) ident.set(r.fdc_id!, { key: r.NDB_number });
  }

  // Foods, filtered on data_type (research §3.5), grouped into versions (§3.6).
  interface Raw { fdc_id: string; name: string; category: string | null; pub: string; groupKey: string; aliasKind: string | null; aliasValue: string | null }
  const groups = new Map<string, Raw[]>();
  let skippedTypes = 0;
  const foodRows: Record<string, string>[] = [];
  for await (const r of csvRows(file, 'food.csv')) {
    if (r.data_type !== conf.dataType) skippedTypes++;
    else foodRows.push(r);
  }
  // Superseded versions often lack an identity row; give them the identity of
  // a same-named sibling that has one (research §3.6).
  const descIdent = new Map<string, { key: string; category?: string }>();
  for (const r of foodRows) {
    const id = ident.get(r.fdc_id!);
    if (id) descIdent.set(r.description!.trim().toLowerCase(), id);
  }
  for (const r of foodRows) {
    const id = ident.get(r.fdc_id!) ?? descIdent.get(r.description!.trim().toLowerCase());
    const aliasKind = kind === 'fndds' ? 'fndds_code' : id ? 'ndb_number' : null;
    const gk = id ? `fdc:${kind}:${aliasKind}:${id.key}` : `fdc:${kind}:desc:${r.description!.trim().toLowerCase()}`;
    const catId = kind === 'fndds' ? id?.category : r.food_category_id;
    const raw: Raw = { fdc_id: r.fdc_id!, name: r.description!.trim(), category: catId ? categories.get(catId) ?? null : null, pub: r.publication_date ?? '', groupKey: gk, aliasKind, aliasValue: id?.key ?? null };
    const g = groups.get(gk);
    if (g) g.push(raw);
    else groups.set(gk, [raw]);
  }
  const winners = new Map<string, Raw>(); // fdc_id → winning raw
  for (const g of groups.values()) {
    g.sort((a, b) => (a.pub === b.pub ? Number(b.fdc_id) - Number(a.fdc_id) : a.pub < b.pub ? 1 : -1));
    winners.set(g[0]!.fdc_id, g[0]!);
  }
  log(`${m.name}: ${winners.size} foods (${groups.size} groups; skipped ${skippedTypes} non-${conf.dataType} rows)`);

  // Nutrients: pick the best-priority source key per canonical nutrient.
  const best = new Map<string, Map<number, NutrientValue & { priority: number }>>();
  const sg = new Map<string, number>();
  let rowsForFoods = 0;
  let rowsJoinable = 0;
  let blanks = 0;
  for await (const r of csvRows(file, 'food_nutrient.csv')) {
    const fid = r.fdc_id!;
    if (!winners.has(fid)) continue;
    rowsForFoods++;
    const key = conf.keyKind === 'fdc_nbr' ? String(Number(r.nutrient_id)) : r.nutrient_id!;
    if (conf.keyKind === 'fdc_nbr' ? upstreamNbrs.has(key) : upstreamIds.has(key)) rowsJoinable++;
    const amount = num(r.amount);
    if (amount == null) {
      blanks++;
      continue;
    }
    if (key === SG_KEY && amount > 0) sg.set(fid, amount);
    const map = keyMap.get(key);
    if (!map) continue;
    let fm = best.get(fid);
    if (!fm) best.set(fid, (fm = new Map()));
    const cur = fm.get(map.id);
    if (!cur || map.priority < cur.priority) {
      fm.set(map.id, { nutrient_id: map.id, per_100g: amount, source_key: key, derivation: r.derivation_id || null, data_points: num(r.data_points), priority: map.priority });
    }
  }
  const joinRate = rowsForFoods ? rowsJoinable / rowsForFoods : 0;
  if (joinRate < 0.95) {
    throw new Error(`${m.name}: only ${(joinRate * 100).toFixed(1)}% of food_nutrient rows join the nutrient table (need >95%); wrong join key?`);
  }

  // Per-food Atwater factors for the energy fallback (Foundation, SR).
  const calFactors = new Map<string, { p: number; f: number; c: number }>();
  if (kind !== 'fndds') {
    const convToFood = new Map<string, string>();
    for await (const r of csvRows(file, 'food_nutrient_conversion_factor.csv')) convToFood.set(r.id!, r.fdc_id!);
    for await (const r of csvRows(file, 'food_calorie_conversion_factor.csv')) {
      const fid = convToFood.get(r.food_nutrient_conversion_factor_id!);
      const p = num(r.protein_value);
      const f = num(r.fat_value);
      const c = num(r.carbohydrate_value);
      if (fid && p != null && f != null && c != null) calFactors.set(fid, { p, f, c });
    }
  }

  // Portions.
  const measureUnits = new Map<string, string>();
  for await (const r of csvRows(file, 'measure_unit.csv')) measureUnits.set(r.id!, r.name!);
  const portions = new Map<string, PortionRecord[]>();
  let pi = 0;
  for await (const r of csvRows(file, 'food_portion.csv')) {
    if (!winners.has(r.fdc_id!)) continue;
    const p = parsePortion(kind, r, measureUnits, pi++);
    if (!p) continue;
    const list = portions.get(r.fdc_id!);
    if (list) list.push(p);
    else portions.set(r.fdc_id!, [p]);
  }

  // Assemble records.
  const records: FoodRecord[] = [];
  const methodCounts: Record<string, number> = {};
  let withDensity = 0;
  let withEnergy = 0;
  for (const [fid, raw] of winners) {
    const fm = best.get(fid) ?? new Map<number, NutrientValue & { priority: number }>();
    const nutrients: NutrientValue[] = [...fm.values()].map(({ priority: _p, ...n }) => n);
    let energy = fm.get(ENERGY)?.per_100g ?? null;
    let method = fm.get(ENERGY) ? ENERGY_METHOD[fm.get(ENERGY)!.source_key] ?? 'reported' : null;
    if (energy == null) {
      const p = fm.get(P)?.per_100g;
      const f = fm.get(F)?.per_100g;
      const c = fm.get(C)?.per_100g;
      if (p != null && f != null && c != null) {
        const cf = calFactors.get(fid);
        if (cf) {
          energy = p * cf.p + f * cf.f + c * cf.c;
          method = 'atwater_specific';
        } else {
          energy = 4 * p + 9 * f + 4 * c + 7 * (fm.get(A)?.per_100g ?? 0);
          method = 'computed_4_9_4';
        }
        energy = Math.round(energy * 1000) / 1000;
        nutrients.push({ nutrient_id: ENERGY, per_100g: energy, source_key: 'computed', derivation: 'computed', data_points: null });
      }
    }
    if (energy != null) withEnergy++;
    if (method) methodCounts[method] = (methodCounts[method] ?? 0) + 1;

    const ps = (portions.get(fid) ?? []).sort((a, b) => a.sort_order - b.sort_order).map((p, i) => ({ ...p, sort_order: i }));
    let density: number | null = null;
    let densitySource: string | null = null;
    if (sg.has(fid)) {
      density = sg.get(fid)!;
      densitySource = 'fdc_specific_gravity';
    } else {
      const ratios = ps.filter((p) => p.gram_weight != null && p.volume_ml != null && p.volume_ml > 0).map((p) => p.gram_weight! / p.volume_ml!);
      const md = median(ratios.filter((x) => x > 0.05 && x < 3));
      if (md != null) {
        density = Math.round(md * 100000) / 100000;
        densitySource = 'fdc_portion';
      }
    }
    if (density != null) withDensity++;

    const group = groups.get(raw.groupKey)!;
    const aliases = group.map((g, i) => ({ kind: 'fdc_id', value: g.fdc_id, is_primary: i === 0 }));
    if (raw.aliasKind && raw.aliasValue) aliases.push({ kind: raw.aliasKind, value: raw.aliasValue, is_primary: false });

    nutrients.sort((a, b) => a.nutrient_id - b.nutrient_id);
    const content = JSON.stringify({ n: raw.name, c: raw.category, d: density, e: [energy, method], nu: nutrients.map((x) => [x.nutrient_id, x.per_100g, x.source_key]), p: ps.map((p) => [p.label, p.gram_weight, p.volume_ml]) });
    records.push({
      group_key: raw.groupKey,
      fdc_ids: group.map((g) => g.fdc_id),
      name: raw.name,
      category: raw.category,
      kind: conf.foodKind,
      source_quality: conf.quality,
      density_g_per_ml: density,
      density_source: densitySource,
      energy_kcal_per_100g: energy,
      energy_method: method,
      nutrients,
      portions: ps,
      aliases,
      content_hash: createHash('sha256').update(content).digest('hex').slice(0, 32),
    });
  }

  const stats = {
    foods: records.length,
    superseded_fdc_ids: [...groups.values()].reduce((a, g) => a + g.length - 1, 0),
    nutrient_rows: rowsForFoods,
    nutrient_join_rate: Math.round(joinRate * 10000) / 10000,
    blank_amounts: blanks,
    energy_coverage: records.length ? Math.round((withEnergy / records.length) * 1000) / 1000 : 0,
    energy_methods: methodCounts,
    with_density: withDensity,
    portions: records.reduce((a, r) => a + r.portions.length, 0),
  };
  return { records, stats };
}

async function chunked<T>(rows: T[], size: number, fn: (chunk: T[]) => Promise<unknown>) {
  for (let i = 0; i < rows.length; i += size) await fn(rows.slice(i, i + size));
}

export interface PublishResult {
  noop: boolean;
  inserted: number;
  unchanged: number;
  superseded: number;
  withdrawn: number;
}

export async function publishFdc(db: Db, m: ArchiveManifest, staged: StageResult, importerGit: string): Promise<PublishResult> {
  return db.transaction().execute(async (tx) => {
    const exists = await tx.selectFrom('dataset_release').select('id').where('name', '=', m.name).executeTakeFirst();
    if (exists) return { noop: true, inserted: 0, unchanged: 0, superseded: 0, withdrawn: 0 };
    const releaseId = uuidv7();
    await tx
      .insertInto('dataset_release')
      .values({ id: releaseId, source_id: 'fdc', name: m.name, released_on: m.released_on ?? null, manifest: JSON.stringify(m), sha256: m.sha256, importer_git: importerGit, stats: JSON.stringify(staged.stats) })
      .execute();

    const prefix = `fdc:${m.kind}:`;
    const existing = await tx
      .selectFrom('food')
      .select(['id', 'group_key', 'content_hash'])
      .where('is_current', '=', true)
      .where('group_key', 'like', `${prefix}%`)
      .execute();
    const byKey = new Map(existing.map((e) => [e.group_key!, e]));
    const seen = new Set<string>();

    const foods: Insertable<Food>[] = [];
    const nutrients: { food_id: string; nutrient_id: number; per_100g: number; source_key: string; derivation: string | null; data_points: number | null }[] = [];
    const portions: { id: string; food_id: string; label: string; amount: number; unit: string | null; gram_weight: number | null; volume_ml: number | null; sort_order: number; source_key: string }[] = [];
    const aliases: { food_id: string; kind: string; value: string; is_primary: boolean }[] = [];
    const retire: string[] = [];
    let unchanged = 0;
    let superseded = 0;

    for (const r of staged.records) {
      seen.add(r.group_key);
      const old = byKey.get(r.group_key);
      if (old && old.content_hash === r.content_hash) {
        unchanged++;
        for (const a of r.aliases) aliases.push({ food_id: old.id, kind: a.kind, value: a.value, is_primary: false });
        continue;
      }
      const id = uuidv7();
      if (old) {
        retire.push(old.id);
        superseded++;
      }
      foods.push({
        id, kind: r.kind, name: r.name, category: r.category, release_id: releaseId, source_id: 'fdc', source_quality: r.source_quality,
        reported_basis: 'mass', density_g_per_ml: r.density_g_per_ml, density_source: r.density_source,
        energy_kcal_per_100g: r.energy_kcal_per_100g,
        energy_kcal_per_100ml: r.energy_kcal_per_100g != null && r.density_g_per_ml != null ? Math.round(r.energy_kcal_per_100g * r.density_g_per_ml * 1000) / 1000 : null,
        energy_method: r.energy_method, supersedes_id: old?.id ?? null, group_key: r.group_key, content_hash: r.content_hash,
      });
      for (const n of r.nutrients) nutrients.push({ food_id: id, ...n });
      for (const p of r.portions) portions.push({ id: uuidv7(), food_id: id, ...p });
      for (const a of r.aliases) aliases.push({ food_id: id, ...a });
    }
    const withdrawn = existing.filter((e) => !seen.has(e.group_key!)).map((e) => e.id);

    if (retire.length || withdrawn.length) {
      await chunked([...retire, ...withdrawn], 1000, (ids) => tx.updateTable('food').set({ is_current: false }).where('id', 'in', ids).execute());
    }
    await chunked(foods, 500, (c) => tx.insertInto('food').values(c).execute());
    await chunked(nutrients, 2000, (c) => tx.insertInto('food_nutrient').values(c).execute());
    await chunked(portions, 2000, (c) => tx.insertInto('food_portion').values(c).execute());
    await chunked(aliases, 2000, (c) => tx.insertInto('food_alias').values(c).onConflict((oc) => oc.doNothing()).execute());

    const result = { noop: false, inserted: foods.length, unchanged, superseded, withdrawn: withdrawn.length };
    await tx
      .updateTable('dataset_release')
      .set({ stats: JSON.stringify({ ...staged.stats, publish: result }) })
      .where('id', '=', releaseId)
      .execute();
    await sql`ANALYZE food`.execute(tx);
    return result;
  });
}
