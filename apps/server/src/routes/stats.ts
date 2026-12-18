import { z } from 'zod';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import type { Db } from '@metabolism/db';
import { authorize, type Ctx, readableResources, requireOwner } from '../auth.js';
import { auditRead } from '../audit.js';
import { badRequest } from '../errors.js';
import { nutrients as catalog } from '../services/catalog.js';
import { buildDigest, digestMarkdown } from '../services/digest.js';
import { dailyRows, deltaSummary, energyBalance, loadStats, nutrientTotals, summarize, timing, topFoods, weightSeries } from '../services/stats.js';
import { addDays, localDate } from '../time.js';
import { owner, zDate, zUserParams } from './common.js';

const zRange = z.object({ from: zDate.optional(), to: zDate.optional(), tz: z.string().optional() });

export function defaultRange(tz: string, from?: string, to?: string, days = 14) {
  const t = to ?? localDate(new Date(), tz);
  const f = from ?? addDays(t, -(days - 1));
  if (f > t) throw badRequest('from must be ≤ to');
  if ((Date.parse(t) - Date.parse(f)) / 86400000 > 3700) throw badRequest('range is limited to ~10 years');
  return { from: f, to: t };
}

export async function statsAccess(db: Db, ctx: Ctx, ownerId: string) {
  await authorize(db, ctx, ownerId, 'stats', 'read');
  return readableResources(db, ctx, ownerId);
}

