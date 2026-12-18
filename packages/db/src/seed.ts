// Seeds the nutrient catalogue and source map from datasets/mappings/nutrients.csv
// (SPEC §5.4). Idempotent: upserts by code; ids follow CSV row order.
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse } from 'csv-parse/sync';
import pg from 'pg';

export function mappingsDir(): string {
  return process.env.MAPPINGS_DIR ?? fileURLToPath(new URL('../../../datasets/mappings', import.meta.url));
}

interface Row {
  code: string;
  name: string;
  unit: string;
  category: string;
  is_core: string;
  fdc_ids: string;
  fdc_nbrs: string;
  off_key: string;
  off_factor: string;
}

export async function loadNutrientRows(): Promise<Row[]> {
  const text = await readFile(path.join(mappingsDir(), 'nutrients.csv'), 'utf8');
  return parse(text, { columns: true, skip_empty_lines: true }) as Row[];
}

export async function seedNutrients(databaseUrl: string): Promise<number> {
  const rows = await loadNutrientRows();
  const client = new pg.Client({ connectionString: databaseUrl });
  await client.connect();
  try {
    await client.query('BEGIN');
    for (const [i, r] of rows.entries()) {
      const id = i + 1;
      await client.query(
        `INSERT INTO nutrient (id, code, name, unit, category, sort_order, is_core)
         VALUES ($1,$2,$3,$4,$5,$6,$7)
         ON CONFLICT (id) DO UPDATE SET code=EXCLUDED.code, name=EXCLUDED.name, unit=EXCLUDED.unit,
           category=EXCLUDED.category, sort_order=EXCLUDED.sort_order, is_core=EXCLUDED.is_core`,
        [id, r.code, r.name, r.unit, r.category, id, r.is_core === 'true'],
      );
      await client.query('DELETE FROM nutrient_source_map WHERE nutrient_id = $1', [id]);
      const add = async (source: string, kind: string, keys: string, factor: number) => {
        for (const [p, key] of keys.split('|').filter(Boolean).entries()) {
          await client.query(
            `INSERT INTO nutrient_source_map (nutrient_id, source_id, source_key, key_kind, priority, factor)
             VALUES ($1,$2,$3,$4,$5,$6)`,
            [id, source, key, kind, p + 1, factor],
          );
        }
      };
      await add('fdc', 'fdc_id', r.fdc_ids, 1);
      await add('fdc', 'fdc_nbr', r.fdc_nbrs, 1);
      if (r.off_key) await add('off', 'off_key', r.off_key, Number(r.off_factor || 1));
    }
    await client.query('COMMIT');
  } catch (e) {
    await client.query('ROLLBACK');
    throw e;
  } finally {
    await client.end();
  }
  return rows.length;
}
