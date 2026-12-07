/**
 * Food loading, visibility, search and item math (SPEC §5.5, §7, §8).
 */
import {
  checkBasisCompatible,
  computeRecipe,
  energyFromMacros,
  nutrientAmount,
  resolveBases,
  resolveQuantity,
  round,
  type NutrientDensity,
  type QuantityError,
  type ResolvedQuantity,
} from "@metabolism/nutrition";
import { can, type AuthContext } from "../auth.js";
import { num, sql, type Database } from "../db.js";
import { badRequest, notFound, unprocessable } from "../errors.js";

// ---- nutrient catalogue ------------------------------------------------------------

export interface NutrientInfo {
  id: number;
  code: string;
  name: string;
  unit: string;
  category: string;
  sort_order: number;
  is_core: boolean;
}

let catalogue: { byId: Map<number, NutrientInfo>; byCode: Map<string, NutrientInfo>; list: NutrientInfo[] } | null = null;

export async function nutrientCatalogue(db: Database) {
  if (catalogue) return catalogue;
  const list = await db.selectFrom("nutrient").selectAll().orderBy("sort_order").execute();
  catalogue = {
    list,
    byId: new Map(list.map((n) => [n.id, n])),
    byCode: new Map(list.map((n) => [n.code, n])),
  };
  return catalogue;
}

/** Item macro columns denormalized on meal_item, keyed by nutrient code. */
export const ITEM_MACROS = { energy: "energy_kcal", protein: "protein_g", fat: "fat_g", carb: "carb_g", fiber: "fiber_g", alcohol: "alcohol_g" } as const;

// ---- loading -----------------------------------------------------------------------

export interface PortionRow {
  id: string;
  label: string;
  amount: number;
  unit: string | null;
  gram_weight: number | null;
  volume_ml: number | null;
}

export interface FoodData {
  id: string;
  kind: "generic" | "branded" | "survey" | "recipe" | "custom";
  name: string;
  brand: string | null;
  category: string | null;
  owner_id: string | null;
  source_id: string;
  source_quality: number;
  reported_basis: "mass" | "volume";
  density_g_per_ml: number | null;
  density_source: string | null;
  energy_method: string | null;
  default_serving_g: number | null;
  default_serving_ml: number | null;
  serving_label: string | null;
  recipe_yield_g: number | null;
  flags: string[];
  is_current: boolean;
  supersedes_id: string | null;
  release_id: string | null;
  created_at: Date;
  /** nutrient code → raw densities as stored */
  nutrients: Map<string, NutrientDensity & { source_key: string | null; derivation: string | null; coverage: number | null }>;
  portions: PortionRow[];
}

export async function loadFoods(db: Database, ids: string[]): Promise<Map<string, FoodData>> {
  const out = new Map<string, FoodData>();
  const unique = [...new Set(ids)];
  if (unique.length === 0) return out;
  const { byId } = await nutrientCatalogue(db);
  const [foods, nutrients, portions] = await Promise.all([
    db.selectFrom("food").selectAll().where("id", "in", unique).execute(),
    db.selectFrom("food_nutrient").selectAll().where("food_id", "in", unique).execute(),
    db.selectFrom("food_portion").selectAll().where("food_id", "in", unique).orderBy("sort_order").execute(),
  ]);
  for (const f of foods) {
    out.set(f.id, {
      id: f.id,
      kind: f.kind,
      name: f.name,
      brand: f.brand,
      category: f.category,
      owner_id: f.owner_id,
      source_id: f.source_id,
      source_quality: f.source_quality,
      reported_basis: f.reported_basis,
      density_g_per_ml: num(f.density_g_per_ml),
      density_source: f.density_source,
      energy_method: f.energy_method,
      default_serving_g: num(f.default_serving_g),
      default_serving_ml: num(f.default_serving_ml),
      serving_label: f.serving_label,
      recipe_yield_g: num(f.recipe_yield_g),
      flags: f.flags,
      is_current: f.is_current,
      supersedes_id: f.supersedes_id,
      release_id: f.release_id,
      created_at: f.created_at,
      nutrients: new Map(),
      portions: [],
    });
  }
  for (const n of nutrients) {
    const code = byId.get(n.nutrient_id)?.code;
    const f = out.get(n.food_id);
    if (!code || !f) continue;
    f.nutrients.set(code, { per_100g: num(n.per_100g), per_100ml: num(n.per_100ml), source_key: n.source_key, derivation: n.derivation, coverage: num(n.coverage) });
  }
  for (const p of portions) {
    out.get(p.food_id)?.portions.push({ id: p.id, label: p.label, amount: num(p.amount) ?? 1, unit: p.unit, gram_weight: num(p.gram_weight), volume_ml: num(p.volume_ml) });
  }
  return out;
}

