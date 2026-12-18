// Foods: search (§8.1), detail (§9.3), custom foods and recipes (§5.5, §7.3),
// recents (§8.2), aliases and barcode lookup (§8.3).
import { sql } from 'kysely';
import type { Db } from '@metabolism/db';
import { uuidv7 } from '@metabolism/db';
import {
  type EnteredQuantity, type FoodQuantityInfo, type NutrientDensity, type PortionLike,
  QuantityError, energyFromMacros, nutrientAmount, recipeNutrients, resolveDensity, resolveQuantity, normalizeUnit, UNITS,
} from '@metabolism/nutrition';
import { authorize, type Ctx } from '../auth.js';
import { badRequest, notFound, unprocessable } from '../errors.js';
import { nutrients as catalog } from './catalog.js';

export interface FoodForMath extends FoodQuantityInfo {
  id: string;
  name: string;
  brand: string | null;
  kind: string;
  source_id: string;
  owner_id: string | null;
  portions: PortionLike[];
  nutrients: Record<string, NutrientDensity>;
}

export function quantityProblem(e: unknown): never {
  if (e instanceof QuantityError) throw unprocessable(e.code, e.message);
  throw e;
}

/** Load foods with portions and nutrient densities keyed by nutrient code. */
export async function loadFoodsForMath(db: Db, ids: string[]): Promise<Map<string, FoodForMath>> {
  const out = new Map<string, FoodForMath>();
  if (!ids.length) return out;
  const uniq = [...new Set(ids)];
  const cat = await catalog(db);
  const foods = await db
    .selectFrom('food')
    .select(['id', 'name', 'brand', 'kind', 'source_id', 'owner_id', 'reported_basis', 'density_g_per_ml', 'default_serving_g', 'default_serving_ml'])
    .where('id', 'in', uniq)
    .execute();
  for (const f of foods) out.set(f.id, { ...f, portions: [], nutrients: {} });
  const portions = await db.selectFrom('food_portion').select(['id', 'food_id', 'label', 'amount', 'unit', 'gram_weight', 'volume_ml']).where('food_id', 'in', uniq).orderBy('sort_order').execute();
  for (const p of portions) out.get(p.food_id)?.portions.push(p);
  const fns = await db.selectFrom('food_nutrient').select(['food_id', 'nutrient_id', 'per_100g', 'per_100ml']).where('food_id', 'in', uniq).execute();
  for (const n of fns) {
    const code = cat.byId.get(n.nutrient_id)?.code;
    if (code) out.get(n.food_id)!.nutrients[code] = { per_100g: n.per_100g, per_100ml: n.per_100ml };
  }
  return out;
}

/** Foods a user may log or reference: global catalogue rows or their own. */
export function foodVisibleTo(f: { owner_id: string | null }, ownerId: string): boolean {
  return f.owner_id === null || f.owner_id === ownerId;
}

export async function assertFoodReadable(db: Db, ctx: Ctx, f: { owner_id: string | null }) {
  if (f.owner_id && f.owner_id !== ctx.actor.id) await authorize(db, ctx, f.owner_id, 'foods', 'read');
}

/** Follow supersedes links forward to the current version. */
export async function currentVersionOf(db: Db, id: string): Promise<string | null> {
  const r = await sql<{ id: string }>`
    WITH RECURSIVE chain AS (
      SELECT id, is_current, 0 AS depth FROM food WHERE id = ${id}
      UNION ALL
      SELECT f.id, f.is_current, c.depth + 1 FROM food f JOIN chain c ON f.supersedes_id = c.id WHERE c.depth < 50
    )
    SELECT id FROM chain WHERE is_current ORDER BY depth DESC LIMIT 1`.execute(db);
  return r.rows[0]?.id ?? null;
}

