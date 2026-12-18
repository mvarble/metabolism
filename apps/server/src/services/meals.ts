// Meals (SPEC §5.7, §9.2 Meals, §9.3 payloads).
import type { Db } from '@metabolism/db';
import { uuidv7 } from '@metabolism/db';
import { type EnteredQuantity, nutrientAmount, resolveQuantity, sumWithCoverage } from '@metabolism/nutrition';
import type { Ctx } from '../auth.js';
import { auditWrite } from '../audit.js';
import { badRequest, notFound } from '../errors.js';
import { assertTz, localDate, localHour, slotFor } from '../time.js';
import { type FoodForMath, foodVisibleTo, loadFoodsForMath, quantityProblem } from './foods.js';

export type Slot = 'breakfast' | 'lunch' | 'dinner' | 'snack' | 'other';
export type Source = 'web' | 'ios' | 'api' | 'agent' | 'healthkit' | 'import';

export interface ItemInput extends EnteredQuantity {
  food_id: string;
}

export interface MealInput {
  occurred_at: string;
  tz?: string;
  slot?: Slot;
  note?: string | null;
  items: ItemInput[];
}

const MACROS = [
  ['energy', 'energy_kcal'],
  ['protein', 'protein_g'],
  ['fat', 'fat_g'],
  ['carb', 'carb_g'],
  ['fiber', 'fiber_g'],
  ['alcohol', 'alcohol_g'],
] as const;

export function sourceFor(ctx: Ctx, fallback: Source = 'api'): Source {
  if (ctx.actor.kind === 'agent') return 'agent';
  if (ctx.via === 'session') return 'web';
  return fallback;
}

function buildItem(ownerId: string, foods: Map<string, FoodForMath>, it: ItemInput, i: number) {
  const f = foods.get(it.food_id);
  if (!f || !foodVisibleTo(f, ownerId)) throw badRequest(`items[${i}]: food ${it.food_id} not found`);
  let q;
  try {
    q = resolveQuantity(f, it);
  } catch (e) {
    quantityProblem(e);
  }
  const row: Record<string, number | null> = {};
  for (const [code, col] of MACROS) {
    const a = nutrientAmount(f.nutrients[code], q, f.density_g_per_ml);
    row[col] = a == null ? null : Math.round(a * 1000) / 1000;
  }
  return {
    food_id: f.id,
    entered_amount: it.amount,
    entered_unit: it.portion_id ? 'portion' : (it.unit ?? '').trim().toLowerCase(),
    portion_id: it.portion_id ?? null,
    mass_g: q.mass_g,
    volume_ml: q.volume_ml,
    energy_kcal: row.energy_kcal ?? null,
    protein_g: row.protein_g ?? null,
    fat_g: row.fat_g ?? null,
    carb_g: row.carb_g ?? null,
    fiber_g: row.fiber_g ?? null,
    alcohol_g: row.alcohol_g ?? null,
  };
}

async function buildItems(db: Db, ownerId: string, items: ItemInput[]) {
  const foods = await loadFoodsForMath(db, items.map((i) => i.food_id));
  return items.map((it, i) => buildItem(ownerId, foods, it, i));
}

export async function createMeal(db: Db, ctx: Ctx, owner: { id: string; timezone: string }, input: MealInput, source: Source) {
  if (!input.items.length) throw badRequest('a meal needs at least one item');
  const tz = assertTz(input.tz ?? owner.timezone);
  const at = new Date(input.occurred_at);
  if (Number.isNaN(at.getTime())) throw badRequest('occurred_at is not a valid timestamp');
  const items = await buildItems(db, owner.id, input.items);
  const id = uuidv7();
  await db.transaction().execute(async (tx) => {
    await tx
      .insertInto('meal')
      .values({ id, user_id: owner.id, occurred_at: at, local_date: localDate(at, tz), tz, slot: input.slot ?? slotFor(localHour(at, tz)), note: input.note ?? null, source, created_by: ctx.actor.id })
      .execute();
    await tx.insertInto('meal_item').values(items.map((it, i) => ({ id: uuidv7(), meal_id: id, position: i, ...it }))).execute();
  });
  await auditWrite(db, ctx, owner.id, 'meal.create', id, { items: items.length });
  return getMeal(db, owner.id, id);
}

export async function getMeal(db: Db, ownerId: string, id: string) {
  const meals = await listMeals(db, ownerId, { ids: [id] });
  if (!meals.length) throw notFound('meal');
  return meals[0]!;
}