export async function loadFood(db: Database, id: string): Promise<FoodData> {
  const f = (await loadFoods(db, [id])).get(id);
  if (!f) throw notFound("Food");
  return f;
}

/** Catalogue foods are visible to everyone; owned foods to the owner and to anyone who can read their foods or meals. */
export async function canSeeFood(db: Database, ctx: AuthContext, food: { owner_id: string | null }): Promise<boolean> {
  if (!food.owner_id || food.owner_id === ctx.user.id) return true;
  return (await can(db, ctx, food.owner_id, "foods", "read")) || (await can(db, ctx, food.owner_id, "meals", "read"));
}

/** A food may be logged for `ownerId` if it's catalogue data or belongs to that owner. */
export function usableFor(food: FoodData, ownerId: string): boolean {
  return food.owner_id == null || food.owner_id === ownerId;
}

// ---- item math ---------------------------------------------------------------------

export interface ItemInput {
  food_id: string;
  amount: number;
  unit?: string | null;
  portion_id?: string | null;
}

export interface ComputedItem {
  food_id: string;
  entered_amount: number;
  entered_unit: string;
  portion_id: string | null;
  mass_g: number | null;
  volume_ml: number | null;
  energy_kcal: number | null;
  protein_g: number | null;
  fat_g: number | null;
  carb_g: number | null;
  fiber_g: number | null;
  alcohol_g: number | null;
}

export function quantityProblem(err: QuantityError, food: FoodData, index?: number) {
  const where = index == null ? "" : ` (item ${index})`;
  switch (err.code) {
    case "needs_density":
      return unprocessable(
        "needs_density",
        `"${food.name}" has nutrients per 100 ${err.need === "mass" ? "g" : "mL"} and no known density; enter a ${err.need === "mass" ? "mass (g, oz, ...)" : "volume (mL, cup, ...)"} or a portion${where}`,
        { food_id: food.id, have: err.have, need: err.need, item: index, portions: food.portions.map((p) => ({ id: p.id, label: p.label })) },
      );
    case "unknown_unit":
      return unprocessable("unknown_unit", `Unknown unit "${err.unit}"${where}`, { item: index });
    case "invalid_amount":
      return unprocessable("invalid_amount", `Amount must be positive${where}`, { item: index });
    case "portion_without_quantity":
      return unprocessable("portion_without_quantity", `That portion has no mass or volume${where}`, { item: index });
  }
}

export function resolveItemQuantity(food: FoodData, input: Omit<ItemInput, "food_id">, index?: number): ResolvedQuantity {
  let portion = null;
  if (input.portion_id) {
    portion = food.portions.find((p) => p.id === input.portion_id);
    if (!portion) throw unprocessable("unknown_portion", `Portion ${input.portion_id} doesn't belong to "${food.name}"`, { item: index });
  } else if (!input.unit) {
    throw badRequest(`Give a unit or a portion_id${index == null ? "" : ` (item ${index})`}`);
  }
  const r = resolveQuantity({ amount: input.amount, unit: input.unit, portion }, food.density_g_per_ml);
  if (!r.ok) throw quantityProblem(r.error, food, index);
  const incompatible = checkBasisCompatible(food, r.value);
  if (incompatible) throw quantityProblem(incompatible, food, index);
  return r.value;
}

/** Nutrient amount in a quantity, by code (null = unknown). */
export function amountOf(food: FoodData, code: string, q: ResolvedQuantity): number | null {
  const d = food.nutrients.get(code);
  return d ? nutrientAmount(d, q, food.density_g_per_ml) : null;
}

export function computeItem(food: FoodData, input: ItemInput, index?: number): ComputedItem {
  const q = resolveItemQuantity(food, input, index);
  const portion = input.portion_id ? food.portions.find((p) => p.id === input.portion_id) : null;
  return {
    food_id: food.id,
    entered_amount: input.amount,
    entered_unit: portion ? `portion:${portion.label}` : input.unit!,
    portion_id: portion?.id ?? null,
    mass_g: q.mass_g,
    volume_ml: q.volume_ml,
    energy_kcal: amountOf(food, "energy", q),
    protein_g: amountOf(food, "protein", q),
    fat_g: amountOf(food, "fat", q),
    carb_g: amountOf(food, "carb", q),
    fiber_g: amountOf(food, "fiber", q),
    alcohol_g: amountOf(food, "alcohol", q),
  };
}

