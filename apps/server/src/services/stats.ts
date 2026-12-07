/**
 * Statistics (SPEC §10). Everything is computed from the logs on request; with a
 * single user and ≤ 10 years of days this is fast enough without caching.
 *
 * Sections the caller can't read are left out (stats is a derived resource, §5.1).
 */
import {
  ACTIVITY_FACTORS,
  adaptiveTdee,
  ageOn,
  bmrMifflinStJeor,
  ewmaTrend,
  netFromGross,
  round,
  slopePerDay,
  sumWithCoverage,
  type ActivityLevel,
  type AdaptiveTdee,
  type CoveredValue,
} from "@metabolism/nutrition";
import type { Resource, UserRow } from "../auth.js";
import { num, sql, type Database } from "../db.js";
import { addDays, dateRange, isWeekend, localMinutes, localTime } from "../time.js";
import { nutrientCatalogue, type NutrientInfo } from "./foods.js";

/** Nutrients reported on every daily row. */
export const DAILY_CODES = ["energy", "protein", "fat", "sat_fat", "carb", "fiber", "sugars", "added_sugars", "sodium", "alcohol"] as const;

export function nutrientKey(n: Pick<NutrientInfo, "code" | "unit">): string {
  return `${n.code}_${n.unit}`;
}

// ---- loading ----------------------------------------------------------------------

export interface ItemRow {
  id: string;
  meal_id: string;
  local_date: string;
  occurred_at: Date;
  tz: string;
  food_id: string;
  food_name: string;
  energy_kcal: number | null;
  mass_g: number | null;
  /** nutrient code → amount (null = unknown) */
  amounts: Map<string, number | null>;
}

export interface ExerciseDay {
  sessions: number;
  minutes: number;
  energy_kcal_gross: number;
  energy_kcal_net: number;
  unknown_energy: number;
}

export interface Profile {
  sex_for_bmr: "male" | "female" | null;
  birth_date: string | null;
  height_cm: number | null;
  activity_level: ActivityLevel | null;
}

export interface StatsData {
  owner: UserRow;
  readable: Set<Resource>;
  from: string;
  to: string;
  items: ItemRow[];
  dayStatus: Map<string, boolean>;
  exercise: Map<string, ExerciseDay>;
  exerciseByType: Map<string, { sessions: number; minutes: number }>;
  /** last weight per local date (raw) */
  weights: { date: string; value: number }[];
  /** trend value for every date with a weigh-in, from a warm-up period before `from` */
  trend: { date: string; trend: number }[];
  profile: Profile | null;
}

