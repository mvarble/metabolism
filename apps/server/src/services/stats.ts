// Statistics (SPEC §10). Single-user volumes are small (≤ ~10 years of days),
// so we load the range once and compute in TypeScript; the per-item nutrient
// amounts come from the v_meal_item_nutrients view (§7.2 in SQL).
import { sql } from 'kysely';
import type { Db } from '@metabolism/db';
import {
  type ActivityLevel, adaptiveTdee, ageOn, bmrMifflin, ewmaTrend, slopePerWeek, sumWithCoverage, tdeeStatic, type Valued,
} from '@metabolism/nutrition';
import type { Resource } from '../auth.js';
import { addDays, dateRange, isWeekend, localHour, localTime } from '../time.js';
import { CORE_KEYS, keyFor, nutrients as catalog } from './catalog.js';

export interface Item {
  id: string;
  meal_id: string;
  local_date: string;
  occurred_at: Date;
  tz: string;
  food_id: string;
  food_name: string;
  mass_g: number | null;
  volume_ml: number | null;
  amounts: Map<number, number | null>;
}

export interface StatsData {
  from: string;
  to: string;
  readable: Set<Resource>;
  profile: { sex_for_bmr: 'male' | 'female' | null; birth_date: string | null; height_cm: number | null; activity_level: ActivityLevel | null; default_weight_kg: number | null } | null;
  meals: Map<string, { id: string; local_date: string; occurred_at: Date; tz: string }[]>;
  items: Item[];
  exercise: { local_date: string; duration_s: number; energy_kcal: number | null; energy_method: string; body_mass_kg_used: number | null; name: string }[];
  weights: { date: string; value: number }[];
  trend: Map<string, number>;
  marks: Map<string, boolean>;
  nutrientIds: Map<string, number>;
}

/** Load everything for [from, to]; weights start 120 days earlier to warm up the trend. */
export async function loadStats(db: Db, ownerId: string, from: string, to: string, readable: Set<Resource>, nutrientCodes?: string[]): Promise<StatsData> {
  const cat = await catalog(db);
  const codes = nutrientCodes ?? Object.keys(CORE_KEYS);
  const nutrientIds = new Map(codes.map((c) => [c, cat.byCode.get(c)?.id]).filter((x): x is [string, number] => x[1] != null));
  const data: StatsData = { from, to, readable, profile: null, meals: new Map(), items: [], exercise: [], weights: [], trend: new Map(), marks: new Map(), nutrientIds };

  const jobs: Promise<unknown>[] = [];
  if (readable.has('profile')) {
    jobs.push(
      db.selectFrom('user_profile').select(['sex_for_bmr', 'birth_date', 'height_cm', 'activity_level', 'default_weight_kg']).where('user_id', '=', ownerId).executeTakeFirst()
        .then((p) => { data.profile = (p as StatsData['profile']) ?? null; }),
    );
  }
  if (readable.has('meals')) {
    jobs.push((async () => {
      const meals = await db.selectFrom('meal').select(['id', 'local_date', 'occurred_at', 'tz']).where('user_id', '=', ownerId).where('deleted_at', 'is', null).where('local_date', '>=', from).where('local_date', '<=', to).orderBy('occurred_at').execute();
      for (const m of meals) {
        const l = data.meals.get(m.local_date);
        if (l) l.push(m);
        else data.meals.set(m.local_date, [m]);
      }
      if (!meals.length) return;
      const items = await db
        .selectFrom('meal_item')
        .innerJoin('meal', 'meal.id', 'meal_item.meal_id')
        .innerJoin('food', 'food.id', 'meal_item.food_id')
        .select(['meal_item.id', 'meal_item.meal_id', 'meal.local_date', 'meal.occurred_at', 'meal.tz', 'meal_item.food_id', 'food.name as food_name', 'meal_item.mass_g', 'meal_item.volume_ml'])
        .where('meal.user_id', '=', ownerId)
        .where('meal.deleted_at', 'is', null)
        .where('meal.local_date', '>=', from)
        .where('meal.local_date', '<=', to)
        .execute();
      const byId = new Map<string, Item>();
      for (const it of items) {
        const item: Item = { ...it, amounts: new Map() };
        byId.set(it.id, item);
        data.items.push(item);
      }
      const ids = [...nutrientIds.values()];
      if (ids.length) {
        const amounts = await sql<{ meal_item_id: string; nutrient_id: number; amount: number | null }>`
          SELECT meal_item_id, nutrient_id, amount::float8 AS amount FROM v_meal_item_nutrients
          WHERE user_id = ${ownerId} AND local_date BETWEEN ${from} AND ${to} AND nutrient_id = ANY(${ids}::smallint[])`.execute(db);
        for (const a of amounts.rows) byId.get(a.meal_item_id)?.amounts.set(a.nutrient_id, a.amount);
      }
    })());
  }
  if (readable.has('exercise')) {
    jobs.push(
      db.selectFrom('exercise_log').leftJoin('exercise_type', 'exercise_type.id', 'exercise_log.exercise_type_id')
        .select(['exercise_log.local_date', 'exercise_log.duration_s', 'exercise_log.energy_kcal', 'exercise_log.energy_method', 'exercise_log.body_mass_kg_used', sql<string>`coalesce(exercise_type.name, exercise_log.label, 'exercise')`.as('name')])
        .where('exercise_log.user_id', '=', ownerId).where('exercise_log.deleted_at', 'is', null)
        .where('exercise_log.local_date', '>=', from).where('exercise_log.local_date', '<=', to)
        .execute().then((r) => { data.exercise = r; }),
    );
  }
  if (readable.has('body')) {
    jobs.push(
      db.selectFrom('body_measurement').select(['local_date', sql<number>`avg(value)::float8`.as('value')])
        .where('user_id', '=', ownerId).where('metric', '=', 'weight_kg').where('deleted_at', 'is', null)
        .where('local_date', '>=', addDays(from, -120)).where('local_date', '<=', to)
        .groupBy('local_date').orderBy('local_date')
        .execute().then((r) => {
          data.weights = r.map((w) => ({ date: w.local_date, value: w.value }));
          for (const t of ewmaTrend(data.weights)) data.trend.set(t.date, t.trend);
        }),
    );
  }
  jobs.push(
    db.selectFrom('day_mark').select(['local_date', 'complete']).where('user_id', '=', ownerId).where('local_date', '>=', from).where('local_date', '<=', to)
      .execute().then((r) => { for (const m of r) data.marks.set(m.local_date, m.complete); }),
  );
  await Promise.all(jobs);
  return data;
}