export async function getFoodDetail(db: Db, ctx: Ctx, id: string) {
  const f = await db
    .selectFrom('food')
    .leftJoin('dataset_release', 'dataset_release.id', 'food.release_id')
    .innerJoin('data_source', 'data_source.id', 'food.source_id')
    .selectAll('food')
    .select(['dataset_release.name as release_name', 'data_source.licence', 'data_source.attribution', 'data_source.name as source_name'])
    .where('food.id', '=', id)
    .executeTakeFirst();
  if (!f) throw notFound('food');
  await assertFoodReadable(db, ctx, f);
  const cat = await catalog(db);
  const [fns, portions, aliases, components] = await Promise.all([
    db.selectFrom('food_nutrient').selectAll().where('food_id', '=', id).execute(),
    db.selectFrom('food_portion').selectAll().where('food_id', '=', id).orderBy('sort_order').execute(),
    db.selectFrom('food_alias').selectAll().where('food_id', '=', id).execute(),
    f.kind === 'recipe'
      ? db.selectFrom('recipe_component').innerJoin('food', 'food.id', 'recipe_component.component_id').select(['recipe_component.position', 'recipe_component.component_id', 'food.name', 'recipe_component.quantity_g', 'recipe_component.quantity_ml', 'recipe_component.entered']).where('recipe_id', '=', id).orderBy('position').execute()
      : Promise.resolve([]),
  ]);
  const nutrients = fns
    .map((n) => {
      const info = cat.byId.get(n.nutrient_id)!;
      const r = resolveDensity({ per_100g: n.per_100g, per_100ml: n.per_100ml }, f.density_g_per_ml);
      return {
        code: info.code, name: info.name, unit: info.unit, is_core: info.is_core, sort_order: info.sort_order,
        per_100g: r.per_100g, per_100ml: r.per_100ml, source_key: n.source_key, derivation: n.derivation,
        ...(n.covered_fraction != null ? { covered_fraction: n.covered_fraction } : {}),
      };
    })
    .sort((a, b) => a.sort_order - b.sort_order)
    .map(({ sort_order: _s, ...n }) => n);
  const fdcId = aliases.find((a) => a.kind === 'fdc_id' && a.is_primary)?.value ?? aliases.find((a) => a.kind === 'fdc_id')?.value;
  return {
    id: f.id, name: f.name, brand: f.brand, category: f.category, kind: f.kind, owner_id: f.owner_id,
    reported_basis: f.reported_basis, density_g_per_ml: f.density_g_per_ml, density_source: f.density_source,
    energy_kcal_per_100g: f.energy_kcal_per_100g ?? (f.energy_kcal_per_100ml != null && f.density_g_per_ml ? round3(f.energy_kcal_per_100ml / f.density_g_per_ml) : null),
    energy_kcal_per_100ml: f.energy_kcal_per_100ml ?? (f.energy_kcal_per_100g != null && f.density_g_per_ml ? round3(f.energy_kcal_per_100g * f.density_g_per_ml) : null),
    energy_method: f.energy_method,
    default_serving_g: f.default_serving_g, default_serving_ml: f.default_serving_ml, serving_label: f.serving_label,
    recipe_yield_g: f.recipe_yield_g, recipe_servings: f.recipe_servings, flags: f.flags,
    is_current: f.is_current, supersedes_id: f.supersedes_id,
    superseded_by: f.is_current ? null : await currentVersionOf(db, f.id),
    nutrients,
    portions: portions.map((p) => ({ id: p.id, label: p.label, amount: p.amount, unit: p.unit, gram_weight: p.gram_weight, volume_ml: p.volume_ml })),
    aliases: aliases.map((a) => ({ kind: a.kind, value: a.value, is_primary: a.is_primary })),
    components: components.map((c) => ({ position: c.position, food_id: c.component_id, name: c.name, quantity_g: c.quantity_g, quantity_ml: c.quantity_ml, entered: c.entered })),
    provenance: { source: f.source_id, source_name: f.source_name, release: f.release_name, fdc_id: fdcId ?? null, licence: f.licence, attribution: f.attribution },
    untrusted_text: f.source_id === 'off' || f.kind === 'branded' || f.owner_id !== null,
  };
}

function round3(x: number) {
  return Math.round(x * 1000) / 1000;
}

export interface SearchParams {
  q?: string;
  kind?: string;
  source?: string;
  brand?: string;
  has_density?: boolean;
  basis?: 'mass' | 'volume';
  limit: number;
  offset: number;
  /** Owner whose custom foods and recents rank first. */
  ownerId: string;
}