export async function loadStatsData(
  db: Database,
  owner: UserRow,
  readable: Set<Resource>,
  from: string,
  to: string,
  codes: readonly string[] = DAILY_CODES,
): Promise<StatsData> {
  const cat = await nutrientCatalogue(db);
  const data: StatsData = {
    owner,
    readable,
    from,
    to,
    items: [],
    dayStatus: new Map(),
    exercise: new Map(),
    exerciseByType: new Map(),
    weights: [],
    trend: [],
    profile: null,
  };

  const tasks: Promise<void>[] = [];
  if (readable.has("meals")) {
    tasks.push(
      (async () => {
        const rows = await db
          .selectFrom("meal_item")
          .innerJoin("meal", "meal.id", "meal_item.meal_id")
          .innerJoin("food", "food.id", "meal_item.food_id")
          .select(["meal_item.id", "meal.id as meal_id", "meal.local_date", "meal.occurred_at", "meal.tz", "food.id as food_id", "food.name", "meal_item.energy_kcal", "meal_item.mass_g"])
          .where("meal.user_id", "=", owner.id)
          .where("meal.deleted_at", "is", null)
          .where("meal.local_date", ">=", from)
          .where("meal.local_date", "<=", to)
          .orderBy("meal.occurred_at")
          .execute();
        const ids = codes.map((c) => cat.byCode.get(c)?.id).filter((x): x is number => x != null);
        const amounts = rows.length
          ? await sql<{ meal_item_id: string; nutrient_id: number; amount: string | null }>`
              SELECT meal_item_id, nutrient_id, amount FROM v_meal_item_nutrient
              WHERE user_id = ${owner.id} AND local_date BETWEEN ${from} AND ${to} AND nutrient_id = ANY(${ids}::smallint[])
            `.execute(db)
          : { rows: [] };
        const byItem = new Map<string, Map<string, number | null>>();
        for (const a of amounts.rows) {
          const m = byItem.get(a.meal_item_id) ?? new Map();
          m.set(cat.byId.get(a.nutrient_id)!.code, num(a.amount));
          byItem.set(a.meal_item_id, m);
        }
        data.items = rows.map((r) => ({
          id: r.id,
          meal_id: r.meal_id,
          local_date: r.local_date,
          occurred_at: r.occurred_at,
          tz: r.tz,
          food_id: r.food_id,
          food_name: r.name,
          energy_kcal: num(r.energy_kcal),
          mass_g: num(r.mass_g),
          amounts: byItem.get(r.id) ?? new Map(),
        }));
        const st = await db.selectFrom("day_status").select(["local_date", "complete"]).where("user_id", "=", owner.id).where("local_date", ">=", from).where("local_date", "<=", to).execute();
        data.dayStatus = new Map(st.map((s) => [s.local_date, s.complete]));
      })(),
    );
  }
  if (readable.has("body")) {
    tasks.push(
      (async () => {
        const warm = addDays(from, -90);
        const rows = await db
          .selectFrom("body_measurement")
          .select(["local_date", "value"])
          .distinctOn("local_date")
          .where("user_id", "=", owner.id)
          .where("metric", "=", "weight_kg")
          .where("deleted_at", "is", null)
          .where("local_date", ">=", warm)
          .where("local_date", "<=", to)
          .orderBy("local_date")
          .orderBy("measured_at", "desc")
          .execute();
        const pts = rows.map((r) => ({ date: r.local_date, value: num(r.value)! }));
        data.trend = ewmaTrend(pts);
        data.weights = pts.filter((p) => p.date >= from);
      })(),
    );
  }
  if (readable.has("exercise")) {
    tasks.push(
      (async () => {
        const rows = await db
          .selectFrom("exercise_log as e")
          .leftJoin("exercise_type as t", "t.id", "e.exercise_type_id")
          .select(["e.local_date", "e.duration_s", "e.energy_kcal", "e.energy_method", "e.body_mass_kg_used", "e.label", "t.name as type_name", "t.major_heading"])
          .where("e.user_id", "=", owner.id)
          .where("e.deleted_at", "is", null)
          .where("e.local_date", ">=", from)
          .where("e.local_date", "<=", to)
          .execute();
        for (const r of rows) {
          const d = data.exercise.get(r.local_date) ?? { sessions: 0, minutes: 0, energy_kcal_gross: 0, energy_kcal_net: 0, unknown_energy: 0 };
          d.sessions += 1;
          d.minutes += r.duration_s / 60;
          const e = num(r.energy_kcal);
          const mass = num(r.body_mass_kg_used);
          if (e == null) d.unknown_energy += 1;
          else if (r.energy_method === "met_gross") {
            d.energy_kcal_gross += e;
            d.energy_kcal_net += mass ? netFromGross(e, mass, r.duration_s) : e;
          } else if (r.energy_method === "met_net") {
            d.energy_kcal_net += e;
            d.energy_kcal_gross += mass ? e + mass * (r.duration_s / 3600) : e;
          } else {
            // device / user values are active energy (SPEC §10.1)
            d.energy_kcal_gross += e;
            d.energy_kcal_net += e;
          }
          data.exercise.set(r.local_date, d);
          const name = (r.major_heading ?? r.type_name ?? r.label ?? "other").toLowerCase();
          const t = data.exerciseByType.get(name) ?? { sessions: 0, minutes: 0 };
          t.sessions += 1;
          t.minutes += r.duration_s / 60;
          data.exerciseByType.set(name, t);
        }
      })(),
    );
  }
  if (readable.has("profile")) {
    tasks.push(
      (async () => {
        const p = await db.selectFrom("user_profile").selectAll().where("user_id", "=", owner.id).executeTakeFirst();
        data.profile = p
          ? { sex_for_bmr: p.sex_for_bmr as Profile["sex_for_bmr"], birth_date: p.birth_date, height_cm: num(p.height_cm), activity_level: p.activity_level as ActivityLevel | null }
          : null;
      })(),
    );
  }
  await Promise.all(tasks);
  return data;
}

