import { z } from 'zod';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { normalizeUnit, resolveQuantity, nutrientAmount, parseQuantityText, matchPortion } from '@metabolism/nutrition';
import { authorize } from '../auth.js';
import { auditWrite } from '../audit.js';
import { badRequest, notFound } from '../errors.js';
import { lookupBarcode } from '../services/barcode.js';
import { nutrients as catalog } from '../services/catalog.js';
import {
  createCustomFood, createRecipe, decodeOffsetCursor, foodByAlias, getFoodDetail, loadFoodsForMath, quantityProblem, recentFoods, searchFoods, updateCustomFood,
} from '../services/foods.js';
import { ctxOf, owner, zUserIdParams, zUserParams, zUuid } from './common.js';

const zNutrients = z.record(z.string(), z.number().min(0).nullable());
const zPortion = z.object({ label: z.string().min(1).max(100), amount: z.number().positive().optional(), unit: z.string().max(20).nullable().optional(), gram_weight: z.number().positive().nullable().optional(), volume_ml: z.number().positive().nullable().optional() });
const zCustomFood = z.object({
  name: z.string().min(1).max(200),
  brand: z.string().max(200).nullable().optional(),
  category: z.string().max(200).nullable().optional(),
  basis: z.enum(['mass', 'volume']),
  nutrients_per: z.enum(['100', 'serving']).default('100'),
  serving_size: z.number().positive().nullable().optional(),
  serving_label: z.string().max(100).nullable().optional(),
  nutrients: zNutrients,
  density_g_per_ml: z.number().positive().max(5).nullable().optional(),
  portions: z.array(zPortion).max(30).optional(),
  gtin: z.string().regex(/^\d{14}$/).nullable().optional(),
});
const zQuantity = z.object({ amount: z.number().positive(), unit: z.string().max(20).nullable().optional(), portion_id: zUuid.nullable().optional() });

