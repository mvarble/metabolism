// SPEC §7.2, §7.3, §10.2: nutrient amounts for an item, recipe math, coverage.
import type { Resolved } from './quantity.js';

export interface NutrientDensity {
  per_100g: number | null;
  per_100ml: number | null;
}

/** §7.2. Returns null when the amount is unknown (never 0 for unknown). */
export function nutrientAmount(
  n: NutrientDensity | undefined,
  q: Resolved,
  density_g_per_ml: number | null,
): number | null {
  if (!n) return null;
  if (n.per_100g != null && q.mass_g != null) return (n.per_100g * q.mass_g) / 100;
  if (n.per_100ml != null && q.volume_ml != null) return (n.per_100ml * q.volume_ml) / 100;
  const d = density_g_per_ml;
  if (d != null && d > 0) {
    if (n.per_100g != null && q.volume_ml != null) return (n.per_100g * q.volume_ml * d) / 100;
    if (n.per_100ml != null && q.mass_g != null) return (n.per_100ml * (q.mass_g / d)) / 100;
  }
  return null;
}

/** Fill the other basis from density (read time; SPEC §5.5). */
export function resolveDensity(n: NutrientDensity, density: number | null): {
  per_100g: { value: number; derived: boolean } | null;
  per_100ml: { value: number; derived: boolean } | null;
} {
  const g = n.per_100g != null ? { value: n.per_100g, derived: false } : null;
  const ml = n.per_100ml != null ? { value: n.per_100ml, derived: false } : null;
  if (density != null && density > 0) {
    return {
      per_100g: g ?? (n.per_100ml != null ? { value: n.per_100ml / density, derived: true } : null),
      per_100ml: ml ?? (n.per_100g != null ? { value: n.per_100g * density, derived: true } : null),
    };
  }
  return { per_100g: g, per_100ml: ml };
}

export interface Valued {
  value: number | null;
  /** Fraction (0..1) of the energy (or mass) for which this value is known. */
  coverage: number;
}

/**
 * §10.2 coverage over a set of items. `weight` is each item's energy in kcal
 * (or mass when energy is unknown). Unknown values are excluded from the sum.
 */
export function sumWithCoverage(items: { value: number | null; weight: number | null }[]): Valued {
  let sum = 0;
  let known = 0;
  let total = 0;
  let any = false;
  for (const it of items) {
    const w = it.weight ?? 0;
    total += w;
    if (it.value != null) {
      sum += it.value;
      known += w;
      any = true;
    }
  }
  if (items.length === 0) return { value: 0, coverage: 1 };
  const coverage = total > 0 ? known / total : any ? 1 : 0;
  return { value: any ? sum : null, coverage: Math.round(coverage * 1000) / 1000 };
}

export interface RecipeComponentInput {
  quantity: Resolved;
  density_g_per_ml: number | null;
  nutrients: Record<string, NutrientDensity>;
}

export interface RecipeResult {
  total_mass_g: number | null;
  yield_g: number | null;
  /** per 100 g of finished recipe; partial nutrients carry a covered mass fraction < 1. */
  per_100g: Record<string, { value: number; covered_fraction: number }>;
}

/** §7.3. yield_g defaults to the sum of component masses. */
export function recipeNutrients(
  components: RecipeComponentInput[],
  nutrientCodes: string[],
  yield_g?: number | null,
): RecipeResult {
  let totalMass = 0;
  let massKnown = true;
  for (const c of components) {
    const m = c.quantity.mass_g ?? (c.quantity.volume_ml != null && c.density_g_per_ml ? c.quantity.volume_ml * c.density_g_per_ml : null);
    if (m == null) massKnown = false;
    else totalMass += m;
  }
  const y = yield_g ?? (massKnown ? totalMass : null);
  const per100: RecipeResult['per_100g'] = {};
  if (y && y > 0) {
    for (const code of nutrientCodes) {
      let sum = 0;
      let coveredMass = 0;
      let any = false;
      for (const c of components) {
        const a = nutrientAmount(c.nutrients[code], c.quantity, c.density_g_per_ml);
        const m = c.quantity.mass_g ?? (c.quantity.volume_ml != null && c.density_g_per_ml ? c.quantity.volume_ml * c.density_g_per_ml : 0);
        if (a != null) {
          sum += a;
          coveredMass += m ?? 0;
          any = true;
        }
      }
      if (any) per100[code] = { value: (sum / y) * 100, covered_fraction: totalMass > 0 ? Math.min(1, coveredMass / totalMass) : 1 };
    }
  }
  return { total_mass_g: massKnown ? totalMass : null, yield_g: y, per_100g: per100 };
}

/** 4/9/4 (+7 alcohol) energy estimate, SPEC §6.4. Null unless P, F and C are known. */
export function energyFromMacros(p: number | null, f: number | null, c: number | null, alcohol?: number | null): number | null {
  if (p == null || f == null || c == null) return null;
  return 4 * p + 9 * f + 4 * c + 7 * (alcohol ?? 0);
}