/** §8.1 ranking: own foods & recents, then text relevance + trigram, then source quality and name length. */
export async function searchFoods(db: Db, p: SearchParams) {
  const words = (p.q ?? '')
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .split(/[^a-z0-9]+/)
    .filter(Boolean)
    .slice(0, 8);
  const tsq = words.map((w) => `${w}:*`).join(' & ');
  const q = words.join(' ');
  let query = db
    .selectFrom('food')
    .leftJoin(
      (eb) =>
        eb
          .selectFrom('meal_item')
          .innerJoin('meal', 'meal.id', 'meal_item.meal_id')
          .select(['meal_item.food_id', sql<number>`count(*)::int`.as('uses')])
          .where('meal.user_id', '=', p.ownerId)
          .where('meal.deleted_at', 'is', null)
          .where('meal.occurred_at', '>', sql<Date>`now() - interval '90 days'`)
          .groupBy('meal_item.food_id')
          .as('recent'),
      (j) => j.onRef('recent.food_id', '=', 'food.id'),
    )
    .select([
      'food.id', 'food.name', 'food.brand', 'food.kind', 'food.source_id', 'food.reported_basis', 'food.density_g_per_ml',
      'food.energy_kcal_per_100g', 'food.energy_kcal_per_100ml', 'food.default_serving_g', 'food.default_serving_ml', 'food.serving_label', 'food.owner_id', 'food.category',
      sql<number>`coalesce(recent.uses, 0)`.as('uses'),
    ])
    .where('food.is_current', '=', true)
    .where((eb) => eb.or([eb('food.owner_id', 'is', null), eb('food.owner_id', '=', p.ownerId)]));

  if (words.length) {
    query = query
      .where((eb) =>
        eb.or([
          sql<boolean>`food.search_tsv @@ to_tsquery('simple', ${tsq})`,
          sql<boolean>`${q} <% food.name`,
        ]),
      )
      .select(
        sql<number>`(
          (CASE WHEN food.owner_id IS NOT NULL THEN 2 ELSE 0 END)
          + least(coalesce(recent.uses, 0), 10) * 0.3
          + ts_rank(food.search_tsv, to_tsquery('simple', ${tsq})) * 4
          + word_similarity(${q}, food.name) * 2
          + (CASE WHEN lower(food.name) LIKE ${words[0] + '%'} THEN 0.5 ELSE 0 END)
          - food.source_quality * 0.15
          - length(food.name) * 0.004
        )`.as('score'),
      )
      .orderBy('score', 'desc');
  } else {
    query = query
      .where((eb) => eb.or([eb('food.owner_id', '=', p.ownerId), sql<boolean>`recent.uses > 0`]))
      .select(sql<number>`coalesce(recent.uses, 0)`.as('score'))
      .orderBy('score', 'desc');
  }
  if (p.kind) query = query.where('food.kind', '=', p.kind as never);
  if (p.source) query = query.where('food.source_id', '=', p.source);
  if (p.brand) query = query.where(sql<boolean>`food.brand ILIKE ${'%' + p.brand + '%'}`);
  if (p.has_density !== undefined) query = query.where('food.density_g_per_ml', p.has_density ? 'is not' : 'is', null);
  if (p.basis) query = query.where('food.reported_basis', '=', p.basis);
  const rows = await query.orderBy('food.name').limit(p.limit + 1).offset(p.offset).execute();
  const more = rows.length > p.limit;
  return {
    items: rows.slice(0, p.limit).map((row) => (({ score: _s, ...r }: typeof row & { score?: number }) => r)(row)).map((r) => ({
      ...r,
      energy_kcal_per_100g: r.energy_kcal_per_100g ?? (r.energy_kcal_per_100ml != null && r.density_g_per_ml ? round3(r.energy_kcal_per_100ml / r.density_g_per_ml) : null),
      energy_kcal_per_100ml: r.energy_kcal_per_100ml ?? (r.energy_kcal_per_100g != null && r.density_g_per_ml ? round3(r.energy_kcal_per_100g * r.density_g_per_ml) : null),
    })),
    next_cursor: more ? Buffer.from(String(p.offset + p.limit)).toString('base64url') : null,
  };
}

export function decodeOffsetCursor(c: string | undefined): number {
  if (!c) return 0;
  const n = Number(Buffer.from(c, 'base64url').toString());
  if (!Number.isInteger(n) || n < 0) throw badRequest('invalid cursor');
  return n;
}