// ---- presentation -------------------------------------------------------------------

export async function presentFood(db: Database, f: FoodData, opts: { full?: boolean } = {}) {
  const { byCode, list } = await nutrientCatalogue(db);
  const [aliases, release, successor] = await Promise.all([
    db.selectFrom("food_alias").select(["kind", "value", "is_primary"]).where("food_id", "=", f.id).orderBy("is_primary", "desc").execute(),
    f.release_id
      ? db.selectFrom("dataset_release").innerJoin("data_source", "data_source.id", "dataset_release.source_id").select(["dataset_release.name", "data_source.licence", "data_source.attribution"]).where("dataset_release.id", "=", f.release_id).executeTakeFirst()
      : null,
    f.is_current ? null : db.selectFrom("food").select("id").where("supersedes_id", "=", f.id).executeTakeFirst(),
  ]);
  const nutrients = list
    .filter((n) => f.nutrients.has(n.code))
    .filter((n) => opts.full !== false || n.is_core)
    .map((n) => {
      const d = f.nutrients.get(n.code)!;
      const b = resolveBases(d, f.density_g_per_ml);
      return {
        code: n.code,
        name: n.name,
        unit: n.unit,
        per_100g: b.per_100g && { value: round(b.per_100g.value, 4)!, derived: b.per_100g.derived },
        per_100ml: b.per_100ml && { value: round(b.per_100ml.value, 4)!, derived: b.per_100ml.derived },
        source_key: d.source_key,
        derivation: d.derivation,
        ...(d.coverage != null ? { coverage: d.coverage } : {}),
      };
    });
  void byCode;
  return {
    id: f.id,
    kind: f.kind,
    name: f.name,
    brand: f.brand,
    category: f.category,
    owner_id: f.owner_id,
    reported_basis: f.reported_basis,
    density_g_per_ml: f.density_g_per_ml,
    density_source: f.density_source,
    energy_method: f.energy_method,
    default_serving: f.default_serving_g || f.default_serving_ml ? { g: f.default_serving_g, ml: f.default_serving_ml, label: f.serving_label } : null,
    recipe_yield_g: f.recipe_yield_g,
    flags: f.flags,
    is_current: f.is_current,
    superseded_by: successor?.id ?? null,
    supersedes_id: f.supersedes_id,
    nutrients,
    portions: f.portions,
    aliases,
    provenance: { source: f.source_id, release: release?.name ?? null, licence: release?.licence ?? null, attribution: release?.attribution ?? null },
  };
}

/** Nutrient profile scaled to a quantity (`GET /foods/{id}/nutrients?basis=`). */
export async function scaledProfile(db: Database, f: FoodData, basis: string) {
  let q: ResolvedQuantity;
  let label: string;
  if (basis === "100g") {
    const r = resolveQuantity({ amount: 100, unit: "g" }, f.density_g_per_ml);
    q = r.ok ? r.value : { mass_g: 100, volume_ml: null };
    label = "100 g";
  } else if (basis === "100ml") {
    const r = resolveQuantity({ amount: 100, unit: "ml" }, f.density_g_per_ml);
    q = r.ok ? r.value : { mass_g: null, volume_ml: 100 };
    label = "100 mL";
  } else if (basis.startsWith("portion:")) {
    const pid = basis.slice(8);
    q = resolveItemQuantity(f, { amount: 1, portion_id: pid });
    label = f.portions.find((p) => p.id === pid)!.label;
  } else if (basis.startsWith("amount:")) {
    const m = /^amount:([0-9.]+)\s*([a-zA-Z_ ]+)$/.exec(basis);
    if (!m) throw badRequest("basis=amount:<number><unit>, e.g. amount:250ml");
    q = resolveItemQuantity(f, { amount: Number(m[1]), unit: m[2]!.trim() });
    label = `${m[1]} ${m[2]!.trim()}`;
  } else {
    throw badRequest("basis must be 100g, 100ml, portion:<id> or amount:<n><unit>");
  }
  const { list } = await nutrientCatalogue(db);
  return {
    food_id: f.id,
    basis: label,
    mass_g: round(q.mass_g, 2),
    volume_ml: round(q.volume_ml, 2),
    nutrients: list
      .filter((n) => f.nutrients.has(n.code))
      .map((n) => ({ code: n.code, unit: n.unit, value: round(amountOf(f, n.code, q), 3) })),
  };
}

