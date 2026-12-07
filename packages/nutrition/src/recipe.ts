/**
 * Recipe math (SPEC §7.3).
 */
import { nutrientAmount, type NutrientDensity, type ResolvedQuantity } from "./quantity.js";

export interface RecipeComponentInput {
  quantity: ResolvedQuantity;
  density_g_per_ml: number | null;
  /** nutrient code -> densities. Absent code = unknown for this component. */
  nutrients: Record<string, NutrientDensity>;
}

export interface RecipeNutrientResult {
  per_100g: number;
  /** share of the recipe's total mass for which the value was known (1 = complete) */
  coverage: number;
}

export interface RecipeResult {
  total_mass_g: number;
  yield_g: number;
  nutrients: Record<string, RecipeNutrientResult>;
  /** components whose mass couldn't be determined (volume-only without density) */
  unresolved_components: number[];
}

/**
 * Sum component nutrients and express per 100 g of the finished recipe.
 * Each component must resolve to a mass (a volume needs the component's density).
 */
export function computeRecipe(components: RecipeComponentInput[], yieldG?: number | null): RecipeResult {
  const masses: (number | null)[] = components.map((c) => {
    if (c.quantity.mass_g != null) return c.quantity.mass_g;
    if (c.quantity.volume_ml != null && c.density_g_per_ml) return c.quantity.volume_ml * c.density_g_per_ml;
    return null;
  });
  const unresolved = masses.flatMap((m, i) => (m == null ? [i] : []));
  const totalMass = masses.reduce<number>((s, m) => s + (m ?? 0), 0);
  const yieldMass = yieldG && yieldG > 0 ? yieldG : totalMass;

  const codes = new Set(components.flatMap((c) => Object.keys(c.nutrients)));
  const nutrients: Record<string, RecipeNutrientResult> = {};
  for (const code of codes) {
    let sum = 0;
    let knownMass = 0;
    components.forEach((c, i) => {
      const d = c.nutrients[code];
      if (!d) return;
      const amt = nutrientAmount(d, c.quantity, c.density_g_per_ml);
      if (amt == null) return;
      sum += amt;
      knownMass += masses[i] ?? 0;
    });
    if (yieldMass > 0 && knownMass > 0) {
      nutrients[code] = { per_100g: (sum / yieldMass) * 100, coverage: totalMass > 0 ? Math.min(1, knownMass / totalMass) : 0 };
    }
  }
  return { total_mass_g: totalMass, yield_g: yieldMass, nutrients, unresolved_components: unresolved };
}
