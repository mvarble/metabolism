// SPEC §3.2: every event stores occurred_at + local_date + tz.
import { badRequest } from './errors.js';

const tzCache = new Map<string, boolean>();

export function isValidTz(tz: string): boolean {
  let ok = tzCache.get(tz);
  if (ok === undefined) {
    try {
      new Intl.DateTimeFormat('en-US', { timeZone: tz });
      ok = true;
    } catch {
      ok = false;
    }
    tzCache.set(tz, ok);
  }
  return ok;
}

export function assertTz(tz: string): string {
  if (!isValidTz(tz)) throw badRequest(`unknown time zone "${tz}"`);
  return tz;
}

const fmtCache = new Map<string, Intl.DateTimeFormat>();
function fmt(tz: string): Intl.DateTimeFormat {
  let f = fmtCache.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
    fmtCache.set(tz, f);
  }
  return f;
}

function parts(d: Date, tz: string) {
  const p = Object.fromEntries(fmt(tz).formatToParts(d).map((x) => [x.type, x.value]));
  return { date: `${p.year}-${p.month}-${p.day}`, time: `${p.hour}:${p.minute}`, hour: Number(p.hour), minute: Number(p.minute) };
}

export function localDate(d: Date, tz: string): string {
  return parts(d, tz).date;
}

export function localTime(d: Date, tz: string): string {
  return parts(d, tz).time;
}

/** Decimal hour of the local day (e.g. 21.5 for 21:30). */
export function localHour(d: Date, tz: string): number {
  const p = parts(d, tz);
  return p.hour + p.minute / 60;
}

export function addDays(date: string, n: number): string {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

export function dateRange(from: string, to: string): string[] {
  const out: string[] = [];
  for (let d = from; d <= to; d = addDays(d, 1)) out.push(d);
  return out;
}

export function isWeekend(date: string): boolean {
  const day = new Date(`${date}T00:00:00Z`).getUTCDay();
  return day === 0 || day === 6;
}

/** Meal slot inferred from local time (SPEC meals:quick). */
export function slotFor(hour: number): 'breakfast' | 'lunch' | 'dinner' | 'snack' {
  if (hour >= 4 && hour < 10.5) return 'breakfast';
  if (hour >= 11 && hour < 14.5) return 'lunch';
  if (hour >= 17 && hour < 21.5) return 'dinner';
  return 'snack';
}