export const statsRoutes: FastifyPluginAsyncZod = async (app) => {
  const db = app.db;

  app.get('/users/:u/stats/daily', { schema: { tags: ['stats'], params: zUserParams, querystring: zRange } }, async (req) => {
    const { ctx, owner: o } = await owner(req, req.params.u);
    const readable = await statsAccess(db, ctx, o.id);
    await auditRead(db, ctx, o.id, 'stats.daily');
    const r = defaultRange(req.query.tz ?? o.timezone, req.query.from, req.query.to);
    return { from: r.from, to: r.to, omitted: ['meals', 'exercise', 'body', 'profile'].filter((x) => !readable.has(x as never)), days: dailyRows(await loadStats(db, o.id, r.from, r.to, readable)) };
  });

  app.get('/users/:u/stats/summary', { schema: { tags: ['stats'], params: zUserParams, querystring: z.object({ window: z.enum(['7d', '28d', '90d']).default('7d'), end: zDate.optional() }) } }, async (req) => {
    const { ctx, owner: o } = await owner(req, req.params.u);
    const readable = await statsAccess(db, ctx, o.id);
    await auditRead(db, ctx, o.id, 'stats.summary');
    const n = Number(req.query.window.replace('d', ''));
    const end = req.query.end ?? localDate(new Date(), o.timezone);
    const from = addDays(end, -(n - 1));
    const data = await loadStats(db, o.id, from, end, readable);
    const prevData = await loadStats(db, o.id, addDays(from, -n), addDays(from, -1), readable);
    const cur = summarize(data, dailyRows(data));
    const prev = summarize(prevData, dailyRows(prevData));
    return { window: req.query.window, ...cur, previous: { from: prev.from, to: prev.to, days_complete: prev.days_complete, averages_complete_days: prev.averages_complete_days, weight: prev.weight, energy_balance: prev.energy_balance }, delta: deltaSummary(cur, prev) };
  });

  app.get('/users/:u/stats/nutrients', { schema: { tags: ['stats'], params: zUserParams, querystring: zRange.extend({ nutrients: z.string().optional() }) } }, async (req) => {
    const { ctx, owner: o } = await owner(req, req.params.u);
    const readable = await statsAccess(db, ctx, o.id);
    const r = defaultRange(req.query.tz ?? o.timezone, req.query.from, req.query.to);
    const cat = await catalog(db);
    const codes = req.query.nutrients ? req.query.nutrients.split(',').map((s) => s.trim()) : cat.list.map((n) => n.code);
    for (const c of codes) if (!cat.byCode.has(c)) throw badRequest(`unknown nutrient ${c}`);
    if (!codes.includes('energy')) codes.unshift('energy');
    const data = await loadStats(db, o.id, r.from, r.to, readable, codes);
    const t = nutrientTotals(data, dailyRows(data));
    return { ...t, nutrients: Object.fromEntries(Object.entries(t.nutrients).map(([c, v]) => [c, { ...v, unit: cat.byCode.get(c)!.unit, name: cat.byCode.get(c)!.name }])) };
  });

  app.get('/users/:u/stats/top-foods', { schema: { tags: ['stats'], params: zUserParams, querystring: zRange.extend({ by: z.enum(['energy', 'protein', 'sodium', 'count']).default('energy'), limit: z.coerce.number().int().min(1).max(100).default(10) }) } }, async (req) => {
    const { ctx, owner: o } = await owner(req, req.params.u);
    const readable = await statsAccess(db, ctx, o.id);
    if (!readable.has('meals')) return { by: req.query.by, items: [], omitted: ['meals'] };
    const r = defaultRange(req.query.tz ?? o.timezone, req.query.from, req.query.to, 28);
    const data = await loadStats(db, o.id, r.from, r.to, readable, ['energy', 'protein', 'sodium']);
    return { from: r.from, to: r.to, by: req.query.by, items: topFoods(data, req.query.by, req.query.limit) };
  });

  app.get('/users/:u/stats/timing', { schema: { tags: ['stats'], params: zUserParams, querystring: zRange } }, async (req) => {
    const { ctx, owner: o } = await owner(req, req.params.u);
    const readable = await statsAccess(db, ctx, o.id);
    const r = defaultRange(req.query.tz ?? o.timezone, req.query.from, req.query.to, 28);
    const data = await loadStats(db, o.id, r.from, r.to, readable, ['energy']);
    return { from: r.from, to: r.to, ...timing(data, dailyRows(data)) };
  });

  app.get('/users/:u/stats/weight', { schema: { tags: ['stats'], params: zUserParams, querystring: zRange } }, async (req) => {
    const { ctx, owner: o } = await owner(req, req.params.u);
    const readable = await statsAccess(db, ctx, o.id);
    if (!readable.has('body')) return { points: [], omitted: ['body'] };
    await auditRead(db, ctx, o.id, 'stats.weight');
    const r = defaultRange(req.query.tz ?? o.timezone, req.query.from, req.query.to, 90);
    return { from: r.from, to: r.to, ...weightSeries(await loadStats(db, o.id, r.from, r.to, readable, ['energy'])) };
  });

  app.get('/users/:u/stats/energy-balance', { schema: { tags: ['stats'], params: zUserParams, querystring: zRange } }, async (req) => {
    const { ctx, owner: o } = await owner(req, req.params.u);
    const readable = await statsAccess(db, ctx, o.id);
    const r = defaultRange(req.query.tz ?? o.timezone, req.query.from, req.query.to, 28);
    const data = await loadStats(db, o.id, r.from, r.to, readable);
    return { from: r.from, to: r.to, ...energyBalance(data, dailyRows(data)) };
  });

  app.get('/users/:u/digest', { schema: { tags: ['stats'], params: zUserParams, querystring: z.object({ days: z.coerce.number().int().min(1).max(90).default(14), format: z.enum(['json', 'markdown']).default('json') }) } }, async (req, reply) => {
    const { ctx, owner: o } = await owner(req, req.params.u);
    await statsAccess(db, ctx, o.id);
    await authorize(db, ctx, o.id, 'goals', 'read');
    await auditRead(db, ctx, o.id, 'digest');
    const d = await buildDigest(db, ctx, o, req.query.days);
    if (req.query.format === 'markdown') return reply.type('text/markdown; charset=utf-8').send(digestMarkdown(d));
    return d;
  });

  app.get('/export', { schema: { tags: ['export'], querystring: z.object({ format: z.enum(['json', 'csv']).default('json'), table: z.enum(['meals', 'meal_items', 'exercise', 'body', 'goals', 'notes', 'foods']).optional() }) } }, async (req, reply) => {
    const { ctx, owner: o } = await owner(req, 'me');
    requireOwner(ctx, o.id, 'export');
    if (!ctx.allScopes && !ctx.scopes.has('account')) throw badRequest('export needs a browser session or a token with the account scope');
    const uid = o.id;
    const tables = {
      profile: () => db.selectFrom('user_profile').selectAll().where('user_id', '=', uid).execute(),
      goals: () => db.selectFrom('goal_version').selectAll().where('user_id', '=', uid).orderBy('version').execute(),
      meals: () => db.selectFrom('meal').selectAll().where('user_id', '=', uid).orderBy('occurred_at').execute(),
      meal_items: () =>
        db.selectFrom('meal_item').innerJoin('meal', 'meal.id', 'meal_item.meal_id').innerJoin('food', 'food.id', 'meal_item.food_id')
          .selectAll('meal_item').select(['meal.local_date', 'meal.occurred_at', 'meal.slot', 'food.name as food_name', 'food.source_id as food_source'])
          .where('meal.user_id', '=', uid).orderBy('meal.occurred_at').orderBy('meal_item.position').execute(),
      exercise: () => db.selectFrom('exercise_log').selectAll().where('user_id', '=', uid).orderBy('started_at').execute(),
      body: () => db.selectFrom('body_measurement').selectAll().where('user_id', '=', uid).orderBy('measured_at').execute(),
      notes: () => db.selectFrom('note').selectAll().where('user_id', '=', uid).orderBy('created_at').execute(),
      foods: async () => {
        const foods = await db.selectFrom('food').selectAll().where('owner_id', '=', uid).execute();
        const ids = foods.map((f) => f.id);
        const [nut, por, comp] = ids.length
          ? await Promise.all([
              db.selectFrom('food_nutrient').selectAll().where('food_id', 'in', ids).execute(),
              db.selectFrom('food_portion').selectAll().where('food_id', 'in', ids).execute(),
              db.selectFrom('recipe_component').selectAll().where('recipe_id', 'in', ids).execute(),
            ])
          : [[], [], []];
        return foods.map(({ search_tsv: _t, ...f }) => ({ ...f, nutrients: nut.filter((n) => n.food_id === f.id), portions: por.filter((p) => p.food_id === f.id), components: comp.filter((c) => c.recipe_id === f.id) }));
      },
      grants: () => db.selectFrom('access_grant').selectAll().where('owner_id', '=', uid).execute(),
      day_marks: () => db.selectFrom('day_mark').selectAll().where('user_id', '=', uid).execute(),
    };
    if (req.query.format === 'csv') {
      const t = req.query.table ?? 'meal_items';
      const rows = (await tables[t]()) as Record<string, unknown>[];
      const cols = [...new Set(rows.flatMap((r) => Object.keys(r)))].filter((c) => !['nutrients', 'portions', 'components', 'search_tsv'].includes(c));
      const esc = (v: unknown) => {
        if (v == null) return '';
        const s = v instanceof Date ? v.toISOString() : typeof v === 'object' ? JSON.stringify(v) : String(v);
        return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
      };
      reply.header('content-disposition', `attachment; filename="metabolism-${t}.csv"`);
      return reply.type('text/csv; charset=utf-8').send([cols.join(','), ...rows.map((r) => cols.map((c) => esc(r[c])).join(','))].join('\n') + '\n');
    }
    const out: Record<string, unknown> = { exported_at: new Date().toISOString(), user: { id: o.id, handle: o.handle, timezone: o.timezone } };
    for (const [k, fn] of Object.entries(tables)) out[k] = await fn();
    reply.header('content-disposition', 'attachment; filename="metabolism-export.json"');
    return out;
  });
};