export async function listMeals(db: Db, ownerId: string, f: { from?: string; to?: string; ids?: string[]; includeDeleted?: boolean }) {
  let q = db
    .selectFrom('meal')
    .selectAll()
    .where('user_id', '=', ownerId)
    .orderBy('occurred_at')
    .orderBy('id');
  if (!f.includeDeleted) q = q.where('deleted_at', 'is', null);
  if (f.ids) q = q.where('id', 'in', f.ids);
  if (f.from) q = q.where('local_date', '>=', f.from);
  if (f.to) q = q.where('local_date', '<=', f.to);
  const meals = await q.execute();
  if (!meals.length) return [];
  const items = await db
    .selectFrom('meal_item')
    .innerJoin('food', 'food.id', 'meal_item.food_id')
    .leftJoin('food_portion', 'food_portion.id', 'meal_item.portion_id')
    .selectAll('meal_item')
    .select(['food.name as food_name', 'food.brand as food_brand', 'food.source_id as food_source', 'food.kind as food_kind', 'food_portion.label as portion_label'])
    .where('meal_id', 'in', meals.map((m) => m.id))
    .orderBy('position')
    .execute();
  const byMeal = new Map<string, typeof items>();
  for (const it of items) {
    const l = byMeal.get(it.meal_id);
    if (l) l.push(it);
    else byMeal.set(it.meal_id, [it]);
  }
  return meals.map((m) => {
    const its = byMeal.get(m.id) ?? [];
    // §10.2: energy-weighted coverage, mass-weighted when some energy is unknown.
    const useEnergy = its.every((it) => it.energy_kcal != null);
    const weight = (it: (typeof its)[number]) => (useEnergy ? it.energy_kcal! : (it.mass_g ?? it.volume_ml ?? 0));
    const totals: Record<string, unknown> = {};
    const coverage: Record<string, number> = {};
    for (const [, col] of MACROS) {
      const s = sumWithCoverage(its.map((it) => ({ value: it[col], weight: col === 'energy_kcal' ? (it.mass_g ?? it.volume_ml ?? 0) : weight(it) })));
      totals[col] = s.value == null ? null : Math.round(s.value * 10) / 10;
      if (s.coverage < 1) coverage[col] = s.coverage;
    }
    return {
      id: m.id,
      occurred_at: m.occurred_at,
      local_date: m.local_date,
      tz: m.tz,
      slot: m.slot,
      note: m.note,
      source: m.source,
      created_by: m.created_by,
      created_at: m.created_at,
      updated_at: m.updated_at,
      ...(m.deleted_at ? { deleted_at: m.deleted_at } : {}),
      items: its.map((it) => ({
        id: it.id,
        position: it.position,
        food: { id: it.food_id, name: it.food_name, brand: it.food_brand, source: it.food_source, kind: it.food_kind },
        entered: { amount: it.entered_amount, unit: it.entered_unit, ...(it.portion_id ? { portion_id: it.portion_id, portion_label: it.portion_label } : {}) },
        mass_g: it.mass_g,
        volume_ml: it.volume_ml,
        energy_kcal: it.energy_kcal,
        protein_g: it.protein_g,
        fat_g: it.fat_g,
        carb_g: it.carb_g,
        fiber_g: it.fiber_g,
        alcohol_g: it.alcohol_g,
      })),
      totals: { ...totals, coverage },
    };
  });
}

export async function patchMeal(
  db: Db,
  ctx: Ctx,
  owner: { id: string; timezone: string },
  id: string,
  patch: Partial<MealInput>,
) {
  const m = await db.selectFrom('meal').selectAll().where('id', '=', id).where('user_id', '=', owner.id).where('deleted_at', 'is', null).executeTakeFirst();
  if (!m) throw notFound('meal');
  const tz = assertTz(patch.tz ?? m.tz);
  const at = patch.occurred_at ? new Date(patch.occurred_at) : m.occurred_at;
  if (Number.isNaN(at.getTime())) throw badRequest('occurred_at is not a valid timestamp');
  const items = patch.items ? await buildItems(db, owner.id, patch.items) : null;
  if (items && !items.length) throw badRequest('a meal needs at least one item');
  await db.transaction().execute(async (tx) => {
    await tx
      .updateTable('meal')
      .set({
        occurred_at: at,
        tz,
        local_date: localDate(at, tz),
        slot: patch.slot ?? m.slot,
        note: patch.note !== undefined ? patch.note : m.note,
        updated_at: new Date(),
      })
      .where('id', '=', id)
      .execute();
    if (items) {
      await tx.deleteFrom('meal_item').where('meal_id', '=', id).execute();
      await tx.insertInto('meal_item').values(items.map((it, i) => ({ id: uuidv7(), meal_id: id, position: i, ...it }))).execute();
    }
  });
  await auditWrite(db, ctx, owner.id, 'meal.update', id);
  return getMeal(db, owner.id, id);
}

export async function appendItem(db: Db, ctx: Ctx, ownerId: string, id: string, item: ItemInput) {
  const m = await db.selectFrom('meal').select('id').where('id', '=', id).where('user_id', '=', ownerId).where('deleted_at', 'is', null).executeTakeFirst();
  if (!m) throw notFound('meal');
  const [row] = await buildItems(db, ownerId, [item]);
  const pos = await db.selectFrom('meal_item').select((eb) => eb.fn.max('position').as('p')).where('meal_id', '=', id).executeTakeFirst();
  await db.insertInto('meal_item').values({ id: uuidv7(), meal_id: id, position: (pos?.p ?? -1) + 1, ...row! }).execute();
  await db.updateTable('meal').set({ updated_at: new Date() }).where('id', '=', id).execute();
  await auditWrite(db, ctx, ownerId, 'meal.item.create', id);
  return getMeal(db, ownerId, id);
}

export async function deleteMeal(db: Db, ctx: Ctx, ownerId: string, id: string) {
  const r = await db.updateTable('meal').set({ deleted_at: new Date(), updated_at: new Date() }).where('id', '=', id).where('user_id', '=', ownerId).where('deleted_at', 'is', null).executeTakeFirst();
  if (!Number(r.numUpdatedRows)) throw notFound('meal');
  await auditWrite(db, ctx, ownerId, 'meal.delete', id);
}

/** meals:quick: log one food now; slot inferred from local time. */
export async function quickMeal(db: Db, ctx: Ctx, owner: { id: string; timezone: string }, item: ItemInput & { tz?: string; occurred_at?: string }, source: Source) {
  const tz = assertTz(item.tz ?? owner.timezone);
  const at = item.occurred_at ? new Date(item.occurred_at) : new Date();
  return createMeal(db, ctx, owner, { occurred_at: at.toISOString(), tz, slot: slotFor(localHour(at, tz)), items: [{ food_id: item.food_id, amount: item.amount, unit: item.unit, portion_id: item.portion_id }] }, source);
}
