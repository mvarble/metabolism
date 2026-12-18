import { describe, expect, it } from 'vitest';
import {
  QuantityError, adaptiveTdee, bmrMifflin, ewmaTrend, exerciseKcal, netFromGross, normalizeGtin,
  nutrientAmount, parseQuantityText, recipeNutrients, resolveDensity, resolveQuantity, slopePerWeek, sumWithCoverage, matchPortion,
} from '../src/index.js';

const yogurt = { reported_basis: 'mass' as const, density_g_per_ml: null, portions: [{ id: 'p1', label: '1 container', gram_weight: 170, volume_ml: null }] };
const cola = { reported_basis: 'volume' as const, density_g_per_ml: null, portions: [{ id: 'c1', label: '1 can', gram_weight: null, volume_ml: 330 }] };
const milk = { reported_basis: 'mass' as const, density_g_per_ml: 1.03 };

describe('resolveQuantity', () => {
  it('mass units', () => {
    expect(resolveQuantity(yogurt, { amount: 170, unit: 'g' })).toEqual({ mass_g: 170, volume_ml: null });
    expect(resolveQuantity(yogurt, { amount: 1, unit: 'oz' }).mass_g).toBeCloseTo(28.3495, 3);
  });
  it('portions multiply', () => {
    expect(resolveQuantity(yogurt, { amount: 2, portion_id: 'p1' })).toEqual({ mass_g: 340, volume_ml: null });
  });
  it('fills the other basis from density', () => {
    const r = resolveQuantity(milk, { amount: 1, unit: 'cup' });
    expect(r.volume_ml).toBeCloseTo(236.588, 2);
    expect(r.mass_g).toBeCloseTo(243.686, 2);
  });
  it('rejects cross-basis without density (422 needs_density)', () => {
    expect(() => resolveQuantity(cola, { amount: 100, unit: 'g' })).toThrow(QuantityError);
    try { resolveQuantity(yogurt, { amount: 1, unit: 'cup' }); } catch (e) { expect((e as QuantityError).code).toBe('needs_density'); }
  });
  it('rejects bad amounts and units', () => {
    expect(() => resolveQuantity(yogurt, { amount: 0, unit: 'g' })).toThrow(/positive/);
    expect(() => resolveQuantity(yogurt, { amount: 1, unit: 'smidgen' })).toThrow(/unknown unit/);
  });
});

describe('nutrientAmount', () => {
  it('uses matching basis, then density, else null', () => {
    expect(nutrientAmount({ per_100g: 10, per_100ml: null }, { mass_g: 170, volume_ml: null }, null)).toBe(17);
    expect(nutrientAmount({ per_100g: null, per_100ml: 44 }, { mass_g: null, volume_ml: 330 }, null)).toBeCloseTo(145.2);
    expect(nutrientAmount({ per_100g: 10, per_100ml: null }, { mass_g: null, volume_ml: 100 }, 1.1)).toBeCloseTo(11);
    expect(nutrientAmount({ per_100g: 10, per_100ml: null }, { mass_g: null, volume_ml: 100 }, null)).toBeNull();
    expect(nutrientAmount(undefined, { mass_g: 1, volume_ml: null }, null)).toBeNull();
  });
  it('resolveDensity marks derived values', () => {
    expect(resolveDensity({ per_100g: 50, per_100ml: null }, 1.2)).toEqual({ per_100g: { value: 50, derived: false }, per_100ml: { value: 60, derived: true } });
    expect(resolveDensity({ per_100g: 50, per_100ml: null }, null).per_100ml).toBeNull();
  });
});

describe('coverage', () => {
  it('is energy weighted and never treats unknown as 0', () => {
    const r = sumWithCoverage([{ value: 5, weight: 800 }, { value: null, weight: 200 }]);
    expect(r).toEqual({ value: 5, coverage: 0.8 });
    expect(sumWithCoverage([{ value: null, weight: 10 }]).value).toBeNull();
  });
});