/** Trend value on a date: the last trend point on or before it. */
export function trendOn(data: StatsData, date: string): number | null {
  let best: number | null = null;
  for (const w of data.weights) {
    if (w.date > date) break;
    best = data.trend.get(w.date) ?? best;
  }
  return best;
}

function r1(x: number | null): number | null {
  return x == null ? null : Math.round(x * 10) / 10;
}

/** §10.2 coverage for a set of items and one nutrient. */
export function aggregate(items: Item[], nutrientId: number, energyId: number): Valued {
  const allEnergy = items.every((it) => it.amounts.get(energyId) != null);
  return sumWithCoverage(
    items.map((it) => ({
      value: it.amounts.get(nutrientId) ?? null,
      weight: nutrientId !== energyId && allEnergy ? (it.amounts.get(energyId) ?? 0) : (it.mass_g ?? it.volume_ml ?? 0),
    })),
  );
}

export interface DayRow {
  date: string;
  logged: boolean;
  complete: boolean;
  meals: number;
  intake: Record<string, Valued>;
  macro_split_pct: { protein: number; fat: number; carb: number; alcohol: number } | null;
  protein_g_per_kg: number | null;
  exercise: { sessions: number; minutes: number; energy_kcal_gross: number; energy_kcal_net: number };
  weight_kg: number | null;
  weight_trend_kg: number | null;
  bmr_kcal: number | null;
  tdee_static_kcal: number | null;
  first_meal_local: string | null;
  last_meal_local: string | null;
  eating_window_h: number | null;
}

export function exerciseEnergy(e: StatsData['exercise'][number]): { gross: number; net: number } {
  const kcal = e.energy_kcal ?? 0;
  const restingKcal = e.body_mass_kg_used != null ? e.body_mass_kg_used * (e.duration_s / 3600) : 0;
  if (e.energy_method === 'met_gross') return { gross: kcal, net: Math.max(0, kcal - restingKcal) };
  if (e.energy_method === 'met_net') return { gross: kcal + restingKcal, net: kcal };
  return { gross: kcal, net: kcal }; // device/user: active energy as is (§10.1)
}