// ---- daily rows --------------------------------------------------------------------

export interface DailyRow {
  date: string;
  logged: boolean;
  complete: boolean;
  complete_source: "user" | "heuristic" | null;
  meals: number;
  items: number;
  intake?: Record<string, CoveredValue>;
  macro_split_pct?: { protein: number | null; fat: number | null; carb: number | null; alcohol: number | null } | null;
  protein_g_per_kg?: number | null;
  exercise?: { sessions: number; minutes: number; energy_kcal_gross: number; energy_kcal_net: number };
  weight_kg?: number | null;
  weight_trend_kg?: number | null;
  bmr_kcal?: number | null;
  tdee_static_kcal?: number | null;
  first_meal_local?: string | null;
  last_meal_local?: string | null;
  eating_window_h?: number | null;
}

/** Trend at or before `date` (carried forward). */
export function trendAt(trend: { date: string; trend: number }[], date: string): number | null {
  let v: number | null = null;
  for (const t of trend) {
    if (t.date > date) break;
    v = t.trend;
  }
  return v;
}

export function bmrFor(profile: Profile | null, weight: number | null, date: string): number | null {
  if (!profile?.sex_for_bmr || !profile.birth_date || !profile.height_cm || weight == null) return null;
  return bmrMifflinStJeor(profile.sex_for_bmr, weight, profile.height_cm, ageOn(profile.birth_date, date));
}

export async function dailyRows(db: Database, d: StatsData, codes: readonly string[] = DAILY_CODES): Promise<DailyRow[]> {
  const cat = await nutrientCatalogue(db);
  const byDate = new Map<string, ItemRow[]>();
  for (const it of d.items) {
    const l = byDate.get(it.local_date) ?? [];
    l.push(it);
    byDate.set(it.local_date, l);
  }
  const weightByDate = new Map(d.weights.map((w) => [w.date, w.value]));
  const meals = d.readable.has("meals");
  const body = d.readable.has("body");
  const profile = d.readable.has("profile");

  return dateRange(d.from, d.to).map((date) => {
    const items = byDate.get(date) ?? [];
    const mealIds = new Set(items.map((i) => i.meal_id));
    const row: DailyRow = { date, logged: mealIds.size > 0, complete: false, complete_source: null, meals: mealIds.size, items: items.length };

    const trend = body ? trendAt(d.trend, date) : null;
    const weight = body ? weightByDate.get(date) ?? null : null;
    const massForBmr = trend ?? weight ?? (body ? lastWeightBefore(d, date) : null);
    const bmr = profile ? bmrFor(d.profile, massForBmr, date) : null;
    const tdee = bmr != null ? bmr * ACTIVITY_FACTORS[d.profile?.activity_level ?? "sedentary"] : null;

    if (meals) {
      const intake: Record<string, CoveredValue> = {};
      for (const code of codes) {
        const n = cat.byCode.get(code);
        if (!n) continue;
        const r = sumWithCoverage(
          items.map((i) => ({ amount: code === "energy" ? i.energy_kcal ?? i.amounts.get("energy") ?? null : i.amounts.get(code) ?? null, energy_kcal: i.energy_kcal, mass_g: i.mass_g })),
        );
        intake[nutrientKey(n)] = { value: round(r.value, 1), coverage: round(r.coverage, 3) };
      }
      row.intake = intake;
      const p = intake.protein_g?.value ?? null;
      const f = intake.fat_g?.value ?? null;
      const c = intake.carb_g?.value ?? null;
      const a = intake.alcohol_g?.value ?? 0;
      const total = (p ?? 0) * 4 + (f ?? 0) * 9 + (c ?? 0) * 4 + (a ?? 0) * 7;
      row.macro_split_pct = row.logged && total > 0
        ? { protein: round(((p ?? 0) * 400) / total, 1), fat: round(((f ?? 0) * 900) / total, 1), carb: round(((c ?? 0) * 400) / total, 1), alcohol: round(((a ?? 0) * 700) / total, 1) }
        : null;
      if (body) row.protein_g_per_kg = p != null && massForBmr ? round(p / massForBmr, 2) : null;

      const st = d.dayStatus.get(date);
      if (st != null) {
        row.complete = st;
        row.complete_source = "user";
      } else if (row.logged) {
        const e = intake.energy_kcal?.value ?? 0;
        row.complete = mealIds.size >= 2 && (tdee == null || e >= 0.6 * tdee);
        row.complete_source = "heuristic";
      }
      if (items.length) {
        const first = items[0]!;
        const last = items[items.length - 1]!;
        row.first_meal_local = localTime(first.occurred_at, first.tz);
        row.last_meal_local = localTime(last.occurred_at, last.tz);
        row.eating_window_h = round((last.occurred_at.getTime() - first.occurred_at.getTime()) / 3_600_000, 1);
      } else {
        row.first_meal_local = row.last_meal_local = row.eating_window_h = null;
      }
    }
    if (d.readable.has("exercise")) {
      const e = d.exercise.get(date);
      row.exercise = e
        ? { sessions: e.sessions, minutes: round(e.minutes, 0)!, energy_kcal_gross: round(e.energy_kcal_gross, 0)!, energy_kcal_net: round(e.energy_kcal_net, 0)! }
        : { sessions: 0, minutes: 0, energy_kcal_gross: 0, energy_kcal_net: 0 };
    }
    if (body) {
      row.weight_kg = weight;
      row.weight_trend_kg = round(trend, 2);
    }
    if (profile) {
      row.bmr_kcal = round(bmr, 0);
      row.tdee_static_kcal = round(tdee, 0);
    }
    return row;
  });
}