/** §8.2: distinct recent foods with last-used quantity. */
export async function recentFoods(db: Db, ownerId: string, limit = 30) {
  const rows = await sql<{
    food_id: string; name: string; brand: string | null; reported_basis: string; energy_kcal_per_100g: number | null; energy_kcal_per_100ml: number | null;
    entered_amount: number; entered_unit: string; portion_id: string | null; portion_label: string | null; last_used: Date; uses: number; is_current: boolean; current_id: string | null;
  }>`
    SELECT DISTINCT ON (mi.food_id) mi.food_id, f.name, f.brand, f.reported_basis,
           f.energy_kcal_per_100g::float8 AS energy_kcal_per_100g, f.energy_kcal_per_100ml::float8 AS energy_kcal_per_100ml,
           mi.entered_amount::float8 AS entered_amount, mi.entered_unit, mi.portion_id, fp.label AS portion_label,
           m.occurred_at AS last_used, f.is_current,
           count(*) OVER (PARTITION BY mi.food_id)::int AS uses
    FROM meal_item mi
    JOIN meal m ON m.id = mi.meal_id AND m.deleted_at IS NULL
    JOIN food f ON f.id = mi.food_id
    LEFT JOIN food_portion fp ON fp.id = mi.portion_id
    WHERE m.user_id = ${ownerId}
    ORDER BY mi.food_id, m.occurred_at DESC, mi.position`.execute(db);
  const sorted = rows.rows.sort((a, b) => b.last_used.getTime() - a.last_used.getTime()).slice(0, limit);
  return sorted.map((r) => ({
    food: { id: r.food_id, name: r.name, brand: r.brand, reported_basis: r.reported_basis, energy_kcal_per_100g: r.energy_kcal_per_100g, energy_kcal_per_100ml: r.energy_kcal_per_100ml, is_current: r.is_current },
    last: { amount: r.entered_amount, unit: r.entered_unit, portion_id: r.portion_id, portion_label: r.portion_label },
    last_used: r.last_used,
    uses: r.uses,
  }));
}

export async function foodByAlias(db: Db, kind: string, value: string) {
  const row = await db
    .selectFrom('food_alias')
    .innerJoin('food', 'food.id', 'food_alias.food_id')
    .select(['food.id', 'food.is_current', 'food.owner_id'])
    .where('food_alias.kind', '=', kind)
    .where('food_alias.value', '=', value)
    .where('food.owner_id', 'is', null)
    .orderBy('food.is_current', 'desc')
    .orderBy('food.created_at', 'desc')
    .executeTakeFirst();
  if (!row) return null;
  if (row.is_current) return { id: row.id, superseded: false };
  const cur = await currentVersionOf(db, row.id);
  return { id: cur ?? row.id, superseded: true };
}

// ---- custom foods -----------------------------------------------------------

export interface CustomFoodInput {
  name: string;
  brand?: string | null;
  category?: string | null;
  basis: 'mass' | 'volume';
  /** "100" (per 100 g/mL) or "serving" (per serving, with serving_size). */
  nutrients_per: '100' | 'serving';
  serving_size?: number | null;
  serving_label?: string | null;
  /** code → amount in the nutrient's canonical unit. */
  nutrients: Record<string, number | null>;
  density_g_per_ml?: number | null;
  portions?: { label: string; amount?: number; unit?: string | null; gram_weight?: number | null; volume_ml?: number | null }[];
  gtin?: string | null;
}