export function dailyRows(data: StatsData): DayRow[] {
  const energyId = data.nutrientIds.get('energy')!;
  const itemsByDate = new Map<string, Item[]>();
  for (const it of data.items) {
    const l = itemsByDate.get(it.local_date);
    if (l) l.push(it);
    else itemsByDate.set(it.local_date, [it]);
  }
  const weightByDate = new Map(data.weights.map((w) => [w.date, w.value]));
  const p = data.profile;
  return dateRange(data.from, data.to).map((date) => {
    const items = itemsByDate.get(date) ?? [];
    const meals = data.meals.get(date) ?? [];
    const intake: Record<string, Valued> = {};
    if (data.readable.has('meals')) {
      for (const [code, id] of data.nutrientIds) {
        const v = aggregate(items, id, energyId);
        intake[CORE_KEYS[code] ?? code] = { value: v.value == null ? null : Math.round(v.value * 10) / 10, coverage: v.coverage };
      }
    }
    const get = (k: string) => intake[k]?.value ?? null;
    const macroKcal = { protein: (get('protein_g') ?? 0) * 4, fat: (get('fat_g') ?? 0) * 9, carb: (get('carb_g') ?? 0) * 4, alcohol: (get('alcohol_g') ?? 0) * 7 };
    const macroSum = macroKcal.protein + macroKcal.fat + macroKcal.carb + macroKcal.alcohol;
    const ex = data.exercise.filter((e) => e.local_date === date);
    let gross = 0;
    let net = 0;
    for (const e of ex) {
      const en = exerciseEnergy(e);
      gross += en.gross;
      net += en.net;
    }
    const weight = weightByDate.get(date) ?? null;
    const trend = data.readable.has('body') ? trendOn(data, date) : null;
    const massForBmr = trend ?? p?.default_weight_kg ?? null;
    const bmr = p ? bmrMifflin({ sex: p.sex_for_bmr, age: p.birth_date ? ageOn(p.birth_date, date) : null, height_cm: p.height_cm, weight_kg: massForBmr }) : null;
    const tdee = tdeeStatic(bmr, p?.activity_level ?? null);
    const times = meals.map((m) => ({ h: localHour(m.occurred_at, m.tz), t: localTime(m.occurred_at, m.tz) })).sort((a, b) => a.h - b.h);
    const energy = get('energy_kcal');
    const mark = data.marks.get(date);
    const heuristic = meals.length >= 2 && energy != null && energy >= (tdee ? 0.6 * tdee : 1200);
    return {
      date,
      logged: meals.length > 0,
      complete: mark ?? heuristic,
      meals: meals.length,
      intake,
      macro_split_pct: macroSum > 0 ? {
        protein: Math.round((macroKcal.protein / macroSum) * 1000) / 10,
        fat: Math.round((macroKcal.fat / macroSum) * 1000) / 10,
        carb: Math.round((macroKcal.carb / macroSum) * 1000) / 10,
        alcohol: Math.round((macroKcal.alcohol / macroSum) * 1000) / 10,
      } : null,
      protein_g_per_kg: get('protein_g') != null && massForBmr ? Math.round((get('protein_g')! / massForBmr) * 100) / 100 : null,
      exercise: { sessions: ex.length, minutes: Math.round(ex.reduce((a, e) => a + e.duration_s, 0) / 60), energy_kcal_gross: Math.round(gross), energy_kcal_net: Math.round(net) },
      weight_kg: weight == null ? null : Math.round(weight * 100) / 100,
      weight_trend_kg: trend,
      bmr_kcal: bmr,
      tdee_static_kcal: tdee,
      first_meal_local: times[0]?.t ?? null,
      last_meal_local: times.at(-1)?.t ?? null,
      eating_window_h: times.length >= 2 ? Math.round((times.at(-1)!.h - times[0]!.h) * 10) / 10 : null,
    };
  });
}

function mean(xs: number[]): number | null {
  return xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null;
}
function median(xs: number[]): number | null {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
}

export function averages(rows: DayRow[], keys: string[]) {
  const out: Record<string, { mean: number | null; median: number | null; coverage: number | null; days: number }> = {};
  for (const k of keys) {
    const vals = rows.map((r) => r.intake[k]).filter((v): v is Valued => v != null && v.value != null);
    out[k] = {
      mean: r1(mean(vals.map((v) => v.value!))),
      median: r1(median(vals.map((v) => v.value!))),
      coverage: vals.length ? Math.round((vals.reduce((a, v) => a + v.coverage, 0) / vals.length) * 100) / 100 : null,
      days: vals.length,
    };
  }
  return out;
}

