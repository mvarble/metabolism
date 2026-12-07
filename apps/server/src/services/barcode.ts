/**
 * Barcode lookup (SPEC §8.3): local alias → FDC Branded (API, lazily cached) →
 * Open Food Facts. Outbound requests carry only the barcode, never user data.
 */
import { energyFromMacros, normalizeGtin14, normalizeUnit } from "@metabolism/nutrition";
import type { FastifyBaseLogger } from "fastify";
import { EnvHttpProxyAgent, fetch } from "undici";
import type { Config } from "../config.js";
import type { Database } from "../db.js";
import { badRequest, notFound, Problem } from "../errors.js";
import { nutrientCatalogue } from "./foods.js";

const dispatcher = new EnvHttpProxyAgent();
const UA = "metabolism/0.1 (self-hosted nutrition log)";

export interface BarcodeResult {
  food_id: string;
  source: "local" | "fdc" | "off";
  cached: boolean;
}

/** Candidate spellings of a GTIN as upstream databases store them (UPC-A, EAN-13, GTIN-14, EAN-8). */
export function gtinVariants(gtin14: string, raw: string): string[] {
  const out = new Set<string>([raw]);
  out.add(gtin14);
  if (gtin14.startsWith("0")) out.add(gtin14.slice(1));
  if (gtin14.startsWith("00")) out.add(gtin14.slice(2));
  if (gtin14.startsWith("000000")) out.add(gtin14.slice(6));
  return [...out];
}

export interface ParsedFood {
  name: string;
  brand: string | null;
  category: string | null;
  basis: "mass" | "volume";
  serving: { g: number | null; ml: number | null; label: string | null };
  /** nutrient code → value per 100 of basis */
  nutrients: Map<string, number>;
  aliases: { kind: string; value: string; is_primary: boolean }[];
  source: "fdc" | "off";
  quality: number;
  flags: string[];
}

export async function lookupBarcode(db: Database, config: Config, raw: string, log: FastifyBaseLogger): Promise<BarcodeResult> {
  const gtin = normalizeGtin14(raw);
  if (!gtin) throw badRequest("Not a valid GTIN/UPC/EAN (check digit mismatch)");

  const local = await db
    .selectFrom("food_alias")
    .innerJoin("food", "food.id", "food_alias.food_id")
    .select(["food.id", "food.source_id"])
    .where("food_alias.kind", "=", "gtin14")
    .where("food_alias.value", "=", gtin)
    .where("food.is_current", "=", true)
    .where("food.owner_id", "is", null)
    .orderBy("food.source_quality")
    .executeTakeFirst();
  if (local) return { food_id: local.id, source: local.source_id === "off" ? "off" : local.source_id === "fdc" ? "fdc" : "local", cached: true };
  if (!config.enableLookups) throw notFound("Barcode");

  await loadSourceMaps(db);
  const variants = gtinVariants(gtin, raw);
  let parsed: ParsedFood | null = null;
  try {
    parsed = await fetchFdcBranded(config, variants, gtin, raw);
  } catch (err) {
    log.warn({ err }, "FDC barcode lookup failed");
  }
  if (!parsed) {
    try {
      parsed = await fetchOff(gtin, raw);
    } catch (err) {
      log.warn({ err }, "Open Food Facts lookup failed");
    }
  }
  if (!parsed) throw new Problem(404, "barcode_not_found", "Not found", `No product found for ${raw} in FDC Branded or Open Food Facts`);
  const id = await storeLookedUp(db, parsed);
  return { food_id: id, source: parsed.source, cached: false };
}

async function getJson(url: string, headers: Record<string, string> = {}): Promise<unknown> {
  const res = await fetch(url, { dispatcher, headers: { "user-agent": UA, accept: "application/json", ...headers }, signal: AbortSignal.timeout(8000) });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`${new URL(url).host} answered ${res.status}`);
  return res.json();
}

interface FdcSearchFood {
  fdcId: number;
  description: string;
  gtinUpc?: string;
  brandOwner?: string;
  brandName?: string;
  brandedFoodCategory?: string;
  servingSize?: number;
  servingSizeUnit?: string;
  householdServingFullText?: string;
  publishedDate?: string;
  foodNutrients?: { nutrientNumber?: string; value?: number }[];
}