// ---- search ------------------------------------------------------------------------

export interface SearchParams {
  q: string;
  kind?: string;
  source?: string;
  basis?: "mass" | "volume";
  has_density?: boolean;
  limit: number;
  offset: number;
}

/**
 * Ranked search (SPEC §8.1): own foods and recently logged foods first, then text
 * relevance (prefix tsquery + trigram), then source quality and name length.
 */
export async function searchFoods(db: Database, ctx: AuthContext, ownerIds: string[], p: SearchParams) {
  const words = p.q
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .split(/[^a-z0-9]+/)
    .filter(Boolean)
    .slice(0, 8);
  if (words.length === 0) throw badRequest("q must contain letters or digits");
  const tsq = words.map((w) => `${w}:*`).join(" & ");
  const owners = ownerIds.length ? ownerIds : [ctx.user.id];
  const phrase = p.q.toLowerCase().trim().replace(/[%_\\]/g, "");
  // Typo tolerance: every query word must prefix-match a word or be trigram-close to one.
  const wordMatch = sql.join(
    words.map((w) => sql`(f.search_tsv @@ to_tsquery('simple', ${w + ":*"}) OR word_similarity(${w}::text, f.name) >= 0.45)`),
    sql` AND `,
  );

  const rows = await sql<{
    id: string;
    name: string;
    brand: string | null;
    kind: string;
    source_id: string;
    reported_basis: string;
    density_g_per_ml: string | null;
    energy_kcal_per_100g: string | null;
    energy_kcal_per_100ml: string | null;
    owner_id: string | null;
    source_group: string | null;
    uses: number;
    score: number;
  }>`
    WITH recent AS (
      SELECT mi.food_id, count(*)::int AS uses
      FROM meal_item mi JOIN meal m ON m.id = mi.meal_id
      WHERE m.user_id = ANY(${owners}::uuid[]) AND m.deleted_at IS NULL AND m.occurred_at > now() - interval '90 days'
      GROUP BY mi.food_id
    ),
    hits AS (
      SELECT f.id FROM food f
      WHERE f.is_current
        AND (f.owner_id IS NULL OR f.owner_id = ANY(${owners}::uuid[]))
        AND (f.search_tsv @@ to_tsquery('simple', ${tsq}) OR (${wordMatch}))
    )
    SELECT f.id, f.name, f.brand, f.kind, f.source_id, f.reported_basis, f.density_g_per_ml,
           f.energy_kcal_per_100g, f.energy_kcal_per_100ml, f.owner_id, f.source_group, coalesce(r.uses, 0) AS uses,
           ( CASE WHEN f.owner_id IS NOT NULL THEN 2 ELSE 0 END
           + least(coalesce(r.uses, 0), 20) * 0.1
           + ts_rank(f.search_tsv, to_tsquery('simple', ${tsq}))
           + word_similarity(${p.q}::text, f.name) * 1.5
           + CASE WHEN lower(f.name) = ${phrase}::text OR lower(f.name) LIKE ${phrase}::text || ',%' OR lower(f.name) LIKE ${phrase}::text || ' %' THEN 0.8
                  WHEN lower(f.name) LIKE ${phrase}::text || '%' THEN 0.3
                  WHEN lower(split_part(f.name, ',', 1)) LIKE '%' || ${phrase}::text || '%' THEN 0.4 ELSE 0 END
           - CASE WHEN f.name LIKE 'Babyfood%' AND ${phrase}::text NOT LIKE '%baby%' THEN 0.6 ELSE 0 END
           + (5 - least(f.source_quality, 5)) * 0.15
           - length(f.name) * 0.002 )::float8 AS score
    FROM hits h JOIN food f ON f.id = h.id LEFT JOIN recent r ON r.food_id = f.id
    WHERE (${p.kind ?? null}::food_kind IS NULL OR f.kind = ${p.kind ?? null}::food_kind)
      AND (${p.source ?? null}::text IS NULL OR f.source_id = ${p.source ?? null})
      AND (${p.basis ?? null}::food_basis IS NULL OR f.reported_basis = ${p.basis ?? null}::food_basis)
      AND (${p.has_density ?? null}::boolean IS NULL OR (f.density_g_per_ml IS NOT NULL) = ${p.has_density ?? null}::boolean)
    ORDER BY score DESC, f.name
    LIMIT ${p.limit + 1} OFFSET ${p.offset}
  `.execute(db);

  const items = rows.rows.slice(0, p.limit).map((r) => ({
    id: r.id,
    name: r.name,
    brand: r.brand,
    kind: r.kind,
    source: r.source_id,
    dataset: r.source_group?.split(":")[1] ?? null,
    reported_basis: r.reported_basis,
    density_g_per_ml: num(r.density_g_per_ml),
    energy_kcal_per_100g: num(r.energy_kcal_per_100g),
    energy_kcal_per_100ml: num(r.energy_kcal_per_100ml),
    own: r.owner_id != null,
    recent_uses: r.uses,
  }));
  return { items, has_more: rows.rows.length > p.limit };
}

