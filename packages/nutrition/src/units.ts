// SPEC §7.4: the single unit table. US customary volumes.

export type UnitKind = 'mass' | 'volume' | 'count';

export interface UnitDef {
  code: string;
  kind: UnitKind;
  /** grams per unit (mass) or millilitres per unit (volume). */
  factor: number;
  label: string;
}

export const UNITS: Record<string, UnitDef> = {
  g: { code: 'g', kind: 'mass', factor: 1, label: 'g' },
  kg: { code: 'kg', kind: 'mass', factor: 1000, label: 'kg' },
  mg: { code: 'mg', kind: 'mass', factor: 0.001, label: 'mg' },
  oz: { code: 'oz', kind: 'mass', factor: 28.349523125, label: 'oz' },
  lb: { code: 'lb', kind: 'mass', factor: 453.59237, label: 'lb' },
  ml: { code: 'ml', kind: 'volume', factor: 1, label: 'mL' },
  l: { code: 'l', kind: 'volume', factor: 1000, label: 'L' },
  dl: { code: 'dl', kind: 'volume', factor: 100, label: 'dL' },
  tsp: { code: 'tsp', kind: 'volume', factor: 4.92892159375, label: 'tsp' },
  tbsp: { code: 'tbsp', kind: 'volume', factor: 14.78676478125, label: 'tbsp' },
  fl_oz: { code: 'fl_oz', kind: 'volume', factor: 29.5735295625, label: 'fl oz' },
  cup: { code: 'cup', kind: 'volume', factor: 236.5882365, label: 'cup' },
  pint: { code: 'pint', kind: 'volume', factor: 473.176473, label: 'pint' },
  quart: { code: 'quart', kind: 'volume', factor: 946.352946, label: 'quart' },
  gallon: { code: 'gallon', kind: 'volume', factor: 3785.411784, label: 'gallon' },
  cu_in: { code: 'cu_in', kind: 'volume', factor: 16.387064, label: 'cubic inch' },
};

/** Aliases → unit code. Lower-case keys. Also used by the FDC portion parser. */
export const UNIT_ALIASES: Record<string, string> = {
  g: 'g', gram: 'g', grams: 'g', gr: 'g', gm: 'g', grm: 'g',
  kg: 'kg', kilogram: 'kg', kilograms: 'kg', kilo: 'kg', kilos: 'kg',
  mg: 'mg', milligram: 'mg', milligrams: 'mg',
  oz: 'oz', ounce: 'oz', ounces: 'oz', onz: 'oz',
  lb: 'lb', lbs: 'lb', pound: 'lb', pounds: 'lb', lbr: 'lb',
  ml: 'ml', mls: 'ml', milliliter: 'ml', milliliters: 'ml', millilitre: 'ml', millilitres: 'ml', mlt: 'ml', cc: 'ml',
  l: 'l', liter: 'l', liters: 'l', litre: 'l', litres: 'l', ltr: 'l',
  dl: 'dl', deciliter: 'dl', decilitre: 'dl',
  tsp: 'tsp', t: 'tsp', teaspoon: 'tsp', teaspoons: 'tsp', tsps: 'tsp',
  tbsp: 'tbsp', tbs: 'tbsp', tbl: 'tbsp', tablespoon: 'tbsp', tablespoons: 'tbsp', tbsps: 'tbsp',
  'fl oz': 'fl_oz', 'fl. oz': 'fl_oz', 'fl.oz': 'fl_oz', 'fluid ounce': 'fl_oz', 'fluid ounces': 'fl_oz', floz: 'fl_oz', fl_oz: 'fl_oz', 'fl oz.': 'fl_oz',
  cup: 'cup', cups: 'cup', c: 'cup',
  pint: 'pint', pints: 'pint', pt: 'pint',
  quart: 'quart', quarts: 'quart', qt: 'quart',
  gallon: 'gallon', gallons: 'gallon', gal: 'gallon', gll: 'gallon',
  'cubic inch': 'cu_in', 'cubic inches': 'cu_in', 'cu in': 'cu_in', cu_in: 'cu_in', 'cubic centimeter': 'ml', 'cubic centimeters': 'ml',
};

export function normalizeUnit(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const k = raw.trim().toLowerCase().replace(/\s+/g, ' ').replace(/\.$/, '');
  return UNIT_ALIASES[k] ?? (UNITS[k] ? k : null);
}

export function unitDef(code: string): UnitDef | undefined {
  return UNITS[code];
}

export const KCAL_TO_KJ = 4.184;