async function fetchFdcBranded(config: Config, variants: string[], gtin: string, raw: string): Promise<ParsedFood | null> {
  const url = new URL("https://api.nal.usda.gov/fdc/v1/foods/search");
  url.searchParams.set("query", variants.map((v) => `gtinUpc:${v}`).join(" OR "));
  url.searchParams.set("dataType", "Branded");
  url.searchParams.set("pageSize", "10");
  const body = (await getJson(url.toString(), config.fdcApiKey ? { "x-api-key": config.fdcApiKey } : {})) as { foods?: FdcSearchFood[] } | null;
  const hits = (body?.foods ?? []).filter((f) => f.gtinUpc && normalizeGtin14(f.gtinUpc) === gtin);
  if (hits.length === 0) return null;
  // Newest publication wins (FDC keeps superseded branded records).
  hits.sort((a, b) => (b.publishedDate ?? "").localeCompare(a.publishedDate ?? ""));
  return parseFdcBranded(hits[0]!, await fdcNumberMap(), gtin, raw);
}

let fdcMap: Map<string, string> | null = null;
let offMap: Map<string, { code: string; factor: number }> | null = null;
let mapDb: Database | null = null;

async function fdcNumberMap(): Promise<Map<string, string>> {
  return fdcMap ?? new Map();
}

/** Load nutrient_source_map once (called from storeLookedUp's caller path). */
export async function loadSourceMaps(db: Database) {
  if (fdcMap && offMap && mapDb === db) return;
  const rows = await db
    .selectFrom("nutrient_source_map")
    .innerJoin("nutrient", "nutrient.id", "nutrient_source_map.nutrient_id")
    .select(["nutrient.code", "nutrient_source_map.key_kind", "nutrient_source_map.source_key", "nutrient_source_map.priority", "nutrient_source_map.factor"])
    .orderBy("nutrient_source_map.priority")
    .execute();
  fdcMap = new Map();
  offMap = new Map();
  for (const r of rows) {
    if (r.key_kind === "fdc_nbr" && !fdcMap.has(r.source_key)) fdcMap.set(r.source_key, r.code);
    if (r.key_kind === "off_key") offMap.set(r.source_key, { code: r.code, factor: Number(r.factor) });
  }
  mapDb = db;
}

export function parseFdcBranded(f: FdcSearchFood, numberToCode: Map<string, string>, gtin: string, raw: string): ParsedFood {
  const unit = normalizeUnit(f.servingSizeUnit ?? "");
  const basis = unit?.kind === "volume" ? "volume" : "mass";
  const servingAmount = f.servingSize && unit ? f.servingSize * unit.factor : null;
  const nutrients = new Map<string, number>();
  // Priority order within the map was applied at load; the first number seen per code wins.
  const seen = new Set<string>();
  for (const n of f.foodNutrients ?? []) {
    const code = n.nutrientNumber ? numberToCode.get(n.nutrientNumber) : undefined;
    if (!code || n.value == null || seen.has(code)) continue;
    // Energy in kJ (268) is not mapped; 208 is kcal.
    nutrients.set(code, n.value);
    seen.add(code);
  }
  fillEnergy(nutrients);
  return {
    name: titleCase(f.description),
    brand: f.brandName ? titleCase(f.brandName) : f.brandOwner ?? null,
    category: f.brandedFoodCategory ?? null,
    basis,
    serving: {
      g: basis === "mass" ? servingAmount : null,
      ml: basis === "volume" ? servingAmount : null,
      label: f.householdServingFullText?.toLowerCase() ?? null,
    },
    nutrients,
    aliases: [
      { kind: "gtin14", value: gtin, is_primary: true },
      ...(f.gtinUpc && f.gtinUpc !== gtin ? [{ kind: "gtin_raw", value: f.gtinUpc, is_primary: false }] : []),
      ...(raw !== gtin && raw !== f.gtinUpc ? [{ kind: "gtin_raw", value: raw, is_primary: false }] : []),
      { kind: "fdc_id", value: String(f.fdcId), is_primary: false },
    ],
    source: "fdc",
    quality: 4,
    flags: ["looked_up"],
  };
}

interface OffProduct {
  code: string;
  product_name?: string;
  brands?: string;
  quantity?: string;
  serving_size?: string;
  serving_quantity?: number | string;
  serving_quantity_unit?: string;
  categories_tags?: string[];
  nutriments?: Record<string, number | string>;
}

async function fetchOff(gtin: string, raw: string): Promise<ParsedFood | null> {
  const code = gtin.startsWith("0") ? gtin.replace(/^0+(?=\d{8,})/, "") : gtin;
  const fields = "code,product_name,brands,quantity,serving_size,serving_quantity,serving_quantity_unit,categories_tags,nutriments";
  const body = (await getJson(`https://world.openfoodfacts.org/api/v2/product/${code}.json?fields=${fields}`)) as { status?: number; product?: OffProduct } | null;
  if (!body?.product || body.status === 0) return null;
  return parseOff(body.product, offMap ?? new Map(), gtin, raw);
}

