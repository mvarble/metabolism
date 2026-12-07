/**
 * Coverage-aware aggregation (SPEC §3.4, §10.2).
 */

export interface CoveredValue {
  value: number | null;
  /** energy-weighted share of items for which the value is known, 0..1 (null if nothing was logged) */
  coverage: number | null;
}

export interface CoverageItem {
  /** item amount of the nutrient, null = unknown */
  amount: number | null;
  /** item energy (kcal), null = unknown */
  energy_kcal: number | null;
  /** item mass, used as weight when energy is unknown */
  mass_g: number | null;
}

/**
 * Sum a nutrient over items. NULL never counts as zero; coverage is weighted by
 * energy, falling back to mass when no item has a known energy.
 */
export function sumWithCoverage(items: CoverageItem[]): CoveredValue {
  if (items.length === 0) return { value: null, coverage: null };
  const useEnergy = items.some((i) => i.energy_kcal != null && i.energy_kcal > 0);
  const weight = (i: CoverageItem) => (useEnergy ? (i.energy_kcal ?? 0) : (i.mass_g ?? 0));
  let total = 0;
  let known = 0;
  let sum = 0;
  let any = false;
  for (const i of items) {
    const w = weight(i);
    total += w;
    if (i.amount != null) {
      sum += i.amount;
      known += w;
      any = true;
    }
  }
  const coverage = total > 0 ? known / total : any ? 1 : 0;
  return { value: any ? sum : null, coverage };
}

export function round(n: number | null | undefined, digits = 1): number | null {
  if (n == null || !Number.isFinite(n)) return null;
  const f = 10 ** digits;
  return Math.round(n * f) / f;
}