// ---- custom foods and recipes -------------------------------------------------------

export interface CustomFoodInput {
  name: string;
  brand?: string | null;
  category?: string | null;
  basis: "mass" | "volume";
  /** values are per 100 g, per 100 mL, or per serving */
  per: "100g" | "100ml" | "serving";
  serving?: { amount: number; unit: string; label?: string | null } | null;
  density_g_per_ml?: number | null;
  nutrients: Record<string, number | null>;
  portions?: { label: string; amount?: number; unit?: string | null; gram_weight?: number | null; volume_ml?: number | null }[];
}

export async function insertCustomFood(db: Database, ownerId: string, input: CustomFoodInput, supersedes?: FoodData) {
  const { byCode } = await nutrientCatalogue(db);
  const unknown = Object.keys(input.nutrients).filter((c) => !byCode.has(c));
  if (unknown.length) throw badRequest(`Unknown nutrient codes: ${unknown.join(", ")}`, { valid: [...byCode.keys()] });
  if (input.per === "100g" && input.basis !== "mass") throw badRequest("per=100g requires basis=mass");
  if (input.per === "100ml" && input.basis !== "volume") throw badRequest("per=100ml requires basis=volume");

  // Normalize to per-100 of the basis.
  const density = input.density_g_per_ml ?? null;
  let scale = 1;
  let servingG: number | null = null;
  let servingMl: number | null = null;
  if (input.serving) {
    const r = resolveQuantity({ amount: input.serving.amount, unit: input.serving.unit }, density);
    if (!r.ok) throw unprocessable(r.error.code, `Serving: ${r.error.code}`);
    servingG = r.value.mass_g;
    servingMl = r.value.volume_ml;
  }
  if (input.per === "serving") {
    if (!input.serving) throw badRequest("per=serving needs `serving`");
    const size = input.basis === "mass" ? servingG : servingMl;
    if (!size) throw unprocessable("needs_density", `The serving must be expressed as a ${input.basis} (or give density_g_per_ml)`);
    scale = 100 / size;
  }
  const values = new Map<string, number>();
  for (const [code, v] of Object.entries(input.nutrients)) if (v != null) values.set(code, v * scale);

  let energyMethod = "user";
  if (!values.has("energy")) {
    const e = energyFromMacros({ protein_g: values.get("protein") ?? null, fat_g: values.get("fat") ?? null, carb_g: values.get("carb") ?? null, alcohol_g: values.get("alcohol") ?? null });
    if (e != null) {
      values.set("energy", e);
      energyMethod = "computed_4_9_4";
    } else energyMethod = "user";
  }
  const energy = values.get("energy") ?? null;
  const col = input.basis === "mass" ? "per_100g" : "per_100ml";

  return db.transaction().execute(async (trx) => {
    if (supersedes) await trx.updateTable("food").set({ is_current: false }).where("id", "=", supersedes.id).execute();
    const food = await trx
      .insertInto("food")
      .values({
        kind: "custom",
        name: input.name,
        brand: input.brand ?? null,
        category: input.category ?? null,
        owner_id: ownerId,
        source_id: "user",
        source_quality: 0,
        reported_basis: input.basis,
        density_g_per_ml: density == null ? null : String(density),
        density_source: density == null ? null : "user",
        energy_kcal_per_100g: input.basis === "mass" && energy != null ? String(energy) : null,
        energy_kcal_per_100ml: input.basis === "volume" && energy != null ? String(energy) : null,
        energy_method: energy == null ? null : energyMethod,
        default_serving_g: servingG == null ? null : String(servingG),
        default_serving_ml: servingMl == null ? null : String(servingMl),
        serving_label: input.serving?.label ?? (input.serving ? `${input.serving.amount} ${input.serving.unit}` : null),
        supersedes_id: supersedes?.id ?? null,
      })
      .returning(["id"])
      .executeTakeFirstOrThrow();
    if (values.size) {
      await trx
        .insertInto("food_nutrient")
        .values([...values].map(([code, v]) => ({ food_id: food.id, nutrient_id: byCode.get(code)!.id, [col]: String(v), derivation: "user" })))
        .execute();
    }
    const portions = [...(input.portions ?? [])];
    if (input.serving) portions.unshift({ label: input.serving.label ?? "1 serving", amount: 1, gram_weight: servingG, volume_ml: servingMl });
    const rows = portions
      .map((p, i) => ({ food_id: food.id, label: p.label, amount: String(p.amount ?? 1), unit: p.unit ?? null, gram_weight: p.gram_weight == null ? null : String(p.gram_weight), volume_ml: p.volume_ml == null ? null : String(p.volume_ml), sort_order: i }))
      .filter((p) => p.gram_weight != null || p.volume_ml != null);
    if (rows.length) await trx.insertInto("food_portion").values(rows).execute();
    return food.id;
  });
}

