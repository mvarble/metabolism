import { describe, expect, it } from 'vitest';
import { parseCompendiumPage, parsePortion, rowsSha, unitFromText } from '../src/index.js';

const mu = new Map([['1000', 'cup'], ['1001', 'tablespoon'], ['9999', 'undetermined'], ['1050', 'slice'], ['1121', 'RACC']]);

describe('unitFromText', () => {
  it.each([
    ['cup, chopped', 'cup'], ['fl oz', 'fl_oz'], ['tbsp', 'tbsp'], ['oz', 'oz'], ['cup (8 fl oz)', 'cup'],
    ['slice', 'slice'], ['large', 'large'], ['cubic inch', 'cu_in'], ['', null],
  ])('%s → %s', (t, u) => expect(unitFromText(t)).toBe(u));
});

describe('parsePortion', () => {
  it('SR: unit in modifier, volume computed', () => {
    const p = parsePortion('sr_legacy', { id: '1', amount: '1', measure_unit_id: '9999', modifier: 'cup, chopped', gram_weight: '91', seq_num: '1' }, mu, 0)!;
    expect(p).toMatchObject({ label: '1 cup, chopped', unit: 'cup', gram_weight: 91 });
    expect(p.volume_ml).toBeCloseTo(236.588, 2);
  });
  it('FNDDS: unit and amount in portion_description; modifier is a food code; blank amount → 1', () => {
    const p = parsePortion('fndds', { id: '2', amount: '', measure_unit_id: '9999', portion_description: '1 fl oz (no ice)', modifier: '10205', gram_weight: '30' }, mu, 0)!;
    expect(p).toMatchObject({ label: '1 fl oz (no ice)', unit: 'fl_oz', amount: 1, gram_weight: 30 });
    expect(p.volume_ml).toBeCloseTo(29.57, 2);
  });
  it('FNDDS: "Quantity not specified" with 0 g is dropped; with grams it is kept', () => {
    expect(parsePortion('fndds', { amount: '', measure_unit_id: '9999', portion_description: 'Quantity not specified', gram_weight: '0' }, mu, 0)).toBeNull();
    expect(parsePortion('fndds', { amount: '', measure_unit_id: '9999', portion_description: 'Quantity not specified', gram_weight: '150' }, mu, 0)?.gram_weight).toBe(150);
  });
  it('Foundation: measure_unit name', () => {
    const p = parsePortion('foundation', { amount: '2.0', measure_unit_id: '1001', gram_weight: '35.8' }, mu, 0)!;
    expect(p).toMatchObject({ label: '2 tablespoon', unit: 'tbsp', amount: 2, gram_weight: 35.8 });
    expect(p.volume_ml).toBeCloseTo(29.57, 2);
  });
});

describe('Compendium page parsing', () => {
  const html = `<table><tr><th>Specific Activity Code</th><th>MET Value</th><th>Activity Description</th></tr>
    <tr><td>12020</td><td>7.5</td><td>Jogging, general, self-selected pace</td></tr>
    <tr><td>12030</td><td>9.8</td><td>Running, 6 mph (10 min/mile) &amp; more</td></tr></table>`;
  it('extracts rows unaltered', () => {
    const rows = parseCompendiumPage(html, 'Running');
    expect(rows).toEqual([
      { code: '12020', met: 7.5, heading: 'Running', name: 'Jogging, general, self-selected pace' },
      { code: '12030', met: 9.8, heading: 'Running', name: 'Running, 6 mph (10 min/mile) & more' },
    ]);
    expect(rowsSha(rows)).toBe(rowsSha([...rows].reverse()));
  });
});
