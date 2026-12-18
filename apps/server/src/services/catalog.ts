import type { Db } from '@metabolism/db';

export interface NutrientInfo {
  id: number;
  code: string;
  name: string;
  unit: string;
  category: string;
  sort_order: number;
  is_core: boolean;
}

let cache: { byId: Map<number, NutrientInfo>; byCode: Map<string, NutrientInfo>; list: NutrientInfo[] } | null = null;

export async function nutrients(db: Db) {
  if (!cache) {
    const list = await db.selectFrom('nutrient').selectAll().orderBy('sort_order').execute();
    cache = { list, byId: new Map(list.map((n) => [n.id, n])), byCode: new Map(list.map((n) => [n.code, n])) };
  }
  return cache;
}

export function resetCatalogCache() {
  cache = null;
}

/** Core nutrients with their stats key names (units in keys, SPEC §11). */
export const CORE_KEYS: Record<string, string> = {
  energy: 'energy_kcal',
  protein: 'protein_g',
  fat: 'fat_g',
  sat_fat: 'sat_fat_g',
  carb: 'carb_g',
  fiber: 'fiber_g',
  sugars: 'sugars_g',
  added_sugars: 'added_sugars_g',
  sodium: 'sodium_mg',
  alcohol: 'alcohol_g',
};

export function keyFor(n: { code: string; unit: string }): string {
  return CORE_KEYS[n.code] ?? `${n.code}_${n.unit}`;
}