export async function createCustomFood(db: Db, ctx: Ctx, ownerId: string, input: CustomFoodInput, supersedes?: { id: string }) {
  const cat = await catalog(db);
  if (input.nutrients_per === 'serving' && !(input.serving_size && input.serving_size > 0)) {
    throw badRequest('serving_size is required when nutrients_per is "serving"');
  }
  const scale = input.nutrients_per === 'serving' ? 100 / input.serving_size! : 1;
  const per100: { nutrient_id: number; value: number }[] = [];
  for (const [code, v] of Object.entries(input.nutrients)) {
    if (v == null) continue;
    const n = cat.byCode.get(code);
    if (!n) throw badRequest(`unknown nutrient "${code}"`);
    if (!Number.isFinite(v) || v < 0) throw badRequest(`nutrient ${code} must be ≥ 0`);
    per100.push({ nutrient_id: n.id, value: round6(v * scale) });
  }
  const val = (code: string) => per100.find((p) => p.nutrient_id === cat.byCode.get(code)!.id)?.value ?? null;
  let energy = val('energy');
  let method: string | null = energy != null ? 'user' : null;
  if (energy == null) {
    energy = energyFromMacros(val('protein'), val('fat'), val('carb'), val('alcohol'));
    if (energy != null) {
      energy = round6(energy);
      method = 'computed_4_9_4';
      per100.push({ nutrient_id: cat.byCode.get('energy')!.id, value: energy });
    }
  }
  const density = input.density_g_per_ml ?? null;
  const id = uuidv7();
  const servingG = input.nutrients_per === 'serving' && input.basis === 'mass' ? input.serving_size! : null;
  const servingMl = input.nutrients_per === 'serving' && input.basis === 'volume' ? input.serving_size! : null;
  await db.transaction().execute(async (tx) => {
    if (supersedes) await tx.updateTable('food').set({ is_current: false }).where('id', '=', supersedes.id).execute();
    await tx
      .insertInto('food')
      .values({
        id, kind: 'custom', name: input.name.trim(), brand: input.brand ?? null, category: input.category ?? null, owner_id: ownerId,
        source_id: 'user', source_quality: 6, reported_basis: input.basis,
        density_g_per_ml: density, density_source: density != null ? 'user' : null,
        energy_kcal_per_100g: input.basis === 'mass' ? energy : null,
        energy_kcal_per_100ml: input.basis === 'volume' ? energy : null,
        energy_method: method,
        default_serving_g: servingG ?? (servingMl != null && density ? servingMl * density : null),
        default_serving_ml: servingMl ?? (servingG != null && density ? servingG / density : null),
        serving_label: input.serving_label ?? null,
        supersedes_id: supersedes?.id ?? null,
      })
      .execute();
    if (per100.length) {
      await tx
        .insertInto('food_nutrient')
        .values(per100.map((p) => ({
          food_id: id, nutrient_id: p.nutrient_id,
          per_100g: input.basis === 'mass' ? p.value : null,
          per_100ml: input.basis === 'volume' ? p.value : null,
          derivation: input.nutrients_per === 'serving' ? 'label_per_serving' : 'label',
        })))
        .execute();
    }
    const portions = (input.portions ?? []).map((p, i) => {
      const unit = p.unit ? normalizeUnit(p.unit) ?? p.unit : null;
      const def = unit ? UNITS[unit] : undefined;
      const amount = p.amount ?? 1;
      return {
        id: uuidv7(), food_id: id, label: p.label, amount, unit,
        gram_weight: p.gram_weight ?? (def?.kind === 'mass' ? amount * def.factor : null),
        volume_ml: p.volume_ml ?? (def?.kind === 'volume' ? amount * def.factor : null),
        sort_order: i,
      };
    });
    if (portions.some((p) => p.gram_weight == null && p.volume_ml == null)) throw badRequest('each portion needs gram_weight, volume_ml or a measurable unit');
    if (portions.length) await tx.insertInto('food_portion').values(portions).execute();
    if (input.gtin) await tx.insertInto('food_alias').values({ food_id: id, kind: 'gtin14', value: input.gtin, is_primary: true }).execute();
  });
  return id;
}

function round6(x: number) {
  return Math.round(x * 1e6) / 1e6;
}

/** PATCH = new version (§5.5). Unspecified fields are carried over. */
export async function updateCustomFood(db: Db, ctx: Ctx, ownerId: string, id: string, patch: Partial<CustomFoodInput>) {
  const old = await getFoodDetail(db, ctx, id);
  if (old.owner_id !== ownerId || old.kind !== 'custom') throw notFound('custom food');
  if (!old.is_current) throw unprocessable('not_current', 'this food has been superseded; edit the current version', { current_id: old.superseded_by });
  const basis = (patch.basis ?? old.reported_basis) as 'mass' | 'volume';
  const prev: Record<string, number | null> = {};
  for (const n of old.nutrients) prev[n.code] = (basis === 'mass' ? n.per_100g : n.per_100ml)?.value ?? null;
  if (old.energy_method === 'computed_4_9_4' && !(patch.nutrients && 'energy' in patch.nutrients)) delete prev.energy;
  const usePrev = !patch.nutrients || patch.nutrients_per !== 'serving';
  const input: CustomFoodInput = {
    name: patch.name ?? old.name,
    brand: patch.brand !== undefined ? patch.brand : old.brand,
    category: patch.category !== undefined ? patch.category : old.category,
    basis,
    nutrients_per: patch.nutrients_per ?? '100',
    serving_size: patch.serving_size ?? (basis === 'mass' ? old.default_serving_g : old.default_serving_ml),
    serving_label: patch.serving_label !== undefined ? patch.serving_label : old.serving_label,
    nutrients: patch.nutrients ? (usePrev ? { ...prev, ...patch.nutrients } : patch.nutrients) : prev,
    density_g_per_ml: patch.density_g_per_ml !== undefined ? patch.density_g_per_ml : old.density_g_per_ml,
    portions: patch.portions ?? old.portions.map((p) => ({ label: p.label, amount: p.amount, unit: p.unit, gram_weight: p.gram_weight, volume_ml: p.volume_ml })),
    gtin: patch.gtin !== undefined ? patch.gtin : old.aliases.find((a) => a.kind === 'gtin14')?.value ?? null,
  };
  if (!patch.nutrients_per && input.nutrients_per === '100') input.serving_size = basis === 'mass' ? old.default_serving_g : old.default_serving_ml;
  const newId = await createCustomFood(db, ctx, ownerId, input, { id });
  return newId;
}

