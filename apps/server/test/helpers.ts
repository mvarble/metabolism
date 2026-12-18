import { randomBytes } from 'node:crypto';
import pg from 'pg';
import { inject } from 'vitest';
import { createDb, type Db, uuidv7 } from '@metabolism/db';
import { buildApp, type App } from '../src/app.js';
import { bootstrap } from '../src/bootstrap.js';
import { loadConfig } from '../src/config.js';
import { resetCatalogCache } from '../src/services/catalog.js';
import { withDb } from './global-setup.js';

export interface TestEnv {
  app: App;
  db: Db;
  url: string;
  foods: { yogurt: string; milk: string; cola: string; bread: string; beans: string };
  close: () => Promise<void>;
}

export async function makeEnv(): Promise<TestEnv> {
  const base = inject('pgBase');
  const name = `t_${randomBytes(6).toString('hex')}`;
  const admin = new pg.Client({ connectionString: base });
  await admin.connect();
  await admin.query(`CREATE DATABASE ${name} TEMPLATE metabolism_tmpl`);
  await admin.end();
  const url = withDb(base, name);
  const config = loadConfig({
    DATABASE_URL: url, PUBLIC_URL: 'https://metabolism.test', LOG_LEVEL: 'silent', OFFLINE: 'true',
    BOOTSTRAP_HANDLE: 'owner', BOOTSTRAP_PASSWORD: 'owner-password-1', BOOTSTRAP_TIMEZONE: 'America/Los_Angeles',
  });
  const { db } = createDb(url, 5);
  resetCatalogCache();
  await bootstrap(db, config, () => {});
  const foods = await insertFixtureFoods(db);
  const app = await buildApp(db, config);
  await app.ready();
  return {
    app, db, url, foods,
    close: async () => {
      await app.close();
      await db.destroy();
    },
  };
}

async function nid(db: Db, code: string) {
  return (await db.selectFrom('nutrient').select('id').where('code', '=', code).executeTakeFirstOrThrow()).id;
}

/** Small hand-made catalogue rows (values roughly SR-like). */
async function insertFixtureFoods(db: Db) {
  const mk = async (name: string, basis: 'mass' | 'volume', density: number | null, per100: Record<string, number>, portions: { label: string; gram_weight?: number; volume_ml?: number }[] = []) => {
    const id = uuidv7();
    await db.insertInto('food').values({
      id, kind: 'generic', name, source_id: 'fdc', source_quality: 2, reported_basis: basis, density_g_per_ml: density,
      energy_kcal_per_100g: basis === 'mass' ? per100.energy ?? null : null, energy_kcal_per_100ml: basis === 'volume' ? per100.energy ?? null : null, energy_method: 'reported',
    }).execute();
    for (const [code, v] of Object.entries(per100)) {
      await db.insertInto('food_nutrient').values({ food_id: id, nutrient_id: await nid(db, code), per_100g: basis === 'mass' ? v : null, per_100ml: basis === 'volume' ? v : null }).execute();
    }
    for (const [i, p] of portions.entries()) {
      await db.insertInto('food_portion').values({ id: uuidv7(), food_id: id, label: p.label, gram_weight: p.gram_weight ?? null, volume_ml: p.volume_ml ?? null, sort_order: i }).execute();
    }
    return id;
  };
  return {
    yogurt: await mk('Yogurt, Greek, plain, whole milk', 'mass', null, { energy: 97, protein: 9, fat: 5, carb: 3.98, sodium: 35 }, [{ label: '1 container', gram_weight: 170 }]),
    milk: await mk('Milk, whole, 3.25% milkfat', 'mass', 1.03, { energy: 61, protein: 3.15, fat: 3.25, carb: 4.8, fiber: 0, sodium: 43 }),
    cola: await mk('Cola, original', 'volume', null, { energy: 42, protein: 0, fat: 0, carb: 10.6, sodium: 4 }, [{ label: '1 can', volume_ml: 330 }]),
    bread: await mk('Bread, whole-wheat', 'mass', null, { energy: 252, protein: 12.45, fat: 3.5, carb: 42.7, fiber: 6, sodium: 450 }, [{ label: '1 slice', gram_weight: 32 }]),
    beans: await mk('Beans, black, cooked', 'mass', 0.73, { energy: 132, protein: 8.86, fat: 0.54, carb: 23.71, fiber: 8.7, sodium: 1 }),
  };
}

/** Session login returning headers for app.inject. */
export async function login(app: App, handle: string, password: string) {
  const r = await app.inject({ method: 'POST', url: '/v1/auth/login', payload: { handle, password } });
  if (r.statusCode !== 200) throw new Error(`login failed: ${r.body}`);
  const cookie = r.cookies.find((c) => c.name === 'mb_session')!;
  return { cookie: `mb_session=${cookie.value}`, 'x-csrf-token': r.json().csrf_token as string };
}

export const bearer = (t: string) => ({ authorization: `Bearer ${t}` });