function lastWeightBefore(d: StatsData, date: string): number | null {
  let v: number | null = null;
  for (const t of d.trend) {
    if (t.date > date) break;
    v = t.trend;
  }
  return v;
}

// ---- aggregation helpers ---------------------------------------------------------------

export function mean(xs: number[]): number | null {
  return xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null;
}

export function median(xs: number[]): number | null {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
}

/** Mean of a nutrient over days, with mean coverage. */
export function meanOf(days: DailyRow[], key: string): { value: number | null; median: number | null; coverage: number | null; days: number } {
  const vals = days.map((d) => d.intake?.[key]).filter((v): v is CoveredValue => v != null && v.value != null);
  return {
    value: round(mean(vals.map((v) => v.value!)), 1),
    median: round(median(vals.map((v) => v.value!)), 1),
    coverage: round(mean(vals.map((v) => v.coverage ?? 0)), 2),
    days: vals.length,
  };
}

// ---- summary ---------------------------------------------------------------------------

export const SUMMARY_KEYS = ["energy_kcal", "protein_g", "fat_g", "sat_fat_g", "carb_g", "fiber_g", "sugars_g", "added_sugars_g", "sodium_mg", "alcohol_g"];

export interface WindowSummary {
  from: string;
  to: string;
  days: number;
  days_logged: number;
  days_complete: number;
  averages_complete_days?: Record<string, { value: number | null; median: number | null; coverage: number | null }>;
  weekday_vs_weekend?: { weekday: Record<string, number | null>; weekend: Record<string, number | null>; weekday_days: number; weekend_days: number };
  exercise?: { sessions: number; minutes: number; energy_kcal_net: number; by_type: { name: string; sessions: number; minutes: number }[] };
  weight?: { first_kg: number | null; last_kg: number | null; trend_kg_start: number | null; trend_kg_end: number | null; slope_kg_per_week: number | null; weigh_ins: number };
  energy_balance?: {
    tdee_static_kcal: number | null;
    tdee_adaptive_kcal: number | null;
    adaptive: AdaptiveTdee | null;
    mean_intake_kcal: number | null;
    mean_exercise_net_kcal: number | null;
    mean_balance_kcal: number | null;
    basis: "adaptive" | "static" | null;
  };
  streaks?: { current_logging_days: number; longest_logging_days: number };
}

