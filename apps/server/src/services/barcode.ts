// §8.3 barcode lookup: local GTIN alias → FDC API (Branded) → Open Food Facts,
// cached permanently as a food row with provenance. Outbound requests carry
// only the barcode, never user identifiers (§13).
import type { Db } from '@metabolism/db';
import { uuidv7 } from '@metabolism/db';
import { normalizeGtin } from '@metabolism/nutrition';
import type { Config } from '../config.js';
import { badRequest } from '../errors.js';
import { nutrients as catalog } from './catalog.js';
import { foodByAlias } from './foods.js';

interface MappedFood {
  name: string;
  brand: string | null;
  category: string | null;
  basis: 'mass' | 'volume';
  flags: string[];
  serving_g: number | null;
  serving_ml: number | null;
  serving_label: string | null;
  nutrients: { nutrient_id: number; value: number; source_key: string }[];
  aliases: { kind: string; value: string; is_primary: boolean }[];
  source: 'fdc' | 'off';
}

/** Token bucket below the observed FDC hourly limit (research §4). */
class Bucket {
  private tokens: number;
  private last = Date.now();
  constructor(private readonly perHour: number) {
    this.tokens = perHour;
  }
  take(): boolean {
    const now = Date.now();
    this.tokens = Math.min(this.perHour, this.tokens + ((now - this.last) / 3600_000) * this.perHour);
    this.last = now;
    if (this.tokens < 1) return false;
    this.tokens -= 1;
    return true;
  }
}
const fdcBucket = new Bucket(900);
const offBucket = new Bucket(600);

function basisFromUnit(u: string | null | undefined): { basis: 'mass' | 'volume'; suspect: boolean } {
  const s = (u ?? '').trim().toLowerCase();
  if (['ml', 'mlt', 'l', 'cl', 'fl oz'].includes(s)) return { basis: 'volume', suspect: false };
  if (['g', 'grm', 'gm', 'kg'].includes(s)) return { basis: 'mass', suspect: false };
  return { basis: 'mass', suspect: true };
}

async function lookupFdc(db: Db, cfg: Config, gtin: string): Promise<MappedFood | null> {
  if (!cfg.fdcApiKey || cfg.offline || !fdcBucket.take()) return null;
  const res = await fetch(`https://api.nal.usda.gov/fdc/v1/foods/search?api_key=${encodeURIComponent(cfg.fdcApiKey)}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ query: gtin.replace(/^0+/, ''), dataType: ['Branded'], pageSize: 10 }),
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) return null;
  const body = (await res.json()) as { foods?: Record<string, unknown>[] };
  const hit = body.foods?.find((f) => normalizeGtin(String(f.gtinUpc ?? '')) === gtin);
  if (!hit) return null;
  const map = await db.selectFrom('nutrient_source_map').select(['nutrient_id', 'source_key', 'priority']).where('source_id', '=', 'fdc').where('key_kind', '=', 'fdc_id').execute();
  const byKey = new Map(map.map((m) => [m.source_key, m]));
  const best = new Map<number, { value: number; priority: number; key: string }>();
  for (const n of (hit.foodNutrients as { nutrientId?: number; value?: number }[] | undefined) ?? []) {
    const m = byKey.get(String(n.nutrientId));
    if (!m || n.value == null) continue;
    const cur = best.get(m.nutrient_id);
    if (!cur || m.priority < cur.priority) best.set(m.nutrient_id, { value: n.value, priority: m.priority, key: String(n.nutrientId) });
  }
  const { basis, suspect } = basisFromUnit(hit.servingSizeUnit as string);
  const size = typeof hit.servingSize === 'number' ? hit.servingSize : null;
  return {
    name: String(hit.description ?? 'Unknown product'),
    brand: (hit.brandName as string) ?? (hit.brandOwner as string) ?? null,
    category: (hit.foodCategory as string) ?? null,
    basis,
    flags: suspect ? ['suspect_unit'] : [],
    serving_g: !suspect && basis === 'mass' ? size : null,
    serving_ml: !suspect && basis === 'volume' ? size : null,
    serving_label: (hit.householdServingFullText as string) ?? null,
    nutrients: [...best.entries()].map(([id, v]) => ({ nutrient_id: id, value: v.value, source_key: v.key })),
    aliases: [
      { kind: 'gtin14', value: gtin, is_primary: true },
      { kind: 'fdc_id', value: String(hit.fdcId), is_primary: false },
    ],
    source: 'fdc',
  };
}

async function lookupOff(db: Db, cfg: Config, gtin: string): Promise<MappedFood | null> {
  if (cfg.offline || !offBucket.take()) return null;
  const code = gtin.replace(/^0+/, '').padStart(gtin.replace(/^0+/, '').length <= 12 ? 12 : 13, '0');
  const fields = 'code,product_name,brands,categories,nutriments,serving_size,serving_quantity,serving_quantity_unit,product_quantity_unit,nutrition_data_per';
  const res = await fetch(`https://world.openfoodfacts.org/api/v2/product/${code}.json?fields=${fields}`, {
    headers: { 'user-agent': cfg.offUserAgent },
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) return null;
  const body = (await res.json()) as { status?: number; product?: Record<string, unknown> };
  const p = body.product;
  if (body.status !== 1 || !p) return null;
  const nm = (p.nutriments ?? {}) as Record<string, unknown>;
  const map = await db.selectFrom('nutrient_source_map').select(['nutrient_id', 'source_key', 'factor']).where('source_id', '=', 'off').execute();
  const nutrients: MappedFood['nutrients'] = [];
  for (const m of map) {
    const v = nm[`${m.source_key}_100g`];
    const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' ? Number(v) : NaN;
    if (Number.isFinite(n)) nutrients.push({ nutrient_id: m.nutrient_id, value: Math.round(n * Number(m.factor) * 1e6) / 1e6, source_key: m.source_key });
  }
  // OFF's *_100g means per 100 g OR per 100 mL (research): decide from quantity units.
  const unit = (p.serving_quantity_unit as string) || (p.product_quantity_unit as string) || 'g';
  const { basis } = basisFromUnit(unit);
  const sq = Number(p.serving_quantity);
  return {
    name: String(p.product_name || 'Unknown product'),
    brand: (p.brands as string)?.split(',')[0]?.trim() || null,
    category: (p.categories as string)?.split(',').pop()?.trim() || null,
    basis,
    flags: [],
    serving_g: basis === 'mass' && sq > 0 ? sq : null,
    serving_ml: basis === 'volume' && sq > 0 ? sq : null,
    serving_label: (p.serving_size as string) || null,
    nutrients,
    aliases: [
      { kind: 'gtin14', value: gtin, is_primary: true },
      { kind: 'off_code', value: String(p.code ?? code), is_primary: false },
    ],
    source: 'off',
  };
}

