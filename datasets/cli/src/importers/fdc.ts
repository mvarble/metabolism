/**
 * FDC Foundation / SR Legacy / FNDDS importer (SPEC §6.4, research usda-fdc.md).
 *
 * The archive is COPY'd into a staging schema, transformed in one transaction and
 * published together with a dataset_release row. A failure leaves the live
 * catalogue untouched.
 */
import { energyFromMacros, type AtwaterFactors } from "@metabolism/nutrition";
import type pg from "pg";
import { uuidv7 } from "uuidv7";
import type { Manifest } from "../manifest.js";
import { createStagingSchema, dropStagingSchema, ident, stageCsv, stagingSchema } from "../stage.js";
import { densityFromPortions, normalizePortion, type FdcKind, type NormalizedPortion } from "./fdc-portions.js";

interface KindConfig {
  dataType: string;
  foodKind: "generic" | "survey";
  quality: number;
  keyKind: "fdc_id" | "fdc_nbr";
  groupTable: string;
  groupCol: string;
  groupAlias: "ndb_number" | "fndds_code";
  categoryJoin: string;
  members: string[];
  optionalMembers: string[];
}

const KINDS: Record<FdcKind, KindConfig> = {
  foundation: {
    dataType: "foundation_food",
    foodKind: "generic",
    quality: 1,
    keyKind: "fdc_id",
    groupTable: "foundation_food",
    groupCol: "ndb_number",
    groupAlias: "ndb_number",
    categoryJoin: "LEFT JOIN {s}.food_category c ON c.id = f.food_category_id",
    members: ["food.csv", "food_nutrient.csv", "nutrient.csv", "food_portion.csv", "measure_unit.csv", "foundation_food.csv", "food_category.csv"],
    optionalMembers: ["food_nutrient_conversion_factor.csv", "food_calorie_conversion_factor.csv"],
  },
  sr_legacy: {
    dataType: "sr_legacy_food",
    foodKind: "generic",
    quality: 2,
    keyKind: "fdc_id",
    groupTable: "sr_legacy_food",
    groupCol: "ndb_number",
    groupAlias: "ndb_number",
    categoryJoin: "LEFT JOIN {s}.food_category c ON c.id = f.food_category_id",
    members: ["food.csv", "food_nutrient.csv", "nutrient.csv", "food_portion.csv", "measure_unit.csv", "sr_legacy_food.csv", "food_category.csv"],
    optionalMembers: ["food_nutrient_conversion_factor.csv", "food_calorie_conversion_factor.csv"],
  },
  fndds: {
    dataType: "survey_fndds_food",
    foodKind: "survey",
    quality: 3,
    keyKind: "fdc_nbr",
    groupTable: "survey_fndds_food",
    groupCol: "food_code",
    groupAlias: "fndds_code",
    categoryJoin:
      "LEFT JOIN (SELECT wweia_food_category AS id, wweia_food_category_description AS description FROM {s}.wweia_food_category) c ON c.id = f.food_category_id",
    members: ["food.csv", "food_nutrient.csv", "nutrient.csv", "food_portion.csv", "measure_unit.csv", "survey_fndds_food.csv", "wweia_food_category.csv"],
    optionalMembers: [],
  },
};

export function fdcKindOf(m: Manifest): FdcKind {
  switch (m.kind) {
    case "fdc_foundation":
      return "foundation";
    case "fdc_sr_legacy":
      return "sr_legacy";
    case "fdc_fndds":
      return "fndds";
    default:
      throw new Error(`${m.name} is not an FDC manifest`);
  }
}

export interface ImportStats {
  [k: string]: unknown;
  foods_in_release: number;
  versions_collapsed: number;
  skipped_no_nutrients: number;
  inserted: number;
  unchanged: number;
  superseded: number;
  nutrient_rows: number;
  portions: number;
  aliases: number;
  energy: Record<string, number>;
  density: Record<string, number>;
  coverage: Record<string, number>;
}