export function parseOff(p: OffProduct, keyMap: Map<string, { code: string; factor: number }>, gtin: string, raw: string): ParsedFood | null {
  const nm = p.nutriments ?? {};
  const nutrients = new Map<string, number>();
  for (const [key, { code, factor }] of keyMap) {
    const v = Number(nm[`${key}_100g`]);
    if (nm[`${key}_100g`] !== undefined && Number.isFinite(v)) nutrients.set(code, v * factor);
  }
  if (!nutrients.has("energy") && nm["energy-kj_100g"] !== undefined) nutrients.set("energy", Number(nm["energy-kj_100g"]) / 4.184);
  fillEnergy(nutrients);
  if (nutrients.size === 0) return null;
  const isVolume = /\b\d+([.,]\d+)?\s*(ml|cl|dl|l|fl\.? ?oz)\b/i.test(p.quantity ?? "") || (p.serving_quantity_unit ?? "").toLowerCase() === "ml";
  const sq = Number(p.serving_quantity);
  return {
    name: p.product_name?.trim() || `Product ${p.code}`,
    brand: p.brands?.split(",")[0]?.trim() || null,
    category: p.categories_tags?.at(-1)?.replace(/^[a-z]{2}:/, "") ?? null,
    basis: isVolume ? "volume" : "mass",
    serving: { g: !isVolume && sq > 0 ? sq : null, ml: isVolume && sq > 0 ? sq : null, label: p.serving_size ?? null },
    nutrients,
    aliases: [
      { kind: "gtin14", value: gtin, is_primary: true },
      { kind: "off_code", value: p.code, is_primary: false },
      ...(raw !== gtin && raw !== p.code ? [{ kind: "gtin_raw", value: raw, is_primary: false }] : []),
    ],
    source: "off",
    quality: 5,
    flags: ["looked_up", "crowd_sourced"],
  };
}

function fillEnergy(n: Map<string, number>) {
  if (n.has("energy")) return;
  const e = energyFromMacros({ protein_g: n.get("protein") ?? null, fat_g: n.get("fat") ?? null, carb_g: n.get("carb") ?? null, alcohol_g: n.get("alcohol") ?? null });
  if (e != null) n.set("energy", e);
}

function titleCase(s: string): string {
  if (s !== s.toUpperCase()) return s;
  return s.toLowerCase().replace(/(^|[\s,(/-])([a-z])/g, (_m, p: string, c: string) => p + c.toUpperCase());
}

export async function storeLookedUp(db: Database, p: ParsedFood): Promise<string> {
  const { byCode } = await nutrientCatalogue(db);
  const col = p.basis === "mass" ? "per_100g" : "per_100ml";
  const energy = p.nutrients.get("energy") ?? null;
  return db.transaction().execute(async (trx) => {
    const food = await trx
      .insertInto("food")
      .values({
        kind: "branded",
        name: p.name.slice(0, 500),
        brand: p.brand,
        category: p.category,
        source_id: p.source,
        source_quality: p.quality,
        reported_basis: p.basis,
        energy_kcal_per_100g: p.basis === "mass" && energy != null ? String(energy) : null,
        energy_kcal_per_100ml: p.basis === "volume" && energy != null ? String(energy) : null,
        energy_method: energy == null ? null : "reported",
        default_serving_g: p.serving.g == null ? null : String(p.serving.g),
        default_serving_ml: p.serving.ml == null ? null : String(p.serving.ml),
        serving_label: p.serving.label,
        flags: p.flags,
        source_group: `${p.source}:gtin:${p.aliases[0]!.value}`,
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    const rows = [...p.nutrients].filter(([code]) => byCode.has(code)).map(([code, v]) => ({ food_id: food.id, nutrient_id: byCode.get(code)!.id, [col]: String(v), derivation: p.source === "off" ? "off_label" : "label" }));
    if (rows.length) await trx.insertInto("food_nutrient").values(rows).execute();
    const aliases = [...new Map(p.aliases.map((a) => [`${a.kind}:${a.value}`, a])).values()];
    await trx.insertInto("food_alias").values(aliases.map((a) => ({ food_id: food.id, ...a }))).execute();
    if (p.serving.g || p.serving.ml) {
      await trx
        .insertInto("food_portion")
        .values({ food_id: food.id, label: p.serving.label || "1 serving", amount: "1", gram_weight: p.serving.g == null ? null : String(p.serving.g), volume_ml: p.serving.ml == null ? null : String(p.serving.ml) })
        .execute();
    }
    return food.id;
  });
}