export function streaks(rows: DayRow[]): { current: number; longest: number } {
  let longest = 0;
  let run = 0;
  for (const r of rows) {
    run = r.logged ? run + 1 : 0;
    longest = Math.max(longest, run);
  }
  let current = 0;
  for (let i = rows.length - 1; i >= 0 && rows[i]!.logged; i--) current++;
  return { current, longest };
}

export function topFoods(data: StatsData, by: 'energy' | 'protein' | 'sodium' | 'count', limit = 10) {
  const id = by === 'count' ? null : data.nutrientIds.get(by)!;
  const energyId = data.nutrientIds.get('energy')!;
  const groups = new Map<string, { name: string; food_id: string; count: number; value: number; energy: number }>();
  for (const it of data.items) {
    const key = it.food_name;
    const g = groups.get(key) ?? { name: it.food_name, food_id: it.food_id, count: 0, value: 0, energy: 0 };
    g.count++;
    g.energy += it.amounts.get(energyId) ?? 0;
    g.value += id == null ? 1 : (it.amounts.get(id) ?? 0);
    groups.set(key, g);
  }
  const total = [...groups.values()].reduce((a, g) => a + g.value, 0);
  return [...groups.values()]
    .sort((a, b) => b.value - a.value)
    .slice(0, limit)
    .map((g) => ({ name: g.name, food_id: g.food_id, count: g.count, value: Math.round(g.value * 10) / 10, share: total ? Math.round((g.value / total) * 1000) / 1000 : 0, untrusted_text: true }));
}

export function weightSeries(data: StatsData) {
  const pts = data.weights.filter((w) => w.date >= data.from && w.date <= data.to);
  const trendPts = pts.map((w) => ({ date: w.date, y: data.trend.get(w.date)! }));
  return {
    points: pts.map((w) => ({ date: w.date, weight_kg: Math.round(w.value * 100) / 100, trend_kg: data.trend.get(w.date) ?? null })),
    trend_kg_start: trendOn(data, data.from) ?? trendPts[0]?.y ?? null,
    trend_kg_end: trendOn(data, data.to),
    slope_kg_per_week: slopePerWeek(trendPts),
  };
}

export function timing(data: StatsData, rows: DayRow[]) {
  const energyId = data.nutrientIds.get('energy')!;
  const byHour = Array.from({ length: 24 }, () => 0);
  for (const it of data.items) byHour[Math.floor(localHour(it.occurred_at, it.tz))]! += it.amounts.get(energyId) ?? 0;
  const days = Math.max(1, rows.filter((r) => r.logged).length);
  const toH = (t: string | null) => (t ? Number(t.slice(0, 2)) + Number(t.slice(3)) / 60 : null);
  const fmtH = (h: number | null) => (h == null ? null : `${String(Math.floor(h)).padStart(2, '0')}:${String(Math.round((h % 1) * 60)).padStart(2, '0')}`);
  const firsts = rows.map((r) => toH(r.first_meal_local)).filter((x): x is number => x != null);
  const lasts = rows.map((r) => toH(r.last_meal_local)).filter((x): x is number => x != null);
  const windows = rows.map((r) => r.eating_window_h).filter((x): x is number => x != null);
  return {
    energy_kcal_by_hour_mean: byHour.map((v) => Math.round(v / days)),
    first_meal_mean_local: fmtH(mean(firsts)),
    last_meal_mean_local: fmtH(mean(lasts)),
    eating_window_h_mean: r1(mean(windows)),
    days: rows.filter((r) => r.logged).length,
  };
}

export function energyBalance(data: StatsData, rows: DayRow[]) {
  const complete = rows.filter((r) => r.complete);
  const intake = complete.map((r) => r.intake.energy_kcal?.value).filter((v): v is number => v != null);
  const w = data.readable.has('body') ? weightSeries(data) : null;
  const adaptive = adaptiveTdee({
    meanIntakeKcal: mean(intake),
    trendStartKg: w?.trend_kg_start ?? null,
    trendEndKg: w?.trend_kg_end ?? null,
    days: rows.length,
    intakeDays: intake.length,
  });
  const days = rows.map((r) => {
    const tdee = r.tdee_static_kcal;
    const e = r.intake.energy_kcal?.value ?? null;
    return {
      date: r.date,
      complete: r.complete,
      intake_kcal: e,
      bmr_kcal: r.bmr_kcal,
      exercise_net_kcal: r.exercise.energy_kcal_net,
      tdee_static_kcal: tdee,
      balance_static_kcal: e != null && tdee != null && r.complete ? Math.round(e - tdee) : null,
    };
  });
  const meanIntake = mean(intake);
  const staticVals = rows.map((r) => r.tdee_static_kcal).filter((x): x is number => x != null);
  const tdeeUsed = adaptive.kcal != null && adaptive.confidence !== 'low' ? { kcal: adaptive.kcal, basis: 'adaptive' } : staticVals.length ? { kcal: Math.round(mean(staticVals)!), basis: 'static' } : null;
  return {
    mean_intake_kcal: r1(meanIntake),
    complete_days: complete.length,
    tdee_adaptive_kcal: adaptive.kcal,
    confidence: adaptive.confidence,
    tdee_static_kcal: staticVals.length ? Math.round(mean(staticVals)!) : null,
    tdee_used: tdeeUsed,
    mean_balance_kcal: meanIntake != null && tdeeUsed ? Math.round(meanIntake - tdeeUsed.kcal) : null,
    days,
  };
}