interface SrcFood {
  fdc_id: string;
  description: string;
  publication_date: string | null;
  grp: string | null;
  category: string | null;
}

interface NutrientRow {
  fdc_id: string;
  nutrient_id: number;
  amount: string;
  source_key: string;
  derivation_id: string | null;
  data_points: string | null;
}

const ENERGY_METHOD_BY_KEY: Record<string, string> = {
  "2048": "atwater_specific",
  "958": "atwater_specific",
  "2047": "atwater_general",
  "957": "atwater_general",
  "1008": "reported",
  "208": "reported",
};

export interface ImportOptions {
  importerGit: string;
  log?: (s: string) => void;
  /** keep the staging schema for inspection */
  keepStaging?: boolean;
}

export async function importFdc(
  client: pg.ClientBase,
  manifest: Manifest,
  archivePath: string,
  opts: ImportOptions,
): Promise<ImportStats> {
  const log = opts.log ?? (() => {});
  const kind = fdcKindOf(manifest);
  const cfg = KINDS[kind];
  const s = stagingSchema(manifest.name);
  const S = ident(s);

  await client.query("BEGIN");
  try {
    await createStagingSchema(client, s);
    for (const m of cfg.members) {
      const n = await stageCsv(client, s, archivePath, m);
      if (n == null) throw new Error(`${manifest.name}: required member ${m} missing`);
      log(`staged ${m}: ${n} rows`);
    }
    const staged = new Set<string>();
    for (const m of cfg.optionalMembers) {
      const n = await stageCsv(client, s, archivePath, m);
      if (n != null) {
        staged.add(m);
        log(`staged ${m}: ${n} rows`);
      }
    }

    if (kind === "fndds") await assertFnddsNutrientJoin(client, S);

    // 1. Foods of this data type, with their version-group key and category.
    const { rows: src } = await client.query<SrcFood>(
      `SELECT f.fdc_id, f.description, nullif(f.publication_date, '') AS publication_date,
              nullif(g.${cfg.groupCol}, '') AS grp, c.description AS category
         FROM ${S}.food f
         LEFT JOIN ${S}.${cfg.groupTable} g ON g.fdc_id = f.fdc_id
         ${cfg.categoryJoin.replaceAll("{s}", S)}
        WHERE f.data_type = $1`,
      [cfg.dataType],
    );

    // 2. Collapse versions inside the release: same group key → newest wins (research §3.6).
    // Older Foundation versions often lack a foundation_food.csv row (no NDB number);
    // fold them into the NDB group with the same description (67 of 74 in Oct 2026).
    const normDesc = (d: string) => d.trim().toLowerCase();
    const groupByDesc = new Map<string, string>();
    for (const f of src) if (f.grp) groupByDesc.set(normDesc(f.description), `fdc:${kind}:${cfg.groupAlias}:${f.grp}`);
    const groups = new Map<string, SrcFood[]>();
    for (const f of src) {
      const key = f.grp
        ? `fdc:${kind}:${cfg.groupAlias}:${f.grp}`
        : (groupByDesc.get(normDesc(f.description)) ?? `fdc:${kind}:desc:${normDesc(f.description)}`);
      const list = groups.get(key) ?? [];
      list.push(f);
      groups.set(key, list);
    }
    const winners: { key: string; food: SrcFood; older: SrcFood[] }[] = [];
    for (const [key, list] of groups) {
      list.sort((a, b) => (b.publication_date ?? "").localeCompare(a.publication_date ?? "") || Number(b.fdc_id) - Number(a.fdc_id));
      winners.push({ key, food: list[0]!, older: list.slice(1) });
    }
    const winnerIds = winners.map((w) => w.food.fdc_id);
    log(`${src.length} ${cfg.dataType} rows → ${winners.length} distinct foods`);

    // 3. Canonical nutrients (lowest priority mapping present wins).
    const { rows: nutRows } = await client.query<NutrientRow>(
      `SELECT DISTINCT ON (fn.fdc_id, m.nutrient_id)
              fn.fdc_id, m.nutrient_id, (fn.amount::numeric * m.factor)::text AS amount, m.source_key,
              nullif(fn.derivation_id, '') AS derivation_id, nullif(fn.data_points, '') AS data_points
         FROM ${S}.food_nutrient fn
         JOIN nutrient_source_map m
           ON m.source_id = 'fdc' AND m.key_kind = $1 AND m.source_key = fn.nutrient_id
        WHERE fn.fdc_id = ANY($2) AND coalesce(fn.amount, '') <> ''
        ORDER BY fn.fdc_id, m.nutrient_id, m.priority`,
      [cfg.keyKind, winnerIds],
    );
    const { rows: nutrientCatalogue } = await client.query<{ id: number; code: string }>(`SELECT id, code FROM nutrient`);
    const codeOf = new Map(nutrientCatalogue.map((n) => [n.id, n.code]));
    const idOf = new Map(nutrientCatalogue.map((n) => [n.code, n.id]));
    const byFood = new Map<string, Map<string, NutrientRow>>();
    for (const r of nutRows) {
      const m = byFood.get(r.fdc_id) ?? new Map<string, NutrientRow>();
      m.set(codeOf.get(r.nutrient_id)!, r);
      byFood.set(r.fdc_id, m);
    }

    // Specific gravity (nutrient 1024) and food-specific calorie factors.
    const sg = new Map<string, number>();
    if (cfg.keyKind === "fdc_id") {
      const { rows } = await client.query<{ fdc_id: string; amount: string }>(
        `SELECT fdc_id, amount FROM ${S}.food_nutrient WHERE nutrient_id = '1024' AND fdc_id = ANY($1) AND coalesce(amount, '') <> ''`,
        [winnerIds],
      );
      for (const r of rows) sg.set(r.fdc_id, Number(r.amount));
    }
    const factors = new Map<string, AtwaterFactors>();
    if (staged.has("food_nutrient_conversion_factor.csv") && staged.has("food_calorie_conversion_factor.csv")) {
      const { rows } = await client.query<{ fdc_id: string; p: string; f: string; c: string }>(
        `SELECT cf.fdc_id, ccf.protein_value AS p, ccf.fat_value AS f, ccf.carbohydrate_value AS c
           FROM ${S}.food_nutrient_conversion_factor cf
           JOIN ${S}.food_calorie_conversion_factor ccf ON ccf.food_nutrient_conversion_factor_id = cf.id
          WHERE cf.fdc_id = ANY($1)
            AND coalesce(ccf.protein_value, '') <> '' AND coalesce(ccf.fat_value, '') <> '' AND coalesce(ccf.carbohydrate_value, '') <> ''`,
        [winnerIds],
      );
      for (const r of rows) factors.set(r.fdc_id, { protein: Number(r.p), fat: Number(r.f), carbohydrate: Number(r.c) });
    }

    // 4. Portions.
    const { rows: portionRows } = await client.query<{
      fdc_id: string;
      amount: string | null;
      unit_name: string | null;
      portion_description: string | null;
      modifier: string | null;
      gram_weight: string | null;
      id: string;
    }>(
      `SELECT p.fdc_id, p.amount, mu.name AS unit_name, p.portion_description, p.modifier, p.gram_weight, p.id
         FROM ${S}.food_portion p
         LEFT JOIN ${S}.measure_unit mu ON mu.id = p.measure_unit_id
        WHERE p.fdc_id = ANY($1)
        ORDER BY p.fdc_id, nullif(p.seq_num, '')::numeric NULLS LAST, p.id::bigint`,
      [winnerIds],
    );
    const portionsByFood = new Map<string, (NormalizedPortion & { source_key: string })[]>();
    for (const r of portionRows) {
      const p = normalizePortion(kind, r);
      if (!p) continue;
      const list = portionsByFood.get(r.fdc_id) ?? [];
      list.push({ ...p, source_key: r.id });
      portionsByFood.set(r.fdc_id, list);
    }

    // 5. Compare with what's already live: unchanged / superseded / new.
    const keys = winners.map((w) => w.key);
    const { rows: live } = await client.query<{ id: string; source_group: string; fdc_id: string }>(
      `SELECT f.id, f.source_group, a.value AS fdc_id
         FROM food f
         JOIN food_alias a ON a.food_id = f.id AND a.kind = 'fdc_id' AND a.is_primary
        WHERE f.source_id = 'fdc' AND f.is_current AND f.source_group = ANY($1)`,
      [keys],
    );
    const liveByKey = new Map(live.map((l) => [l.source_group, l]));

    const release = await client.query<{ id: string }>(
      `INSERT INTO dataset_release (source_id, name, released_on, manifest, sha256, importer_git, stats)
       VALUES ($1, $2, $3, $4, $5, $6, '{}'::jsonb) RETURNING id`,
      [manifest.source, manifest.name, manifest.released_on ?? null, JSON.stringify(manifest), manifest.sha256, opts.importerGit],
    );
    const releaseId = release.rows[0]!.id;

    const stats: ImportStats = {
      foods_in_release: src.length,
      versions_collapsed: src.length - winners.length,
      skipped_no_nutrients: 0,
      inserted: 0,
      unchanged: 0,
      superseded: 0,
      nutrient_rows: 0,
      portions: 0,
      aliases: 0,
      energy: {},
      density: {},
      coverage: {},
    };

    const foodCols = {
      id: [] as string[], kind: [] as string[], name: [] as string[], category: [] as (string | null)[],
      density: [] as (number | null)[], density_source: [] as (string | null)[],
      energy: [] as (number | null)[], energy_method: [] as (string | null)[],
      source_group: [] as string[], supersedes: [] as (string | null)[],
    };
    const fn = { food: [] as string[], nutrient: [] as number[], per_100g: [] as string[], source_key: [] as string[], derivation: [] as (string | null)[], data_points: [] as (number | null)[] };
    const al = { food: [] as string[], kind: [] as string[], value: [] as string[], primary: [] as boolean[] };
    const po = { food: [] as string[], label: [] as string[], amount: [] as number[], unit: [] as (string | null)[], gram: [] as (number | null)[], vol: [] as (number | null)[], order: [] as number[], source_key: [] as string[] };
    const supersededIds: string[] = [];
    const coverageCount: Record<string, number> = {};

    for (const w of winners) {
      const nuts = byFood.get(w.food.fdc_id);
      if (!nuts || nuts.size === 0) {
        stats.skipped_no_nutrients++;
        continue;
      }
      const existing = liveByKey.get(w.key);
      if (existing && existing.fdc_id === w.food.fdc_id) {
        stats.unchanged++;
        continue;
      }
      const id = uuidv7();
      if (existing) {
        supersededIds.push(existing.id);
        stats.superseded++;
      } else {
        stats.inserted++;
      }

      // Energy: reported/Atwater value, else computed from macros (research §3.2).
      let energy: number | null = null;
      let energyMethod: string | null = null;
      const e = nuts.get("energy");
      if (e) {
        energy = Number(e.amount);
        energyMethod = ENERGY_METHOD_BY_KEY[e.source_key] ?? "reported";
      } else {
        const v = (code: string) => (nuts.has(code) ? Number(nuts.get(code)!.amount) : null);
        const f = factors.get(w.food.fdc_id);
        const computed = energyFromMacros({ protein_g: v("protein"), fat_g: v("fat"), carb_g: v("carb"), alcohol_g: v("alcohol") }, f);
        if (computed != null) {
          energy = Math.round(computed * 1000) / 1000;
          energyMethod = f ? "atwater_specific" : "computed_4_9_4";
          nuts.set("energy", {
            fdc_id: w.food.fdc_id,
            nutrient_id: idOf.get("energy")!,
            amount: String(energy),
            source_key: f ? "computed:food_calorie_conversion_factor" : "computed:4-9-4",
            derivation_id: null,
            data_points: null,
          });
        }
      }
      stats.energy[energyMethod ?? "none"] = (stats.energy[energyMethod ?? "none"] ?? 0) + 1;

      const portions = portionsByFood.get(w.food.fdc_id) ?? [];
      let density: number | null = null;
      let densitySource: string | null = null;
      const g = sg.get(w.food.fdc_id);
      if (g && g > 0.05 && g < 3) {
        density = g;
        densitySource = "fdc_specific_gravity";
      } else {
        density = densityFromPortions(portions);
        if (density != null) densitySource = "fdc_portion";
      }
      if (density != null) density = Math.round(density * 100000) / 100000;
      stats.density[densitySource ?? "none"] = (stats.density[densitySource ?? "none"] ?? 0) + 1;

      foodCols.id.push(id);
      foodCols.kind.push(cfg.foodKind);
      foodCols.name.push(w.food.description.trim());
      foodCols.category.push(w.food.category);
      foodCols.density.push(density);
      foodCols.density_source.push(densitySource);
      foodCols.energy.push(energy);
      foodCols.energy_method.push(energyMethod);
      foodCols.source_group.push(w.key);
      foodCols.supersedes.push(existing?.id ?? null);

      for (const [code, r] of nuts) {
        fn.food.push(id);
        fn.nutrient.push(idOf.get(code)!);
        fn.per_100g.push(r.amount);
        fn.source_key.push(r.source_key);
        fn.derivation.push(r.derivation_id ? `fdc_derivation:${r.derivation_id}` : r.source_key.startsWith("computed") ? "computed" : null);
        fn.data_points.push(r.data_points != null && /^\d+$/.test(r.data_points) ? Number(r.data_points) : null);
        coverageCount[code] = (coverageCount[code] ?? 0) + 1;
      }

      const pushAlias = (kind: string, value: string, primary: boolean) => {
        al.food.push(id);
        al.kind.push(kind);
        al.value.push(value);
        al.primary.push(primary);
      };
      pushAlias("fdc_id", w.food.fdc_id, true);
      for (const o of w.older) pushAlias("fdc_id", o.fdc_id, false);
      if (w.food.grp) pushAlias(cfg.groupAlias, w.food.grp, false);

      portions.forEach((p, i) => {
        po.food.push(id);
        po.label.push(p.label);
        po.amount.push(p.amount);
        po.unit.push(p.unit);
        po.gram.push(p.gram_weight);
        po.vol.push(p.volume_ml);
        po.order.push(i);
        po.source_key.push(p.source_key);
      });
    }

    // 6. Write.
    if (supersededIds.length) {
      await client.query(`UPDATE food SET is_current = false WHERE id = ANY($1)`, [supersededIds]);
    }
    await client.query(
      `INSERT INTO food (id, kind, name, category, release_id, source_id, source_quality, reported_basis,
                         density_g_per_ml, density_source, energy_kcal_per_100g, energy_method, source_group, supersedes_id)
       SELECT u.id, u.kind::food_kind, u.name, u.category, $11, 'fdc', $12, 'mass',
              u.density, u.density_source, u.energy, u.energy_method, u.source_group, u.supersedes
         FROM unnest($1::uuid[], $2::text[], $3::text[], $4::text[], $5::numeric[], $6::text[], $7::numeric[], $8::text[], $9::text[], $10::uuid[])
           AS u(id, kind, name, category, density, density_source, energy, energy_method, source_group, supersedes)`,
      [foodCols.id, foodCols.kind, foodCols.name, foodCols.category, foodCols.density, foodCols.density_source,
       foodCols.energy, foodCols.energy_method, foodCols.source_group, foodCols.supersedes, releaseId, cfg.quality],
    );
    for (let i = 0; i < fn.food.length; i += 20000) {
      const sl = <T>(a: T[]) => a.slice(i, i + 20000);
      await client.query(
        `INSERT INTO food_nutrient (food_id, nutrient_id, per_100g, source_key, derivation, data_points)
         SELECT * FROM unnest($1::uuid[], $2::smallint[], $3::numeric[], $4::text[], $5::text[], $6::int[])`,
        [sl(fn.food), sl(fn.nutrient), sl(fn.per_100g), sl(fn.source_key), sl(fn.derivation), sl(fn.data_points)],
      );
    }
    await client.query(
      `INSERT INTO food_alias (food_id, kind, value, is_primary)
       SELECT * FROM unnest($1::uuid[], $2::text[], $3::text[], $4::bool[]) ON CONFLICT DO NOTHING`,
      [al.food, al.kind, al.value, al.primary],
    );
    for (let i = 0; i < po.food.length; i += 20000) {
      const sl = <T>(a: T[]) => a.slice(i, i + 20000);
      await client.query(
        `INSERT INTO food_portion (food_id, label, amount, unit, gram_weight, volume_ml, sort_order, source_key)
         SELECT * FROM unnest($1::uuid[], $2::text[], $3::numeric[], $4::text[], $5::numeric[], $6::numeric[], $7::smallint[], $8::text[])`,
        [sl(po.food), sl(po.label), sl(po.amount), sl(po.unit), sl(po.gram), sl(po.vol), sl(po.order), sl(po.source_key)],
      );
    }

    stats.nutrient_rows = fn.food.length;
    stats.portions = po.food.length;
    stats.aliases = al.food.length;
    const written = foodCols.id.length;
    for (const [code, n] of Object.entries(coverageCount)) stats.coverage[code] = written ? Math.round((n / written) * 1000) / 1000 : 0;

    await client.query(`UPDATE dataset_release SET stats = $2 WHERE id = $1`, [releaseId, JSON.stringify(stats)]);
    if (!opts.keepStaging) await dropStagingSchema(client, s);
    await client.query("COMMIT");
    return stats;
  } catch (e) {
    await client.query("ROLLBACK");
    throw e;
  }
}