describe('recipes', () => {
  it('per 100 g from yield, partial coverage', () => {
    const r = recipeNutrients([
      { quantity: { mass_g: 100, volume_ml: null }, density_g_per_ml: null, nutrients: { energy: { per_100g: 400, per_100ml: null }, fiber: { per_100g: 10, per_100ml: null } } },
      { quantity: { mass_g: 300, volume_ml: null }, density_g_per_ml: null, nutrients: { energy: { per_100g: 60, per_100ml: null } } },
    ], ['energy', 'fiber'], 320);
    expect(r.total_mass_g).toBe(400);
    expect(r.per_100g.energy!.value).toBeCloseTo((400 + 180) / 320 * 100);
    expect(r.per_100g.energy!.covered_fraction).toBe(1);
    expect(r.per_100g.fiber!.covered_fraction).toBe(0.25);
  });
});

describe('parseQuantityText', () => {
  it.each([
    ['170 g', 170, 'g'], ['170g', 170, 'g'], ['3/4 cup', 0.75, 'cup'], ['¾ cup', 0.75, 'cup'], ['1 1/2 cups', 1.5, 'cup'],
    ['1½ cups', 1.5, 'cup'], ['2 tbsp', 2, 'tbsp'], ['12 fl oz', 12, 'fl_oz'], ['1 serving', 1, 'serving'], ['0,5 l', 0.5, 'l'], ['2', 2, null],
  ])('%s', (t, a, u) => {
    const p = parseQuantityText(t)!;
    expect(p.amount).toBeCloseTo(a);
    expect(p.unit).toBe(u);
  });
  it('keeps unknown words for portion matching', () => {
    const p = parseQuantityText('2 slices')!;
    expect(p).toEqual({ amount: 2, unit: null, word: 'slices' });
    expect(matchPortion([{ id: 'a', label: '1 slice', gram_weight: 30, volume_ml: null }], p.word!)?.id).toBe('a');
  });
  it('rejects junk', () => { expect(parseQuantityText('abc')).toBeNull(); });
});

describe('energy', () => {
  it('MET math', () => {
    expect(exerciseKcal(10, 80, 3600)).toBe(800);
    expect(exerciseKcal(10, 80, 1800, 'met_net')).toBe(360);
    expect(netFromGross(800, 80, 3600)).toBe(720);
  });
  it('Mifflin–St Jeor', () => {
    expect(bmrMifflin({ sex: 'male', age: 30, height_cm: 180, weight_kg: 80 })).toBe(1780);
    expect(bmrMifflin({ sex: 'female', age: 30, height_cm: 165, weight_kg: 60 })).toBe(1320);
    expect(bmrMifflin({ sex: null, age: 30, height_cm: 180, weight_kg: 80 })).toBeNull();
  });
  it('EWMA trend and slope', () => {
    const t = ewmaTrend([{ date: '2026-01-01', value: 80 }, { date: '2026-01-02', value: 81 }, { date: '2026-01-04', value: 79 }]);
    expect(t[1]!.trend).toBeCloseTo(80.1);
    expect(t[2]!.trend).toBeCloseTo(80.1 + (1 - 0.81) * (79 - 80.1), 3);
    expect(slopePerWeek([{ date: '2026-01-01', y: 80 }, { date: '2026-01-08', y: 79.5 }])).toBeCloseTo(-0.5);
  });
  it('adaptive TDEE', () => {
    expect(adaptiveTdee({ meanIntakeKcal: 2000, trendStartKg: 80, trendEndKg: 79, days: 28, intakeDays: 28 })).toEqual({ kcal: 2275, confidence: 'high' });
    expect(adaptiveTdee({ meanIntakeKcal: null, trendStartKg: 80, trendEndKg: 79, days: 28, intakeDays: 28 }).kcal).toBeNull();
  });
});

describe('gtin', () => {
  it('normalises UPC-A to GTIN-14 and validates', () => {
    expect(normalizeGtin('027000732304')).toBe('00027000732304');
    expect(normalizeGtin('00027000732304')).toBe('00027000732304');
    expect(normalizeGtin('027000732305')).toBeNull();
    expect(normalizeGtin('12')).toBeNull();
  });
});
