import { round, sumWithCoverage } from "@metabolism/nutrition";
import type { Transaction } from "kysely";
import type { DB } from "@metabolism/db";
import { num, type Database } from "../db.js";
import { notFound, unprocessable } from "../errors.js";
import { localMinutes } from "../time.js";
import { computeItem, loadFoods, usableFor, type ComputedItem, type ItemInput } from "./foods.js";

export type MealSlot = "breakfast" | "lunch" | "dinner" | "snack" | "other";

/** Slot from local time of day when the client doesn't say (`meals:quick`). */
export function inferSlot(minutes: number): MealSlot {
  if (minutes >= 4 * 60 && minutes < 11 * 60) return "breakfast";
  if (minutes >= 11 * 60 && minutes < 15 * 60) return "lunch";
  if (minutes >= 17 * 60 && minutes < 22 * 60) return "dinner";
  return "snack";
}

export function slotFor(at: Date, tz: string): MealSlot {
  return inferSlot(localMinutes(at, tz));
}

/** Resolve and compute items for an owner; throws 422 with the item index on the first problem. */
export async function computeItems(db: Database, ownerId: string, items: ItemInput[], offset = 0): Promise<ComputedItem[]> {
  const foods = await loadFoods(db, items.map((i) => i.food_id));
  return items.map((it, i) => {
    const f = foods.get(it.food_id);
    if (!f || !usableFor(f, ownerId)) throw unprocessable("unknown_food", `Item ${i + offset}: food ${it.food_id} not found`, { item: i + offset });
    return computeItem(f, it, i + offset);
  });
}

const s = (v: number | null) => (v == null ? null : String(v));

export async function insertItems(trx: Transaction<DB> | Database, mealId: string, items: ComputedItem[], startPosition: number) {
  if (items.length === 0) return;
  await trx
    .insertInto("meal_item")
    .values(
      items.map((it, i) => ({
        meal_id: mealId,
        position: startPosition + i,
        food_id: it.food_id,
        entered_amount: String(it.entered_amount),
        entered_unit: it.entered_unit,
        portion_id: it.portion_id,
        mass_g: s(it.mass_g),
        volume_ml: s(it.volume_ml),
        energy_kcal: s(it.energy_kcal),
        protein_g: s(it.protein_g),
        fat_g: s(it.fat_g),
        carb_g: s(it.carb_g),
        fiber_g: s(it.fiber_g),
        alcohol_g: s(it.alcohol_g),
      })),
    )
    .execute();
}

const MACROS = ["energy_kcal", "protein_g", "fat_g", "carb_g", "fiber_g", "alcohol_g"] as const;

export interface PresentedItem {
  id: string;
  position: number;
  food: { id: string; name: string; brand: string | null; kind: string; source: string; is_current: boolean };
  entered: { amount: number; unit: string | null; portion_id: string | null; portion_label: string | null };
  mass_g: number | null;
  volume_ml: number | null;
  energy_kcal: number | null;
  protein_g: number | null;
  fat_g: number | null;
  carb_g: number | null;
  fiber_g: number | null;
  alcohol_g: number | null;
}

export function totals(items: Pick<PresentedItem, (typeof MACROS)[number] | "mass_g">[]) {
  const out: Record<string, number | null> = {};
  const coverage: Record<string, number> = {};
  for (const m of MACROS) {
    const r = sumWithCoverage(items.map((i) => ({ amount: i[m], energy_kcal: i.energy_kcal, mass_g: i.mass_g })));
    out[m] = round(r.value, 1);
    if (r.coverage != null && r.coverage < 1) coverage[m] = round(r.coverage, 2)!;
  }
  return { ...out, coverage };
}

export async function loadMeals(db: Database, userId: string, where: { from?: string; to?: string; ids?: string[]; includeDeleted?: boolean }) {
  let q = db
    .selectFrom("meal")
    .leftJoin("app_user", "app_user.id", "meal.created_by")
    .select([
      "meal.id",
      "meal.occurred_at",
      "meal.local_date",
      "meal.tz",
      "meal.slot",
      "meal.note",
      "meal.source",
      "app_user.handle as created_by",
      "meal.created_at",
      "meal.updated_at",
      "meal.deleted_at",
    ])
    .where("meal.user_id", "=", userId)
    .orderBy("meal.occurred_at");
  if (!where.includeDeleted) q = q.where("meal.deleted_at", "is", null);
  if (where.from) q = q.where("meal.local_date", ">=", where.from);
  if (where.to) q = q.where("meal.local_date", "<=", where.to);
  if (where.ids) q = q.where("meal.id", "in", where.ids.length ? where.ids : ["00000000-0000-0000-0000-000000000000"]);
  const meals = await q.execute();
  if (meals.length === 0) return [];
  const items = await db
    .selectFrom("meal_item")
    .innerJoin("food", "food.id", "meal_item.food_id")
    .leftJoin("food_portion", "food_portion.id", "meal_item.portion_id")
    .select([
      "meal_item.id",
      "meal_item.meal_id",
      "meal_item.position",
      "food.id as food_id",
      "food.name",
      "food.brand",
      "food.kind",
      "food.source_id",
      "food.is_current",
      "meal_item.entered_amount",
      "meal_item.entered_unit",
      "meal_item.portion_id",
      "food_portion.label as portion_label",
      "meal_item.mass_g",
      "meal_item.volume_ml",
      "meal_item.energy_kcal",
      "meal_item.protein_g",
      "meal_item.fat_g",
      "meal_item.carb_g",
      "meal_item.fiber_g",
      "meal_item.alcohol_g",
    ])
    .where("meal_item.meal_id", "in", meals.map((m) => m.id))
    .orderBy("meal_item.meal_id")
    .orderBy("meal_item.position")
    .execute();
  const byMeal = new Map<string, PresentedItem[]>();
  for (const r of items) {
    const list = byMeal.get(r.meal_id) ?? [];
    list.push({
      id: r.id,
      position: r.position,
      food: { id: r.food_id, name: r.name, brand: r.brand, kind: r.kind, source: r.source_id, is_current: r.is_current },
      entered: {
        amount: num(r.entered_amount)!,
        unit: r.entered_unit.startsWith("portion:") ? null : r.entered_unit,
        portion_id: r.portion_id,
        portion_label: r.portion_label,
      },
      mass_g: round(num(r.mass_g), 2),
      volume_ml: round(num(r.volume_ml), 2),
      energy_kcal: round(num(r.energy_kcal), 1),
      protein_g: round(num(r.protein_g), 2),
      fat_g: round(num(r.fat_g), 2),
      carb_g: round(num(r.carb_g), 2),
      fiber_g: round(num(r.fiber_g), 2),
      alcohol_g: round(num(r.alcohol_g), 2),
    });
    byMeal.set(r.meal_id, list);
  }
  return meals.map((m) => {
    const its = byMeal.get(m.id) ?? [];
    return { ...m, items: its, totals: totals(its) };
  });
}

export async function loadMeal(db: Database, userId: string, id: string) {
  const [m] = await loadMeals(db, userId, { ids: [id] });
  if (!m) throw notFound("Meal");
  return m;
}