/** FNDDS stores nutrient *numbers* in food_nutrient.nutrient_id (research §3.1). Fail loudly if that changes. */
async function assertFnddsNutrientJoin(client: pg.ClientBase, S: string): Promise<void> {
  const { rows } = await client.query<{ by_nbr: string; by_id: string; total: string }>(
    `SELECT count(*) FILTER (WHERE n_nbr.nutrient_nbr IS NOT NULL)::text AS by_nbr,
            count(*) FILTER (WHERE n_id.id IS NOT NULL)::text AS by_id,
            count(*)::text AS total
       FROM (SELECT nutrient_id FROM ${S}.food_nutrient LIMIT 200000) fn
       LEFT JOIN (SELECT DISTINCT nutrient_nbr FROM ${S}.nutrient) n_nbr ON n_nbr.nutrient_nbr = fn.nutrient_id
       LEFT JOIN (SELECT DISTINCT id FROM ${S}.nutrient) n_id ON n_id.id = fn.nutrient_id`,
  );
  const r = rows[0]!;
  const total = Number(r.total);
  const share = total ? Number(r.by_nbr) / total : 0;
  if (share < 0.95) {
    throw new Error(
      `FNDDS food_nutrient.nutrient_id no longer looks like nutrient numbers (${(share * 100).toFixed(1)}% match by number, ` +
        `${((Number(r.by_id) / Math.max(1, total)) * 100).toFixed(1)}% by id). Update the importer before proceeding.`,
    );
  }
}