// ---- recipes ------------------------------------------------------------------

export interface RecipeInput {
  name: string;
  components: (EnteredQuantity & { food_id: string })[];
  yield_g?: number | null;
  servings?: number | null;
}

export async function createRecipe(db: Db, ctx: Ctx, ownerId: string, input: RecipeInput, supersedes?: string) {
  if (!input.components.length) throw badRequest('a recipe needs at least one component');
  const foods = await loadFoodsForMath(db, input.components.map((c) => c.food_id));
  const cat = await catalog(db);
  const comps = input.components.map((c, i) => {
    const f = foods.get(c.food_id);
    if (!f || !foodVisibleTo(f, ownerId)) throw badRequest(`component ${i + 1}: food ${c.food_id} not found`);
    let q;
    try {
      q = resolveQuantity(f, c);
    } catch (e) {
      quantityProblem(e);
    }
    return { input: c, food: f, quantity: q };
  });
  const r = recipeNutrients(
    comps.map((c) => ({ quantity: c.quantity, density_g_per_ml: c.food.density_g_per_ml, nutrients: c.food.nutrients })),
    cat.list.map((n) => n.code),
    input.yield_g ?? null,
  );
  if (!r.yield_g) throw unprocessable('needs_yield', 'component masses are unknown; give yield_g');
  const id = uuidv7();
  const energy = r.per_100g.energy?.value ?? null;
  await db.transaction().execute(async (tx) => {
    if (supersedes) await tx.updateTable('food').set({ is_current: false }).where('id', '=', supersedes).execute();
    await tx
      .insertInto('food')
      .values({
        id, kind: 'recipe', name: input.name.trim(), owner_id: ownerId, source_id: 'user', source_quality: 6, reported_basis: 'mass',
        energy_kcal_per_100g: energy != null ? round6(energy) : null, energy_method: energy != null ? 'recipe_sum' : null,
        recipe_yield_g: r.yield_g, recipe_servings: input.servings ?? null,
        default_serving_g: input.servings ? round6(r.yield_g! / input.servings) : null,
        serving_label: input.servings ? `1 serving (1/${input.servings} of recipe)` : null,
        supersedes_id: supersedes ?? null,
      })
      .execute();
    const rows = Object.entries(r.per_100g).map(([code, v]) => ({
      food_id: id, nutrient_id: cat.byCode.get(code)!.id, per_100g: round6(v.value),
      derivation: v.covered_fraction < 0.999 ? 'partial' : 'recipe_sum',
      covered_fraction: Math.round(v.covered_fraction * 1000) / 1000,
    }));
    if (rows.length) await tx.insertInto('food_nutrient').values(rows).execute();
    await tx
      .insertInto('recipe_component')
      .values(comps.map((c, i) => ({
        recipe_id: id, position: i, component_id: c.food.id, quantity_g: c.quantity.mass_g, quantity_ml: c.quantity.volume_ml,
        entered: JSON.stringify({ amount: c.input.amount, unit: c.input.unit ?? null, portion_id: c.input.portion_id ?? null }),
      })))
      .execute();
    if (input.servings) {
      await tx.insertInto('food_portion').values({ id: uuidv7(), food_id: id, label: '1 serving', amount: 1, unit: 'serving', gram_weight: round6(r.yield_g! / input.servings), sort_order: 0 }).execute();
    }
  });
  return id;
}

export { nutrientAmount };