export const foodRoutes: FastifyPluginAsyncZod = async (app) => {
  const db = app.db;

  app.get('/nutrients', { schema: { tags: ['foods'] } }, async () => (await catalog(db)).list);

  app.get(
    '/foods',
    {
      schema: {
        tags: ['foods'],
        querystring: z.object({
          q: z.string().max(200).optional(),
          kind: z.enum(['generic', 'branded', 'survey', 'recipe', 'custom']).optional(),
          source: z.string().max(30).optional(),
          brand: z.string().max(100).optional(),
          has_density: z.enum(['true', 'false']).optional(),
          basis: z.enum(['mass', 'volume']).optional(),
          limit: z.coerce.number().int().min(1).max(500).default(20),
          cursor: z.string().optional(),
          for: z.string().optional(),
        }),
      },
    },
    async (req) => {
      const ctx = ctxOf(req);
      let ownerId = ctx.actor.id;
      if (req.query.for && req.query.for !== 'me') {
        const o = await owner(req, req.query.for);
        await authorize(db, ctx, o.owner.id, 'foods', 'read');
        ownerId = o.owner.id;
      }
      return searchFoods(db, {
        q: req.query.q, kind: req.query.kind, source: req.query.source, brand: req.query.brand,
        has_density: req.query.has_density === undefined ? undefined : req.query.has_density === 'true',
        basis: req.query.basis, limit: req.query.limit, offset: decodeOffsetCursor(req.query.cursor), ownerId,
      });
    },
  );

  app.get('/foods/barcode/:gtin', { schema: { tags: ['foods'], params: z.object({ gtin: z.string().max(20) }) } }, async (req, reply) => {
    ctxOf(req);
    const r = await lookupBarcode(db, app.config, req.params.gtin);
    if (!r.found) {
      return reply.code(404).type('application/problem+json').send({ type: 'https://metabolism/errors/not_found', title: 'Not found', status: 404, detail: 'no product with this barcode in the catalogue, FDC or Open Food Facts', suggest: 'create_custom' });
    }
    return { ...(await getFoodDetail(db, ctxOf(req), r.food_id)), lookup: { source: r.source, cached: r.cached } };
  });

  app.get('/foods/by-alias/:kind/:value', { schema: { tags: ['foods'], params: z.object({ kind: z.enum(['fdc_id', 'gtin14', 'off_code', 'ndb_number', 'fndds_code']), value: z.string().max(40) }) } }, async (req) => {
    const r = await foodByAlias(db, req.params.kind, req.params.value);
    if (!r) throw notFound('food');
    return { ...(await getFoodDetail(db, ctxOf(req), r.id)), superseded: r.superseded };
  });

  app.get('/foods/:id', { schema: { tags: ['foods'], params: z.object({ id: zUuid }) } }, async (req) => getFoodDetail(db, ctxOf(req), req.params.id));

  /** basis = 100g | 100ml | portion:{pid} | amount:{n}{unit} (also accepts free text "3/4 cup"). */
  app.get('/foods/:id/nutrients', { schema: { tags: ['foods'], params: z.object({ id: zUuid }), querystring: z.object({ basis: z.string().max(60).default('100g') }) } }, async (req) => {
    const ctx = ctxOf(req);
    const detail = await getFoodDetail(db, ctx, req.params.id);
    const f = (await loadFoodsForMath(db, [req.params.id])).get(req.params.id)!;
    const b = req.query.basis.trim();
    let q;
    try {
      if (b === '100g') q = resolveQuantity({ ...f, reported_basis: f.density_g_per_ml ? f.reported_basis : 'mass' }, { amount: 100, unit: 'g' });
      else if (b === '100ml') q = resolveQuantity({ ...f, reported_basis: f.density_g_per_ml ? f.reported_basis : 'volume' }, { amount: 100, unit: 'ml' });
      else if (b.startsWith('portion:')) q = resolveQuantity(f, { amount: 1, portion_id: b.slice(8) });
      else {
        const text = b.startsWith('amount:') ? b.slice(7) : b;
        const pq = parseQuantityText(text);
        if (!pq) throw badRequest('basis must be 100g, 100ml, portion:{id} or amount:{n}{unit}');
        if (pq.word) {
          const p = matchPortion(f.portions, pq.word);
          if (!p) throw badRequest(`no portion matching "${pq.word}"`);
          q = resolveQuantity(f, { amount: pq.amount, portion_id: p.id });
        } else q = resolveQuantity(f, { amount: pq.amount, unit: pq.unit ?? 'g' });
      }
    } catch (e) {
      quantityProblem(e);
    }
    const cat = await catalog(db);
    return {
      food_id: detail.id,
      name: detail.name,
      basis: b,
      quantity: q,
      nutrients: cat.list
        .filter((n) => f.nutrients[n.code])
        .map((n) => {
          const a = nutrientAmount(f.nutrients[n.code], q, f.density_g_per_ml);
          return { code: n.code, name: n.name, unit: n.unit, is_core: n.is_core, amount: a == null ? null : Math.round(a * 1000) / 1000 };
        }),
    };
  });

  app.get('/sources', { schema: { tags: ['foods'] } }, async () => db.selectFrom('data_source').selectAll().orderBy('id').execute());
  app.get('/sources/releases', { schema: { tags: ['foods'] } }, async () =>
    db.selectFrom('dataset_release').select(['id', 'source_id', 'name', 'released_on', 'sha256', 'imported_at', 'importer_git', 'stats']).orderBy('imported_at', 'desc').execute(),
  );

  app.post('/users/:u/foods', { schema: { tags: ['foods'], params: zUserParams, body: zCustomFood } }, async (req, reply) => {
    const { ctx, owner: o } = await owner(req, req.params.u);
    await authorize(db, ctx, o.id, 'foods', 'write');
    const id = await createCustomFood(db, ctx, o.id, req.body);
    await auditWrite(db, ctx, o.id, 'food.create', id);
    return reply.code(201).send(await getFoodDetail(db, ctx, id));
  });

  app.patch('/users/:u/foods/:id', { schema: { tags: ['foods'], params: zUserIdParams, body: zCustomFood.partial() } }, async (req) => {
    const { ctx, owner: o } = await owner(req, req.params.u);
    await authorize(db, ctx, o.id, 'foods', 'write');
    const id = await updateCustomFood(db, ctx, o.id, req.params.id, req.body);
    await auditWrite(db, ctx, o.id, 'food.version', id, { supersedes: req.params.id });
    return getFoodDetail(db, ctx, id);
  });

  app.delete('/users/:u/foods/:id', { schema: { tags: ['foods'], params: zUserIdParams } }, async (req, reply) => {
    const { ctx, owner: o } = await owner(req, req.params.u);
    await authorize(db, ctx, o.id, 'foods', 'write');
    // Foods are immutable and may be referenced by logs: "delete" = withdraw from search.
    const r = await db.updateTable('food').set({ is_current: false }).where('id', '=', req.params.id).where('owner_id', '=', o.id).executeTakeFirst();
    if (!Number(r.numUpdatedRows)) throw notFound('food');
    await auditWrite(db, ctx, o.id, 'food.withdraw', req.params.id);
    return reply.code(204).send();
  });

  const zRecipe = z.object({
    name: z.string().min(1).max(200),
    components: z.array(zQuantity.extend({ food_id: zUuid })).min(1).max(100),
    yield_g: z.number().positive().nullable().optional(),
    servings: z.number().positive().max(1000).nullable().optional(),
  });

  app.post('/users/:u/recipes', { schema: { tags: ['foods'], params: zUserParams, body: zRecipe } }, async (req, reply) => {
    const { ctx, owner: o } = await owner(req, req.params.u);
    await authorize(db, ctx, o.id, 'foods', 'write');
    const id = await createRecipe(db, ctx, o.id, req.body);
    await auditWrite(db, ctx, o.id, 'recipe.create', id);
    return reply.code(201).send(await getFoodDetail(db, ctx, id));
  });

  app.put('/users/:u/recipes/:id', { schema: { tags: ['foods'], params: zUserIdParams, body: zRecipe } }, async (req) => {
    const { ctx, owner: o } = await owner(req, req.params.u);
    await authorize(db, ctx, o.id, 'foods', 'write');
    const old = await db.selectFrom('food').select(['id', 'is_current']).where('id', '=', req.params.id).where('owner_id', '=', o.id).where('kind', '=', 'recipe').executeTakeFirst();
    if (!old) throw notFound('recipe');
    if (!old.is_current) throw badRequest('this recipe version has been superseded');
    const id = await createRecipe(db, ctx, o.id, req.body, old.id);
    await auditWrite(db, ctx, o.id, 'recipe.version', id, { supersedes: old.id });
    return getFoodDetail(db, ctx, id);
  });

  app.get('/users/:u/foods', { schema: { tags: ['foods'], params: zUserParams, querystring: z.object({ kind: z.enum(['custom', 'recipe']).optional() }) } }, async (req) => {
    const { ctx, owner: o } = await owner(req, req.params.u);
    await authorize(db, ctx, o.id, 'foods', 'read');
    let q = db.selectFrom('food').select(['id', 'name', 'brand', 'kind', 'reported_basis', 'energy_kcal_per_100g', 'energy_kcal_per_100ml', 'default_serving_g', 'default_serving_ml', 'serving_label', 'recipe_servings', 'created_at']).where('owner_id', '=', o.id).where('is_current', '=', true).orderBy('name');
    if (req.query.kind) q = q.where('kind', '=', req.query.kind);
    return q.execute();
  });

  app.get('/users/:u/foods/recent', { schema: { tags: ['foods'], params: zUserParams, querystring: z.object({ limit: z.coerce.number().int().min(1).max(100).default(30) }) } }, async (req) => {
    const { ctx, owner: o } = await owner(req, req.params.u);
    await authorize(db, ctx, o.id, 'meals', 'read');
    return recentFoods(db, o.id, req.query.limit);
  });

  /** Parse a free-text quantity for a food (used by the web client's live preview). */
  app.get('/foods/:id/parse-quantity', { schema: { tags: ['foods'], params: z.object({ id: zUuid }), querystring: z.object({ text: z.string().max(60) }) } }, async (req) => {
    ctxOf(req);
    const f = (await loadFoodsForMath(db, [req.params.id])).get(req.params.id);
    if (!f) throw notFound('food');
    const pq = parseQuantityText(req.query.text);
    if (!pq) throw badRequest('could not read that quantity');
    if (pq.word) {
      const p = matchPortion(f.portions, pq.word);
      if (!p) throw badRequest(`no portion matching "${pq.word}"`);
      return { amount: pq.amount, portion_id: p.id, portion_label: p.label };
    }
    return { amount: pq.amount, unit: pq.unit ?? (f.reported_basis === 'volume' ? 'ml' : 'g'), unit_normalized: normalizeUnit(pq.unit ?? '') };
  });
};