export function summarize(data: StatsData, rows: DayRow[]) {
  const keys = Object.values(CORE_KEYS);
  const complete = rows.filter((r) => r.complete);
  const wk = complete.filter((r) => !isWeekend(r.date));
  const we = complete.filter((r) => isWeekend(r.date));
  const eb = energyBalance(data, rows);
  const ex = rows.reduce((a, r) => ({ sessions: a.sessions + r.exercise.sessions, minutes: a.minutes + r.exercise.minutes, net: a.net + r.exercise.energy_kcal_net }), { sessions: 0, minutes: 0, net: 0 });
  return {
    from: data.from,
    to: data.to,
    days: rows.length,
    days_logged: rows.filter((r) => r.logged).length,
    days_complete: complete.length,
    averages_complete_days: data.readable.has('meals') ? averages(complete, keys) : null,
    weekday_vs_weekend: data.readable.has('meals')
      ? {
          weekday: { days: wk.length, energy_kcal: r1(mean(wk.map((r) => r.intake.energy_kcal?.value ?? 0))), protein_g: r1(mean(wk.map((r) => r.intake.protein_g?.value ?? 0))) },
          weekend: { days: we.length, energy_kcal: r1(mean(we.map((r) => r.intake.energy_kcal?.value ?? 0))), protein_g: r1(mean(we.map((r) => r.intake.protein_g?.value ?? 0))) },
        }
      : null,
    weight: data.readable.has('body') ? (({ points: _p, ...w }) => w)(weightSeries(data)) : null,
    energy_balance: (({ days: _d, ...e }) => e)(eb),
    exercise: data.readable.has('exercise') ? { sessions: ex.sessions, minutes: ex.minutes, energy_kcal_net: Math.round(ex.net) } : null,
    streaks: data.readable.has('meals') ? streaks(rows) : null,
    top_foods_energy: data.readable.has('meals') ? topFoods(data, 'energy', 5) : null,
    top_foods_sodium: data.readable.has('meals') ? topFoods(data, 'sodium', 5) : null,
  };
}

export function deltaSummary(cur: ReturnType<typeof summarize>, prev: ReturnType<typeof summarize>) {
  const d: Record<string, number | null> = {};
  if (cur.averages_complete_days && prev.averages_complete_days) {
    for (const [k, v] of Object.entries(cur.averages_complete_days)) {
      const p = prev.averages_complete_days[k]?.mean;
      d[k] = v.mean != null && p != null ? Math.round((v.mean - p) * 10) / 10 : null;
    }
  }
  return d;
}

/** Full nutrient totals and per-day averages with coverage (stats/nutrients). */
export function nutrientTotals(data: StatsData, rows: DayRow[]) {
  const energyId = data.nutrientIds.get('energy')!;
  const complete = rows.filter((r) => r.complete);
  const completeDates = new Set(complete.map((r) => r.date));
  const out: Record<string, { total: number | null; mean_per_complete_day: number | null; coverage: number }> = {};
  for (const [code, id] of data.nutrientIds) {
    const all = aggregate(data.items, id, energyId);
    const cItems = data.items.filter((it) => completeDates.has(it.local_date));
    const c = aggregate(cItems, id, energyId);
    out[code] = {
      total: all.value == null ? null : Math.round(all.value * 100) / 100,
      mean_per_complete_day: c.value != null && complete.length ? Math.round((c.value / complete.length) * 100) / 100 : null,
      coverage: all.coverage,
    };
  }
  return { from: data.from, to: data.to, days_complete: complete.length, nutrients: out };
}

export { keyFor };
