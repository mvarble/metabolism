/**
 * Portion normalisation for FDC data types (research §3.8, SPEC §6.4).
 */
import { normalizeUnit, parseQuantity, type NormalizedUnit } from "@metabolism/nutrition";

export type FdcKind = "foundation" | "sr_legacy" | "fndds";

export interface RawPortion {
  amount: string | null;
  unit_name: string | null; // measure_unit.name ("cup", "undetermined", ...)
  portion_description: string | null;
  modifier: string | null;
  gram_weight: string | null;
}

export interface NormalizedPortion {
  label: string;
  amount: number;
  unit: string | null;
  gram_weight: number | null;
  volume_ml: number | null;
}

function num(s: string | null | undefined): number | null {
  if (s == null || s.trim() === "") return null;
  const n = Number(s);
  return Number.isFinite(n) ? n : null;
}

function fmtAmount(n: number): string {
  return Number.isInteger(n) ? String(n) : String(Math.round(n * 1000) / 1000);
}

/** Find a unit in free text like "cup, chopped", "cup (8 fl oz)", "fl oz", "large". */
export function unitFromText(text: string): NormalizedUnit | null {
  const t = text.trim().toLowerCase();
  if (!t) return null;
  const candidates = [
    t,
    t.split(",")[0]!.trim(),
    t.replace(/\(.*?\)/g, "").split(",")[0]!.trim(),
    t.split(/\s+/).slice(0, 2).join(" "),
    t.split(/\s+/)[0]!,
  ];
  for (const c of candidates) {
    const n = normalizeUnit(c);
    if (n) return n;
  }
  return null;
}

/** A short count noun for non-measure portions ("slice", "large", "serving"). */
function countNoun(text: string): string | null {
  const w = text.trim().toLowerCase().split(/[\s,(]+/)[0];
  return w && w.length <= 24 && /^[a-z][a-z-]*$/.test(w) ? w : null;
}

export function normalizePortion(kind: FdcKind, r: RawPortion): NormalizedPortion | null {
  let gram = num(r.gram_weight);
  if (gram != null && gram <= 0) gram = null; // FNDDS "Quantity not specified" uses 0 g
  let amount = num(r.amount) ?? 1;
  if (amount <= 0) amount = 1;
  const extra = (r.modifier ?? "").trim() || (r.portion_description ?? "").trim();
  let unit: NormalizedUnit | null = null;
  let noun: string | null = null;
  let label: string;

  const unitName = (r.unit_name ?? "").trim();
  if (unitName && unitName !== "undetermined") {
    unit = normalizeUnit(unitName);
    noun = unit ? null : countNoun(unitName);
    label = `${fmtAmount(amount)} ${unitName}${extra ? `, ${extra}` : ""}`;
  } else if (kind === "fndds") {
    // FNDDS: the unit is in portion_description ("1 cup", "1 fl oz"); modifier holds a food code.
    const desc = (r.portion_description ?? "").trim();
    if (!desc) return null;
    label = desc;
    const q = parseQuantity(desc);
    if (q) {
      amount = q.amount;
      unit = q.known ?? (q.unit ? unitFromText(q.unit) : null);
      noun = unit ? null : q.unit ? countNoun(q.unit) : null;
    } else {
      amount = 1;
    }
  } else {
    // SR Legacy (and odd Foundation rows): unit in modifier ("cup, chopped").
    const mod = (r.modifier ?? "").trim() || (r.portion_description ?? "").trim();
    if (!mod) return null;
    label = `${fmtAmount(amount)} ${mod}`;
    unit = unitFromText(mod);
    noun = unit ? null : countNoun(mod);
  }

  const volume = unit?.kind === "volume" ? amount * unit.factor : null;
  if (gram == null && volume == null) return null;
  return {
    label: label.slice(0, 200),
    amount,
    unit: unit?.unit ?? noun,
    gram_weight: gram,
    volume_ml: volume,
  };
}

/** Median g/mL over portions that have both a mass and a volume; null if none or implausible. */
export function densityFromPortions(portions: NormalizedPortion[]): number | null {
  const ds = portions
    .filter((p) => p.gram_weight != null && p.volume_ml != null && p.volume_ml > 0)
    .map((p) => p.gram_weight! / p.volume_ml!)
    .filter((d) => d >= 0.05 && d <= 3)
    .sort((a, b) => a - b);
  if (ds.length === 0) return null;
  const mid = Math.floor(ds.length / 2);
  return ds.length % 2 ? ds[mid]! : (ds[mid - 1]! + ds[mid]!) / 2;
}
