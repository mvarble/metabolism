/**
 * Food energy, exercise energy and BMR/TDEE (SPEC §7.2, §7.5, §7.6).
 */

export interface Macros {
  protein_g: number | null;
  fat_g: number | null;
  carb_g: number | null;
  alcohol_g?: number | null;
}

export interface AtwaterFactors {
  protein: number;
  fat: number;
  carbohydrate: number;
}

export const GENERAL_ATWATER: AtwaterFactors = { protein: 4, fat: 9, carbohydrate: 4 };
export const ALCOHOL_KCAL_PER_G = 7;

/**
 * Energy from macronutrients. Returns null if protein, fat or carbohydrate is unknown.
 * Uses food-specific factors when given (FDC food_calorie_conversion_factor).
 */
export function energyFromMacros(m: Macros, factors: AtwaterFactors = GENERAL_ATWATER): number | null {
  if (m.protein_g == null || m.fat_g == null || m.carb_g == null) return null;
  return (
    m.protein_g * factors.protein +
    m.fat_g * factors.fat +
    m.carb_g * factors.carbohydrate +
    (m.alcohol_g ?? 0) * ALCOHOL_KCAL_PER_G
  );
}

export type EnergyOutMethod = "met_gross" | "met_net";

/** kcal from a MET value. Net subtracts 1 MET (resting) for the duration. */
export function metEnergy(met: number, bodyMassKg: number, durationS: number, method: EnergyOutMethod = "met_gross"): number {
  const hours = durationS / 3600;
  const m = method === "met_net" ? Math.max(0, met - 1) : met;
  return m * bodyMassKg * hours;
}

/** Gross exercise kcal → net, by removing 1 MET × mass × hours. */
export function netFromGross(grossKcal: number, bodyMassKg: number, durationS: number): number {
  return Math.max(0, grossKcal - bodyMassKg * (durationS / 3600));
}

export type SexForBmr = "male" | "female";

/** Mifflin–St Jeor resting energy, kcal/day. */
export function bmrMifflinStJeor(sex: SexForBmr, weightKg: number, heightCm: number, ageYears: number): number {
  return 10 * weightKg + 6.25 * heightCm - 5 * ageYears + (sex === "male" ? 5 : -161);
}

export const ACTIVITY_FACTORS = {
  sedentary: 1.2,
  light: 1.375,
  moderate: 1.55,
  active: 1.725,
  very_active: 1.9,
} as const;
export type ActivityLevel = keyof typeof ACTIVITY_FACTORS;

export function ageOn(birthDate: string, onDate: string): number {
  const [by, bm, bd] = birthDate.split("-").map(Number) as [number, number, number];
  const [y, m, d] = onDate.split("-").map(Number) as [number, number, number];
  let age = y - by;
  if (m < bm || (m === bm && d < bd)) age -= 1;
  return age;
}

/** kcal stored per kg of body-mass change, the usual approximation. */
export const KCAL_PER_KG = 7700;

/**
 * Exponentially weighted moving average over a daily series (gaps carried forward).
 * `points` must be sorted by date; returns the trend for each input point.
 */
export function ewmaTrend(points: { date: string; value: number }[], alpha = 0.1): { date: string; trend: number }[] {
  const out: { date: string; trend: number }[] = [];
  let prev: { date: string; trend: number } | null = null;
  for (const p of points) {
    if (!prev) {
      prev = { date: p.date, trend: p.value };
    } else {
      const days = Math.max(1, daysBetween(prev.date, p.date));
      // decay as if the trend was updated daily with no new info on missing days
      const a = 1 - Math.pow(1 - alpha, days);
      prev = { date: p.date, trend: prev.trend + a * (p.value - prev.trend) };
    }
    out.push(prev);
  }
  return out;
}

export function daysBetween(a: string, b: string): number {
  return Math.round((Date.parse(b + "T00:00:00Z") - Date.parse(a + "T00:00:00Z")) / 86_400_000);
}

/** Least-squares slope (per day) of y over day offsets. */
export function slopePerDay(points: { date: string; value: number }[]): number | null {
  if (points.length < 2) return null;
  const x0 = points[0]!.date;
  const xs = points.map((p) => daysBetween(x0, p.date));
  const ys = points.map((p) => p.value);
  const mx = xs.reduce((s, v) => s + v, 0) / xs.length;
  const my = ys.reduce((s, v) => s + v, 0) / ys.length;
  let num = 0;
  let den = 0;
  for (let i = 0; i < xs.length; i++) {
    num += (xs[i]! - mx) * (ys[i]! - my);
    den += (xs[i]! - mx) ** 2;
  }
  return den === 0 ? null : num / den;
}

export interface AdaptiveTdee {
  tdee_kcal: number;
  days_used: number;
  confidence: "low" | "medium" | "high";
}

/**
 * Adaptive TDEE ≈ mean intake − (trend weight slope × 7700) (SPEC §7.6).
 * `intakeDays` should already be filtered to well-covered/complete days.
 */
export function adaptiveTdee(
  intakeDays: { date: string; energy_kcal: number }[],
  weightTrend: { date: string; trend: number }[],
): AdaptiveTdee | null {
  if (intakeDays.length < 14 || weightTrend.length < 2) return null;
  const slope = slopePerDay(weightTrend.map((w) => ({ date: w.date, value: w.trend })));
  if (slope == null) return null;
  const meanIntake = intakeDays.reduce((s, d) => s + d.energy_kcal, 0) / intakeDays.length;
  const tdee = meanIntake - slope * KCAL_PER_KG;
  const n = intakeDays.length;
  const confidence = n >= 42 && weightTrend.length >= 20 ? "high" : n >= 21 && weightTrend.length >= 8 ? "medium" : "low";
  return { tdee_kcal: tdee, days_used: n, confidence };
}