export function summarize(d: StatsData, days: DailyRow[]): WindowSummary {
  const from = days[0]?.date ?? d.from;
  const to = days.at(-1)?.date ?? d.to;
  const complete = days.filter((x) => x.complete);
  const out: WindowSummary = { from, to, days: days.length, days_logged: days.filter((x) => x.logged).length, days_complete: complete.length };

  if (d.readable.has("meals")) {
    out.averages_complete_days = Object.fromEntries(SUMMARY_KEYS.map((k) => {
      const m = meanOf(complete, k);
      return [k, { value: m.value, median: m.median, coverage: m.coverage }];
    }));
    const wk = complete.filter((x) => !isWeekend(x.date));
    const we = complete.filter((x) => isWeekend(x.date));
    out.weekday_vs_weekend = {
      weekday: { energy_kcal: meanOf(wk, "energy_kcal").value, protein_g: meanOf(wk, "protein_g").value, alcohol_g: meanOf(wk, "alcohol_g").value },
      weekend: { energy_kcal: meanOf(we, "energy_kcal").value, protein_g: meanOf(we, "protein_g").value, alcohol_g: meanOf(we, "alcohol_g").value },
      weekday_days: wk.length,
      weekend_days: we.length,
    };
    let cur = 0;
    let longest = 0;
    let run = 0;
    for (const x of days) {
      run = x.logged ? run + 1 : 0;
      longest = Math.max(longest, run);
    }
    for (let i = days.length - 1; i >= 0 && days[i]!.logged; i--) cur++;
    out.streaks = { current_logging_days: cur, longest_logging_days: longest };
  }

  if (d.readable.has("exercise")) {
    const ex = days.map((x) => x.exercise!).filter(Boolean);
    out.exercise = {
      sessions: ex.reduce((s, e) => s + e.sessions, 0),
      minutes: ex.reduce((s, e) => s + e.minutes, 0),
      energy_kcal_net: ex.reduce((s, e) => s + e.energy_kcal_net, 0),
      by_type: [...d.exerciseByType].map(([name, v]) => ({ name, sessions: v.sessions, minutes: Math.round(v.minutes) })).sort((a, b) => b.minutes - a.minutes),
    };
  }

  let slopeDay: number | null = null;
  if (d.readable.has("body")) {
    const tw = d.trend.filter((t) => t.date >= from && t.date <= to);
    const ws = d.weights.filter((w) => w.date >= from && w.date <= to);
    slopeDay = tw.length >= 2 ? slopePerDay(tw.map((t) => ({ date: t.date, value: t.trend }))) : null;
    out.weight = {
      first_kg: ws[0]?.value ?? null,
      last_kg: ws.at(-1)?.value ?? null,
      trend_kg_start: round(trendAt(d.trend, from), 2),
      trend_kg_end: round(trendAt(d.trend, to), 2),
      slope_kg_per_week: round(slopeDay == null ? null : slopeDay * 7, 2),
      weigh_ins: ws.length,
    };
  }

  if (d.readable.has("meals")) {
    const intakeDays = complete
      .filter((x) => x.intake?.energy_kcal?.value != null && (x.intake.energy_kcal.coverage ?? 0) >= 0.8)
      .map((x) => ({ date: x.date, energy_kcal: x.intake!.energy_kcal!.value! }));
    const adaptive = d.readable.has("body") ? adaptiveTdee(intakeDays, d.trend.filter((t) => t.date >= from && t.date <= to)) : null;
    const meanIntake = mean(intakeDays.map((x) => x.energy_kcal));
    const tdeeStatic = d.readable.has("profile") ? mean(days.map((x) => x.tdee_static_kcal).filter((v): v is number => v != null)) : null;
    const exNet = d.readable.has("exercise") ? mean(complete.map((x) => x.exercise?.energy_kcal_net ?? 0)) : null;
    const basis = adaptive ? "adaptive" : tdeeStatic != null ? "static" : null;
    const expenditure = adaptive ? adaptive.tdee_kcal : tdeeStatic != null ? tdeeStatic + (exNet ?? 0) : null;
    out.energy_balance = {
      tdee_static_kcal: round(tdeeStatic, 0),
      tdee_adaptive_kcal: round(adaptive?.tdee_kcal, 0),
      adaptive: adaptive ? { ...adaptive, tdee_kcal: round(adaptive.tdee_kcal, 0)! } : null,
      mean_intake_kcal: round(meanIntake, 0),
      mean_exercise_net_kcal: round(exNet, 0),
      mean_balance_kcal: meanIntake != null && expenditure != null ? round(meanIntake - expenditure, 0) : null,
      basis,
    };
  }
  return out;
}

