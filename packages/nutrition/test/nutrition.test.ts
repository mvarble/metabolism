import { describe, expect, it } from "vitest";
import {
  adaptiveTdee,
  ageOn,
  bmrMifflinStJeor,
  checkBasisCompatible,
  computeRecipe,
  energyFromMacros,
  ewmaTrend,
  metEnergy,
  netFromGross,
  normalizeGtin14,
  normalizeUnit,
  nutrientAmount,
  parseAmount,
  parseQuantity,
  resolveBases,
  resolveQuantity,
  sumWithCoverage,
} from "../src/index.js";

describe("units", () => {
  it("normalizes FDC/GDSN spellings", () => {
    expect(normalizeUnit("GRM")?.unit).toBe("g");
    expect(normalizeUnit("MLT")?.unit).toBe("ml");
    expect(normalizeUnit("fl oz")?.unit).toBe("fl_oz");
    expect(normalizeUnit("Tablespoons")?.unit).toBe("tbsp");
    expect(normalizeUnit("T")?.unit).toBe("tbsp");
    expect(normalizeUnit("t")?.unit).toBe("tsp");
    expect(normalizeUnit("ONZ")?.unit).toBe("oz");
    expect(normalizeUnit("slice")).toBeNull();
  });

  it("parses amounts", () => {
    expect(parseAmount("3/4")).toBeCloseTo(0.75);
    expect(parseAmount("1 1/2")).toBeCloseTo(1.5);
    expect(parseAmount("1½")).toBeCloseTo(1.5);
    expect(parseAmount("¾")).toBeCloseTo(0.75);
    expect(parseAmount("1,5")).toBeCloseTo(1.5);
    expect(parseAmount("1/0")).toBeNull();
    expect(parseAmount("abc")).toBeNull();
  });

  it("parses quantities", () => {
    expect(parseQuantity("170 g")).toMatchObject({ amount: 170, unit: "g" });
    expect(parseQuantity("330ml")).toMatchObject({ amount: 330, unit: "ml" });
    expect(parseQuantity("3/4 cup")).toMatchObject({ amount: 0.75, unit: "cup" });
    expect(parseQuantity("2 slices")).toMatchObject({ amount: 2, unit: "slices", known: null });
    expect(parseQuantity("2")).toMatchObject({ amount: 2, unit: null });
    expect(parseQuantity("0 g")).toBeNull();
  });
});

describe("quantity resolution", () => {
  it("resolves mass and fills volume from density", () => {
    const r = resolveQuantity({ amount: 1, unit: "cup" }, 1.03);
    expect(r.ok && r.value.volume_ml).toBeCloseTo(236.588, 2);
    expect(r.ok && r.value.mass_g).toBeCloseTo(243.686, 2);
  });

  it("uses portions with partial amounts", () => {
    const r = resolveQuantity({ amount: 1, portion: { amount: 0.5, gram_weight: 120, volume_ml: 118.3 } }, null);
    expect(r).toEqual({ ok: true, value: { mass_g: 240, volume_ml: 236.6 } });
  });

  it("rejects unknown units and bad amounts", () => {
    expect(resolveQuantity({ amount: 1, unit: "handful" }, null)).toMatchObject({ ok: false, error: { code: "unknown_unit" } });
    expect(resolveQuantity({ amount: -1, unit: "g" }, null)).toMatchObject({ ok: false, error: { code: "invalid_amount" } });
  });

  it("flags needs_density for a volume-basis food logged in grams", () => {
    const r = resolveQuantity({ amount: 100, unit: "g" }, null);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(checkBasisCompatible({ reported_basis: "volume", density_g_per_ml: null }, r.value)).toEqual({
      code: "needs_density",
      have: "mass",
      need: "volume",
    });
    expect(checkBasisCompatible({ reported_basis: "volume", density_g_per_ml: 1.04 }, r.value)).toBeNull();
  });
});

describe("nutrient amounts", () => {
  it("uses whichever basis is available", () => {
    expect(nutrientAmount({ per_100g: 10, per_100ml: null }, { mass_g: 50, volume_ml: null }, null)).toBe(5);
    expect(nutrientAmount({ per_100g: null, per_100ml: 44 }, { mass_g: null, volume_ml: 330 }, null)).toBeCloseTo(145.2);
    expect(nutrientAmount({ per_100g: null, per_100ml: 44 }, { mass_g: 330, volume_ml: null }, null)).toBeNull();
    expect(nutrientAmount({ per_100g: null, per_100ml: 44 }, { mass_g: 343.2, volume_ml: null }, 1.04)).toBeCloseTo(145.2);
  });

  it("derives the missing basis for display", () => {
    expect(resolveBases({ per_100g: 100, per_100ml: null }, 1.2)).toEqual({
      per_100g: { value: 100, derived: false },
      per_100ml: { value: 120, derived: true },
    });
    expect(resolveBases({ per_100g: 100, per_100ml: null }, null).per_100ml).toBeNull();
  });
});

