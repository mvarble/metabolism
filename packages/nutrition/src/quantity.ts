/**
 * Quantity resolution and per-item nutrient math (SPEC §7.1, §7.2).
 */
import { normalizeUnit } from "./units.js";

export interface Portion {
  /** amount of the household measure this portion row describes (e.g. 0.5 for "1/2 cup") */
  amount: number;
  gram_weight: number | null;
  volume_ml: number | null;
}

export interface ResolvedQuantity {
  mass_g: number | null;
  volume_ml: number | null;
}

export type QuantityError =
  | { code: "unknown_unit"; unit: string }
  | { code: "needs_density"; have: "mass" | "volume"; need: "mass" | "volume" }
  | { code: "invalid_amount" }
  | { code: "portion_without_quantity" };

export type Result<T, E> = { ok: true; value: T } | { ok: false; error: E };

export interface QuantityInput {
  amount: number;
  /** a unit string ("g", "cup", ...) — ignored when `portion` is given */
  unit?: string | null;
  portion?: Portion | null;
}

/**
 * Resolve user input into grams and/or millilitres.
 *
 * Density is used to fill the other dimension when known. Without a density the
 * result has exactly one of mass/volume set.
 */
export function resolveQuantity(
  input: QuantityInput,
  density_g_per_ml: number | null,
): Result<ResolvedQuantity, QuantityError> {
  if (!Number.isFinite(input.amount) || input.amount <= 0) {
    return { ok: false, error: { code: "invalid_amount" } };
  }
  let mass: number | null = null;
  let volume: number | null = null;

  if (input.portion) {
    const p = input.portion;
    const per = input.amount / (p.amount > 0 ? p.amount : 1);
    if (p.gram_weight != null) mass = p.gram_weight * per;
    if (p.volume_ml != null) volume = p.volume_ml * per;
    if (mass == null && volume == null) return { ok: false, error: { code: "portion_without_quantity" } };
  } else {
    const n = normalizeUnit(input.unit ?? "");
    if (!n) return { ok: false, error: { code: "unknown_unit", unit: input.unit ?? "" } };
    if (n.kind === "mass") mass = input.amount * n.factor;
    else volume = input.amount * n.factor;
  }

  if (density_g_per_ml != null && density_g_per_ml > 0) {
    if (mass == null && volume != null) mass = volume * density_g_per_ml;
    if (volume == null && mass != null) volume = mass / density_g_per_ml;
  }
  return { ok: true, value: { mass_g: mass, volume_ml: volume } };
}

export interface NutrientDensity {
  per_100g: number | null;
  per_100ml: number | null;
}

/**
 * Amount of one nutrient in a resolved quantity (SPEC §7.2). Returns null when
 * the nutrient is unknown on every basis we can reach.
 */
export function nutrientAmount(
  d: NutrientDensity,
  q: ResolvedQuantity,
  density_g_per_ml: number | null,
): number | null {
  if (d.per_100g != null && q.mass_g != null) return (d.per_100g * q.mass_g) / 100;
  if (d.per_100ml != null && q.volume_ml != null) return (d.per_100ml * q.volume_ml) / 100;
  if (density_g_per_ml != null && density_g_per_ml > 0) {
    if (d.per_100g != null && q.volume_ml != null) return (d.per_100g * q.volume_ml * density_g_per_ml) / 100;
    if (d.per_100ml != null && q.mass_g != null) return (d.per_100ml * (q.mass_g / density_g_per_ml)) / 100;
  }
  return null;
}

/**
 * Would logging this food with this kind of quantity work? Used to give a
 * `needs_density` error *before* computing anything (SPEC §7.1 step 5).
 */
export function checkBasisCompatible(
  food: { reported_basis: "mass" | "volume"; density_g_per_ml: number | null },
  q: ResolvedQuantity,
): QuantityError | null {
  if (food.density_g_per_ml != null) return null;
  if (food.reported_basis === "mass" && q.mass_g == null) return { code: "needs_density", have: "volume", need: "mass" };
  if (food.reported_basis === "volume" && q.volume_ml == null) return { code: "needs_density", have: "mass", need: "volume" };
  return null;
}

/** Fill in the missing basis from density for display (marks derived values). */
export function resolveBases(
  d: NutrientDensity,
  density_g_per_ml: number | null,
): { per_100g: { value: number; derived: boolean } | null; per_100ml: { value: number; derived: boolean } | null } {
  const g = d.per_100g != null
    ? { value: d.per_100g, derived: false }
    : d.per_100ml != null && density_g_per_ml
      ? { value: d.per_100ml / density_g_per_ml, derived: true }
      : null;
  const ml = d.per_100ml != null
    ? { value: d.per_100ml, derived: false }
    : d.per_100g != null && density_g_per_ml
      ? { value: d.per_100g * density_g_per_ml, derived: true }
      : null;
  return { per_100g: g, per_100ml: ml };
}