export interface RecipeInput {
  name: string;
  components: ItemInput[];
  yield_g?: number | null;
  servings?: number | null;
}

export async function insertRecipe(db: Database, ownerId: string, input: RecipeInput, supersedes?: FoodData) {
  const foods = await loadFoods(db, input.components.map((c) => c.food_id));
  const resolved = input.components.map((c, i) => {
    const f = foods.get(c.food_id);
    if (!f || !usableFor(f, ownerId)) throw unprocessable("unknown_food", `Component ${i}: food not found`, { item: i });
    return { f, c, q: resolveItemQuantity(f, c, i) };
  });
  const result = computeRecipe(
    resolved.map(({ f, q }) => ({ quantity: q, density_g_per_ml: f.density_g_per_ml, nutrients: Object.fromEntries(f.nutrients) })),
    input.yield_g,
  );
  if (result.unresolved_components.length) {
    throw unprocessable("needs_density", "Recipe components must resolve to a mass; give grams or a portion", { items: result.unresolved_components });
  }
  const { byCode } = await nutrientCatalogue(db);
  const servingG = input.servings ? result.yield_g / input.servings : null;
  const energy = result.nutrients.energy?.per_100g ?? null;

  return db.transaction().execute(async (trx) => {
    if (supersedes) await trx.updateTable("food").set({ is_current: false }).where("id", "=", supersedes.id).execute();
    const food = await trx
      .insertInto("food")
      .values({
        kind: "recipe",
        name: input.name,
        owner_id: ownerId,
        source_id: "user",
        source_quality: 0,
        reported_basis: "mass",
        energy_kcal_per_100g: energy == null ? null : String(energy),
        energy_method: energy == null ? null : "recipe_sum",
        recipe_yield_g: String(result.yield_g),
        default_serving_g: servingG == null ? null : String(servingG),
        serving_label: servingG == null ? null : "1 serving",
        supersedes_id: supersedes?.id ?? null,
      })
      .returning(["id"])
      .executeTakeFirstOrThrow();
    const nrows = Object.entries(result.nutrients).map(([code, v]) => ({
      food_id: food.id,
      nutrient_id: byCode.get(code)!.id,
      per_100g: String(v.per_100g),
      derivation: "recipe_sum",
      coverage: String(round(v.coverage, 4)),
    }));
    if (nrows.length) await trx.insertInto("food_nutrient").values(nrows).execute();
    await trx
      .insertInto("recipe_component")
      .values(
        resolved.map(({ f, c, q }, i) => ({
          recipe_id: food.id,
          position: i,
          component_id: f.id,
          quantity_g: q.mass_g == null ? null : String(q.mass_g),
          quantity_ml: q.volume_ml == null ? null : String(q.volume_ml),
          entered: JSON.stringify({ amount: c.amount, unit: c.unit ?? null, portion_id: c.portion_id ?? null }),
        })),
      )
      .execute();
    const portions = [{ label: "whole recipe", gram_weight: result.yield_g }];
    if (servingG) portions.unshift({ label: "1 serving", gram_weight: servingG });
    await trx
      .insertInto("food_portion")
      .values(portions.map((p, i) => ({ food_id: food.id, label: p.label, amount: "1", gram_weight: String(p.gram_weight), sort_order: i })))
      .execute();
    return { id: food.id, total_mass_g: result.total_mass_g, yield_g: result.yield_g };
  });
}
