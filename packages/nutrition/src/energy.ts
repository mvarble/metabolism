// SPEC §7.5 (exercise), §7.6 (BMR/TDEE), weight trend.

export type ExerciseMethod = 'met_gross' | 'met_net';

export function exerciseKcal(met: number, mass_kg: number, duration_s: number, method: ExerciseMethod = 'met_gross'): number {
  const h = duration_s / 3600;
  const m = method === 'met_net' ? Math.max(0, met - 1) : met;
  return round2(m * mass_kg * h);
}

/** Net active energy: gross minus 1 MET for the duration (SPEC §10.1). */
export function netFromGross(gross_kcal: number, mass_kg: number | null, duration_s: number): number {
  if (mass_kg == null) return gross_kcal;
  return round2(Math.max(0, gross_kcal - mass_kg * (duration_s / 3600)));
}

export const ACTIVITY_FACTORS = {
  sedentary: 1.2,
  light: 1.375,
  moderate: 1.55,
  active: 1.725,
  very_active: 1.9,
} as const;
export type ActivityLevel = keyof typeof ACTIVITY_FACTORS;

export function ageOn(birth: string | Date, on: string | Date): number {
  const b = new Date(birth);
  const d = new Date(on);
  let a = d.getUTCFullYear() - b.getUTCFullYear();
  if (d.getUTCMonth() < b.getUTCMonth() || (d.getUTCMonth() === b.getUTCMonth() && d.getUTCDate() < b.getUTCDate())) a--;
  return a;
}

/** Mifflin–St Jeor. Null if any input is missing. */
export function bmrMifflin(p: {
  sex: 'male' | 'female' | null | undefined;
  age: number | null | undefined;
  height_cm: number | null | undefined;
  weight_kg: number | null | undefined;
}): number | null {
  if (!p.sex || p.age == null || p.height_cm == null || p.weight_kg == null) return null;
  const base = 10 * p.weight_kg + 6.25 * p.height_cm - 5 * p.age;
  return Math.round(base + (p.sex === 'male' ? 5 : -161));
}

export function tdeeStatic(bmr: number | null, level: ActivityLevel | null | undefined): number | null {
  if (bmr == null || !level) return null;
  return Math.round(bmr * ACTIVITY_FACTORS[level]);
}

export const KCAL_PER_KG = 7700;

/**
 * EWMA weight trend (α per day). Input: one value per date (already averaged),
 * sorted ascending. Days without a value carry the trend forward.
 */
export function ewmaTrend(points: { date: string; value: number }[], alpha = 0.1): { date: string; value: number; trend: number }[] {
  const out: { date: string; value: number; trend: number }[] = [];
  let trend: number | null = null;
  let prevDate: string | null = null;
  for (const p of points) {
    if (trend == null) trend = p.value;
    else {
      // Gaps: apply the decay for each missing day (value-less days keep trend).
      const gap = prevDate ? Math.max(1, daysBetween(prevDate, p.date)) : 1;
      const a = 1 - Math.pow(1 - alpha, gap);
      trend = trend + a * (p.value - trend);
    }
    prevDate = p.date;
    out.push({ date: p.date, value: p.value, trend: round3(trend) });
  }
  return out;
}

/** Least-squares slope of y over x-days, returned per week. */
export function slopePerWeek(points: { date: string; y: number }[]): number | null {
  if (points.length < 2) return null;
  const x0 = points[0]!.date;
  const xs = points.map((p) => daysBetween(x0, p.date));
  const ys = points.map((p) => p.y);
  const n = xs.length;
  const mx = xs.reduce((a, b) => a + b, 0) / n;
  const my = ys.reduce((a, b) => a + b, 0) / n;
  let num = 0;
  let den = 0;
  for (let i = 0; i < n; i++) {
    num += (xs[i]! - mx) * (ys[i]! - my);
    den += (xs[i]! - mx) ** 2;
  }
  if (den === 0) return null;
  return round3((num / den) * 7);
}

/** §7.6 adaptive TDEE. */
export function adaptiveTdee(p: {
  meanIntakeKcal: number | null;
  trendStartKg: number | null;
  trendEndKg: number | null;
  days: number;
  intakeDays: number;
}): { kcal: number | null; confidence: 'none' | 'low' | 'medium' | 'high' } {
  if (p.meanIntakeKcal == null || p.trendStartKg == null || p.trendEndKg == null || p.days < 2 || p.intakeDays === 0) {
    return { kcal: null, confidence: 'none' };
  }
  const kcal = Math.round(p.meanIntakeKcal - ((p.trendEndKg - p.trendStartKg) * KCAL_PER_KG) / p.days);
  const completeness = p.intakeDays / p.days;
  let confidence: 'low' | 'medium' | 'high' = 'low';
  if (p.intakeDays >= 14 && completeness >= 0.6) confidence = 'medium';
  if (p.intakeDays >= 28 && completeness >= 0.8) confidence = 'high';
  return { kcal, confidence };
}

export function daysBetween(a: string, b: string): number {
  return Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86400000);
}

function round2(x: number) {
  return Math.round(x * 100) / 100;
}
function round3(x: number) {
  return Math.round(x * 1000) / 1000;
}
