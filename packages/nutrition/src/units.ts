/**
 * Unit tables and parsing (SPEC §3.1, §7.1, §7.4). US customary volumes.
 */

export type UnitKind = "mass" | "volume";

/** grams per unit */
export const MASS_UNITS = {
  mg: 0.001,
  g: 1,
  kg: 1000,
  oz: 28.349523125,
  lb: 453.59237,
} as const;

/** millilitres per unit (US customary) */
export const VOLUME_UNITS = {
  ml: 1,
  cl: 10,
  dl: 100,
  l: 1000,
  tsp: 4.92892159375,
  tbsp: 14.78676478125,
  fl_oz: 29.5735295625,
  cup: 236.5882365,
  pint: 473.176473,
  quart: 946.352946,
  gallon: 3785.411784,
  cubic_inch: 16.387064,
} as const;

export type MassUnit = keyof typeof MASS_UNITS;
export type VolumeUnit = keyof typeof VOLUME_UNITS;
export type CanonicalUnit = MassUnit | VolumeUnit;

const ALIASES: Record<string, CanonicalUnit> = {
  // mass
  mg: "mg", milligram: "mg", milligrams: "mg",
  g: "g", gr: "g", gm: "g", grm: "g", gram: "g", grams: "g", gramm: "g",
  kg: "kg", kilo: "kg", kilos: "kg", kilogram: "kg", kilograms: "kg",
  oz: "oz", onz: "oz", ounce: "oz", ounces: "oz",
  lb: "lb", lbs: "lb", lbr: "lb", pound: "lb", pounds: "lb",
  // volume
  ml: "ml", mlt: "ml", milliliter: "ml", milliliters: "ml", millilitre: "ml", millilitres: "ml",
  cc: "ml", "cubic centimeter": "ml", "cubic centimeters": "ml",
  cl: "cl", dl: "dl",
  l: "l", ltr: "l", liter: "l", liters: "l", litre: "l", litres: "l",
  tsp: "tsp", t: "tsp", teaspoon: "tsp", teaspoons: "tsp",
  tbsp: "tbsp", tbs: "tbsp", tbl: "tbsp", tablespoon: "tbsp", tablespoons: "tbsp",
  "fl oz": "fl_oz", "fl. oz": "fl_oz", "fl.oz": "fl_oz", floz: "fl_oz", fl_oz: "fl_oz", "fluid ounce": "fl_oz",
  "fluid ounces": "fl_oz", foz: "fl_oz",
  cup: "cup", cups: "cup", c: "cup",
  pint: "pint", pints: "pint", pt: "pint",
  quart: "quart", quarts: "quart", qt: "quart",
  gallon: "gallon", gallons: "gallon", gal: "gallon", gll: "gallon",
  "cubic inch": "cubic_inch", "cubic inches": "cubic_inch", cubic_inch: "cubic_inch",
};

export interface NormalizedUnit {
  unit: CanonicalUnit;
  kind: UnitKind;
  /** grams (mass) or millilitres (volume) per one unit */
  factor: number;
}

export function normalizeUnit(raw: string): NormalizedUnit | null {
  const key = raw.trim().toLowerCase().replace(/\s+/g, " ").replace(/\.$/, "");
  // "T" (capital) conventionally means tablespoon, "t" teaspoon.
  const unit = raw.trim() === "T" ? "tbsp" : ALIASES[key];
  if (!unit) return null;
  if (unit in MASS_UNITS) return { unit, kind: "mass", factor: MASS_UNITS[unit as MassUnit] };
  return { unit, kind: "volume", factor: VOLUME_UNITS[unit as VolumeUnit] };
}

const VULGAR: Record<string, number> = {
  "¼": 0.25, "½": 0.5, "¾": 0.75, "⅓": 1 / 3, "⅔": 2 / 3, "⅛": 0.125, "⅜": 0.375, "⅝": 0.625, "⅞": 0.875,
  "⅕": 0.2, "⅖": 0.4, "⅗": 0.6, "⅘": 0.8, "⅙": 1 / 6, "⅚": 5 / 6,
};

/**
 * Parse a numeric amount: "2", "1.5", "1,5", "3/4", "1 1/2", "1½", "¾".
 * Returns null if it isn't a positive finite number.
 */
export function parseAmount(raw: string): number | null {
  let s = raw.trim();
  if (!s) return null;
  let total = 0;
  const vulgar = [...s].find((ch) => ch in VULGAR);
  if (vulgar) {
    total += VULGAR[vulgar]!;
    s = s.replace(vulgar, "").trim();
    if (!s) return total;
  }
  const mixed = /^(\d+)\s+(\d+)\/(\d+)$/.exec(s);
  if (mixed) {
    const d = Number(mixed[3]);
    if (d === 0) return null;
    return total + Number(mixed[1]) + Number(mixed[2]) / d;
  }
  const frac = /^(\d+)\/(\d+)$/.exec(s);
  if (frac) {
    const d = Number(frac[2]);
    if (d === 0) return null;
    return total + Number(frac[1]) / d;
  }
  if (/^\d+([.,]\d+)?$|^[.,]\d+$/.test(s)) {
    const n = Number(s.replace(",", "."));
    return total + n;
  }
  return null;
}

export interface ParsedQuantity {
  amount: number;
  /** canonical unit, or the raw trailing word (e.g. "slice", "portion") when not a known unit, or null */
  unit: string | null;
  known: NormalizedUnit | null;
}

/** Parse free text like "170 g", "3/4 cup", "1½ tbsp", "2 slices", "330ml". */
export function parseQuantity(raw: string): ParsedQuantity | null {
  const s = raw.trim();
  const m = /^((?:\d+\s+\d+\/\d+)|(?:\d+\/\d+)|(?:\d*[¼½¾⅓⅔⅛⅜⅝⅞⅕⅖⅗⅘⅙⅚])|(?:\d+[¼½¾⅓⅔⅛⅜⅝⅞⅕⅖⅗⅘⅙⅚]?)|(?:\d*[.,]\d+))\s*(.*)$/u.exec(s);
  if (!m) return null;
  const amount = parseAmount(m[1]!);
  if (amount === null || amount <= 0) return null;
  const rest = (m[2] ?? "").trim();
  if (!rest) return { amount, unit: null, known: null };
  const known = normalizeUnit(rest);
  return { amount, unit: known ? known.unit : rest.toLowerCase(), known };
}

/** Convert a value expressed in `unit` to grams or millilitres. */
export function toBase(amount: number, unit: string): { kind: UnitKind; value: number } | null {
  const n = normalizeUnit(unit);
  if (!n) return null;
  return { kind: n.kind, value: amount * n.factor };
}

export const KJ_PER_KCAL = 4.184;