async function cacheFood(db: Db, f: MappedFood): Promise<string> {
  const id = uuidv7();
  const cat = await catalog(db);
  const energy = f.nutrients.find((n) => n.nutrient_id === cat.byCode.get('energy')!.id)?.value ?? null;
  await db.transaction().execute(async (tx) => {
    await tx
      .insertInto('food')
      .values({
        id, kind: 'branded', name: f.name, brand: f.brand, category: f.category, source_id: f.source, source_quality: f.source === 'fdc' ? 4 : 5,
        reported_basis: f.basis, flags: f.flags,
        energy_kcal_per_100g: f.basis === 'mass' ? energy : null,
        energy_kcal_per_100ml: f.basis === 'volume' ? energy : null,
        energy_method: energy != null ? 'reported' : null,
        default_serving_g: f.serving_g, default_serving_ml: f.serving_ml, serving_label: f.serving_label,
      })
      .execute();
    if (f.nutrients.length) {
      await tx
        .insertInto('food_nutrient')
        .values(f.nutrients.map((n) => ({ food_id: id, nutrient_id: n.nutrient_id, per_100g: f.basis === 'mass' ? n.value : null, per_100ml: f.basis === 'volume' ? n.value : null, source_key: n.source_key })))
        .execute();
    }
    await tx.insertInto('food_alias').values(f.aliases.map((a) => ({ food_id: id, ...a }))).onConflict((oc) => oc.doNothing()).execute();
    if (f.serving_g || f.serving_ml) {
      await tx
        .insertInto('food_portion')
        .values({ id: uuidv7(), food_id: id, label: f.serving_label ? `1 serving (${f.serving_label})` : '1 serving', amount: 1, unit: null, gram_weight: f.serving_g, volume_ml: f.serving_ml, sort_order: 0 })
        .execute();
    }
  });
  return id;
}

export type BarcodeResult = { found: true; food_id: string; source: string; cached: boolean } | { found: false };

export async function lookupBarcode(db: Db, cfg: Config, raw: string): Promise<BarcodeResult> {
  const gtin = normalizeGtin(raw);
  if (!gtin) throw badRequest('not a valid GTIN/UPC/EAN (check digit or length)');
  const local = await foodByAlias(db, 'gtin14', gtin);
  if (local) return { found: true, food_id: local.id, source: 'local', cached: true };
  for (const fn of [lookupFdc, lookupOff]) {
    try {
      const mapped = await fn(db, cfg, gtin);
      if (mapped) return { found: true, food_id: await cacheFood(db, mapped), source: mapped.source, cached: false };
    } catch {
      // Upstream failure: fall through to the next source.
    }
  }
  return { found: false };
}