describe("energy", () => {
  it("computes 4/9/4 + alcohol", () => {
    expect(energyFromMacros({ protein_g: 10, fat_g: 10, carb_g: 10, alcohol_g: 1 })).toBe(177);
    expect(energyFromMacros({ protein_g: 10, fat_g: null, carb_g: 10 })).toBeNull();
    expect(energyFromMacros({ protein_g: 10, fat_g: 1, carb_g: 0 }, { protein: 4.27, fat: 8.79, carbohydrate: 3.87 })).toBeCloseTo(51.49);
  });

  it("computes MET energy", () => {
    expect(metEnergy(9.8, 80, 3600)).toBeCloseTo(784);
    expect(metEnergy(9.8, 80, 1800, "met_net")).toBeCloseTo(352);
    expect(netFromGross(784, 80, 3600)).toBeCloseTo(704);
  });

  it("computes BMR and age", () => {
    expect(bmrMifflinStJeor("male", 80, 180, 35)).toBeCloseTo(1755);
    expect(bmrMifflinStJeor("female", 60, 165, 30)).toBeCloseTo(1320.25);
    expect(ageOn("1990-12-08", "2026-12-07")).toBe(35);
    expect(ageOn("1990-12-07", "2026-12-07")).toBe(36);
  });

  it("smooths weight and estimates adaptive TDEE", () => {
    const days = Array.from({ length: 28 }, (_, i) => {
      const d = new Date(Date.UTC(2026, 10, 1 + i)).toISOString().slice(0, 10);
      return { date: d, value: 80 - (0.5 / 7) * i };
    });
    const trend = ewmaTrend(days);
    expect(trend).toHaveLength(28);
    expect(trend[27]!.trend).toBeGreaterThan(days[27]!.value); // lags a falling series
    const est = adaptiveTdee(
      days.map((d) => ({ date: d.date, energy_kcal: 2000 })),
      days.map((d) => ({ date: d.date, trend: d.value })),
    );
    // losing 0.5 kg/week at 2000 kcal → TDEE ≈ 2000 + 550
    expect(est?.tdee_kcal).toBeCloseTo(2550, 0);
    expect(est?.confidence).toBe("medium");
  });
});

describe("recipes", () => {
  it("sums components and reports coverage", () => {
    const r = computeRecipe([
      { quantity: { mass_g: 80, volume_ml: null }, density_g_per_ml: null, nutrients: { energy: { per_100g: 375, per_100ml: null }, fiber: { per_100g: 10, per_100ml: null } } },
      { quantity: { mass_g: null, volume_ml: 200 }, density_g_per_ml: 1.03, nutrients: { energy: { per_100g: 61, per_100ml: null } } },
    ]);
    expect(r.total_mass_g).toBeCloseTo(286);
    expect(r.nutrients.energy!.per_100g).toBeCloseTo(((300 + 125.66) / 286) * 100, 1);
    expect(r.nutrients.energy!.coverage).toBe(1);
    expect(r.nutrients.fiber!.coverage).toBeCloseTo(80 / 286);
  });

  it("uses cooked yield", () => {
    const r = computeRecipe([{ quantity: { mass_g: 100, volume_ml: null }, density_g_per_ml: null, nutrients: { energy: { per_100g: 100, per_100ml: null } } }], 50);
    expect(r.nutrients.energy!.per_100g).toBe(200);
  });

  it("reports components it could not weigh", () => {
    const r = computeRecipe([{ quantity: { mass_g: null, volume_ml: 100 }, density_g_per_ml: null, nutrients: {} }]);
    expect(r.unresolved_components).toEqual([0]);
  });
});

describe("gtin", () => {
  it("normalizes padding and validates check digits", () => {
    expect(normalizeGtin14("00027000732304")).toBe("00027000732304");
    expect(normalizeGtin14("027000732304")).toBe("00027000732304");
    expect(normalizeGtin14("5449000000996")).toBe("05449000000996");
    expect(normalizeGtin14("5449000000997")).toBeNull();
    expect(normalizeGtin14("123")).toBeNull();
  });
});

describe("coverage", () => {
  it("never treats null as zero", () => {
    const r = sumWithCoverage([
      { amount: 5, energy_kcal: 300, mass_g: 100 },
      { amount: null, energy_kcal: 100, mass_g: 100 },
    ]);
    expect(r).toEqual({ value: 5, coverage: 0.75 });
    expect(sumWithCoverage([{ amount: null, energy_kcal: 100, mass_g: 1 }])).toEqual({ value: null, coverage: 0 });
    expect(sumWithCoverage([])).toEqual({ value: null, coverage: null });
  });
});
