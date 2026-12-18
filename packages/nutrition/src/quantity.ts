// SPEC §7.1: quantity resolution, plus the free-text quantity parser the web
// client uses ("170 g", "3/4 cup", "1 portion").
import { normalizeUnit, UNITS } from './units.js';

export interface PortionLike {
  id: string;
  label: string;
  amount?: number | null;
  unit?: string | null;
  gram_weight: number | null;
  volume_ml: number | null;
}

export interface FoodQuantityInfo {
  reported_basis: 'mass' | 'volume';
  density_g_per_ml: number | null;
  default_serving_g?: number | null;
  default_serving_ml?: number | null;
  portions?: PortionLike[];
}

export interface Resolved {
  mass_g: number | null;
  volume_ml: number | null;
}

export class QuantityError extends Error {
  constructor(
    public readonly code: 'needs_density' | 'unknown_unit' | 'unknown_portion' | 'invalid_amount' | 'portion_has_no_size',
    message: string,
  ) {
    super(message);
  }
}

/** Entered quantity: either a unit (g, ml, cup, …, 'serving') or a portion id. */
export interface EnteredQuantity {
  amount: number;
  unit?: string | null;
  portion_id?: string | null;
}

export function resolveQuantity(food: FoodQuantityInfo, q: EnteredQuantity): Resolved {
  if (!Number.isFinite(q.amount) || q.amount <= 0) {
    throw new QuantityError('invalid_amount', 'amount must be a positive number');
  }
  let mass: number | null = null;
  let vol: number | null = null;

  if (q.portion_id) {
    const p = food.portions?.find((x) => x.id === q.portion_id);
    if (!p) throw new QuantityError('unknown_portion', `portion ${q.portion_id} not found for this food`);
    if (p.gram_weight != null) mass = p.gram_weight * q.amount;
    if (p.volume_ml != null) vol = p.volume_ml * q.amount;
    if (mass == null && vol == null) {
      throw new QuantityError('portion_has_no_size', `portion "${p.label}" has no known weight or volume`);
    }
  } else {
    const raw = (q.unit ?? '').trim().toLowerCase();
    if (raw === 'serving' || raw === 'servings' || raw === 'portion') {
      if (food.default_serving_g != null) mass = food.default_serving_g * q.amount;
      if (food.default_serving_ml != null) vol = food.default_serving_ml * q.amount;
      if (mass == null && vol == null) {
        throw new QuantityError('unknown_unit', 'this food has no default serving size');
      }
    } else {
      const code = normalizeUnit(raw);
      const def = code ? UNITS[code] : undefined;
      if (!def) throw new QuantityError('unknown_unit', `unknown unit "${q.unit ?? ''}"`);
      if (def.kind === 'mass') mass = def.factor * q.amount;
      else vol = def.factor * q.amount;
    }
  }

  const d = food.density_g_per_ml;
  if (d != null && d > 0) {
    if (mass == null && vol != null) mass = vol * d;
    else if (vol == null && mass != null) vol = mass / d;
  } else {
    // Without a density we can only accept a quantity on the food's own basis.
    if (food.reported_basis === 'volume' && vol == null) {
      throw new QuantityError('needs_density', 'this food is measured per 100 mL; enter a volume, pick a portion, or set a density');
    }
    if (food.reported_basis === 'mass' && mass == null) {
      throw new QuantityError('needs_density', 'this food is measured per 100 g; enter a mass, pick a portion, or set a density');
    }
  }
  return { mass_g: round4(mass), volume_ml: round4(vol) };
}

function round4(x: number | null): number | null {
  return x == null ? null : Math.round(x * 10000) / 10000;
}

const VULGAR: Record<string, number> = {
  '¼': 0.25, '½': 0.5, '¾': 0.75, '⅓': 1 / 3, '⅔': 2 / 3, '⅛': 0.125, '⅜': 0.375, '⅝': 0.625, '⅞': 0.875,
  '⅕': 0.2, '⅖': 0.4, '⅗': 0.6, '⅘': 0.8, '⅙': 1 / 6, '⅚': 5 / 6,
};

export interface ParsedQuantity {
  amount: number;
  /** Normalised unit code, 'serving', or null when the text names something else (see `word`). */
  unit: string | null;
  /** Remaining words when they aren't a known unit, e.g. "slice", "large egg". */
  word: string | null;
}

/** Parse "170 g", "170g", "3/4 cup", "1 1/2 cups", "¾ cup", "2 slices", "1.5". */
export function parseQuantityText(text: string): ParsedQuantity | null {
  let s = text.trim().toLowerCase();
  if (!s) return null;
  for (const [k, v] of Object.entries(VULGAR)) s = s.replace(new RegExp(`(\\d)?\\s*${k}`, 'g'), (_m, d) => (d ? `${d} ${v}` : ` ${v}`)).trim();
  const m = s.match(/^(\d+\/\d+|(?:\d+(?:[.,]\d+)?)(?:\s+\d+\/\d+|\s+0?\.\d+)?|\.\d+)\s*(.*)$/);
  if (!m) return null;
  const numText = m[1]!.replace(',', '.');
  let amount = 0;
  for (const part of numText.split(/\s+/)) {
    if (part.includes('/')) {
      const [a, b] = part.split('/').map(Number);
      if (!b) return null;
      amount += a! / b;
    } else amount += Number(part);
  }
  if (!Number.isFinite(amount) || amount <= 0) return null;
  const rest = (m[2] ?? '').trim();
  if (!rest) return { amount, unit: null, word: null };
  if (/^(servings?|portions?|x)$/.test(rest)) return { amount, unit: 'serving', word: null };
  const code = normalizeUnit(rest) ?? normalizeUnit(rest.replace(/s$/, ''));
  if (code) return { amount, unit: code, word: null };
  return { amount, unit: null, word: rest };
}

/** Pick the portion whose label best matches a word like "slice" or "large". */
export function matchPortion<P extends PortionLike>(portions: P[], word: string): P | null {
  const w = word.toLowerCase().replace(/s$/, '');
  return (
    portions.find((p) => p.label.toLowerCase() === w) ??
    portions.find((p) => p.label.toLowerCase().split(/[\s,()]+/).includes(w)) ??
    portions.find((p) => p.label.toLowerCase().includes(w)) ??
    null
  );
}