// ---- top foods, timing ------------------------------------------------------------------

export function topFoods(items: ItemRow[], by: "energy" | "protein" | "sodium" | "count", limit = 10) {
  const agg = new Map<string, { food_id: string; name: string; count: number; energy_kcal: number; protein_g: number; sodium_mg: number }>();
  let totalEnergy = 0;
  for (const i of items) {
    const a = agg.get(i.food_id) ?? { food_id: i.food_id, name: i.food_name, count: 0, energy_kcal: 0, protein_g: 0, sodium_mg: 0 };
    a.count += 1;
    a.energy_kcal += i.energy_kcal ?? 0;
    a.protein_g += i.amounts.get("protein") ?? 0;
    a.sodium_mg += i.amounts.get("sodium") ?? 0;
    totalEnergy += i.energy_kcal ?? 0;
    agg.set(i.food_id, a);
  }
  const key = by === "energy" ? "energy_kcal" : by === "protein" ? "protein_g" : by === "sodium" ? "sodium_mg" : "count";
  return [...agg.values()]
    .sort((a, b) => b[key] - a[key])
    .slice(0, limit)
    .map((a) => ({
      food_id: a.food_id,
      name: a.name,
      count: a.count,
      energy_kcal: round(a.energy_kcal, 0),
      protein_g: round(a.protein_g, 1),
      sodium_mg: round(a.sodium_mg, 0),
      energy_share: totalEnergy > 0 ? round(a.energy_kcal / totalEnergy, 3) : null,
    }));
}

export function timing(items: ItemRow[], days: DailyRow[]) {
  const byHour = Array.from({ length: 24 }, (_, h) => ({ hour: h, energy_kcal: 0, items: 0 }));
  for (const i of items) {
    const h = Math.floor(localMinutes(i.occurred_at, i.tz) / 60);
    byHour[h]!.energy_kcal += i.energy_kcal ?? 0;
    byHour[h]!.items += 1;
  }
  const logged = days.filter((d) => d.logged);
  const n = logged.length || 1;
  const toMin = (t: string | null | undefined) => (t ? Number(t.slice(0, 2)) * 60 + Number(t.slice(3)) : null);
  const fmt = (m: number | null) => (m == null ? null : `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(Math.round(m % 60)).padStart(2, "0")}`);
  const firsts = logged.map((d) => toMin(d.first_meal_local)).filter((x): x is number => x != null);
  const lasts = logged.map((d) => toMin(d.last_meal_local)).filter((x): x is number => x != null);
  return {
    days_logged: logged.length,
    by_hour: byHour.map((h) => ({ hour: h.hour, mean_energy_kcal: round(h.energy_kcal / n, 0), items: h.items })),
    mean_first_meal_local: fmt(mean(firsts)),
    mean_last_meal_local: fmt(mean(lasts)),
    mean_eating_window_h: round(mean(logged.map((d) => d.eating_window_h).filter((x): x is number => x != null)), 1),
  };
}

// ---- patterns (deterministic detectors, SPEC §11) --------------------------------------------

export interface Pattern {
  id: string;
  fact: string;
  data?: Record<string, unknown>;
}

const LATE_MIN = 21 * 60 + 30;

export function detectPatterns(d: StatsData, days: DailyRow[]): Pattern[] {
  const out: Pattern[] = [];
  const complete = days.filter((x) => x.complete);

  if (d.readable.has("meals")) {
    const missed = days.filter((x) => !x.logged).map((x) => x.date);
    if (missed.length) out.push({ id: "missed_logging", fact: `${missed.length} of ${days.length} days had nothing logged`, data: { dates: missed } });

    // Late eating: intake after 21:30 local on complete days.
    const lateByDay = new Map<string, number>();
    for (const i of d.items) {
      if (localMinutes(i.occurred_at, i.tz) >= LATE_MIN) lateByDay.set(i.local_date, (lateByDay.get(i.local_date) ?? 0) + (i.energy_kcal ?? 0));
    }
    const lateDays = complete.filter((x) => (lateByDay.get(x.date) ?? 0) > 0);
    if (lateDays.length >= 2 && lateDays.length / Math.max(1, complete.length) >= 0.25) {
      const m = mean(lateDays.map((x) => lateByDay.get(x.date)!));
      out.push({ id: "late_eating", fact: `${lateDays.length} of ${complete.length} complete days had intake after 21:30 (mean ${Math.round(m!)} kcal)`, data: { dates: lateDays.map((x) => x.date) } });
    }

    // Weekend gap.
    const wk = complete.filter((x) => !isWeekend(x.date));
    const we = complete.filter((x) => isWeekend(x.date));
    if (wk.length >= 2 && we.length >= 1) {
      const de = (meanOf(we, "energy_kcal").value ?? 0) - (meanOf(wk, "energy_kcal").value ?? 0);
      const dp = (meanOf(we, "protein_g").value ?? 0) - (meanOf(wk, "protein_g").value ?? 0);
      if (Math.abs(de) >= 250) {
        out.push({ id: "weekend_gap", fact: `Weekend energy ${de > 0 ? "+" : "−"}${Math.abs(Math.round(de))} kcal vs weekdays; protein ${dp >= 0 ? "+" : "−"}${Math.abs(Math.round(dp))} g`, data: { weekday_days: wk.length, weekend_days: we.length } });
      }
    }

    // Fiber below 14 g per 1000 kcal on consecutive complete days.
    let run: string[] = [];
    let best: string[] = [];
    for (const x of days) {
      const f = x.intake?.fiber_g;
      const e = x.intake?.energy_kcal?.value;
      const low = x.complete && f?.value != null && (f.coverage ?? 0) >= 0.8 && e != null && e > 0 && f.value < (14 * e) / 1000;
      run = low ? [...run, x.date] : [];
      if (run.length > best.length) best = run;
    }
    if (best.length >= 3) {
      out.push({ id: "low_fiber_streak", fact: `${best.length} consecutive days below 14 g fiber per 1000 kcal (${best[0]} to ${best.at(-1)})`, data: { dates: best } });
    }

    // Sodium.
    const sodiumDays = complete.filter((x) => x.intake?.sodium_mg?.value != null && (x.intake.sodium_mg.coverage ?? 0) >= 0.8);
    const high = sodiumDays.filter((x) => x.intake!.sodium_mg!.value! > 2300);
    if (high.length >= 2 || high.some((x) => x.intake!.sodium_mg!.value! > 4000)) {
      const peak = high.reduce((a, b) => (b.intake!.sodium_mg!.value! > a.intake!.sodium_mg!.value! ? b : a));
      out.push({ id: "sodium_spike", fact: `${high.length} of ${sodiumDays.length} days exceeded 2,300 mg sodium; peak ${Math.round(peak.intake!.sodium_mg!.value!)} mg on ${peak.date}`, data: { dates: high.map((x) => x.date) } });
    }

    // Protein per kg body mass.
    if (d.readable.has("body")) {
      const pk = mean(complete.map((x) => x.protein_g_per_kg).filter((v): v is number => v != null));
      if (pk != null && pk < 0.8) out.push({ id: "protein_low", fact: `Mean protein ${pk.toFixed(2)} g/kg body mass, below the 0.8 g/kg RDA`, data: { protein_g_per_kg: round(pk, 2) } });
    }
  }
  return out;
}
