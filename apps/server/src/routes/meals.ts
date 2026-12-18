import { z } from 'zod';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { authorize } from '../auth.js';
import { auditRead } from '../audit.js';
import { appendItem, createMeal, deleteMeal, getMeal, listMeals, patchMeal, quickMeal, sourceFor } from '../services/meals.js';
import { owner, zDate, zTimestamp, zUserIdParams, zUserParams, zUuid } from './common.js';

const zItem = z.object({ food_id: zUuid, amount: z.number().positive().max(100000), unit: z.string().max(20).nullable().optional(), portion_id: zUuid.nullable().optional() });
const zSlot = z.enum(['breakfast', 'lunch', 'dinner', 'snack', 'other']);
const zSource = z.enum(['web', 'ios', 'api', 'agent', 'healthkit', 'import']);
const zMeal = z.object({
  occurred_at: zTimestamp,
  tz: z.string().max(64).optional(),
  slot: zSlot.optional(),
  note: z.string().max(2000).nullable().optional(),
  items: z.array(zItem).min(1).max(100),
  source: zSource.optional(),
});

export const mealRoutes: FastifyPluginAsyncZod = async (app) => {
  const db = app.db;

  app.get('/users/:u/meals', { schema: { tags: ['meals'], params: zUserParams, querystring: z.object({ from: zDate.optional(), to: zDate.optional() }) } }, async (req) => {
    const { ctx, owner: o } = await owner(req, req.params.u);
    await authorize(db, ctx, o.id, 'meals', 'read');
    await auditRead(db, ctx, o.id, 'meals.list');
    return listMeals(db, o.id, { from: req.query.from, to: req.query.to });
  });

  app.post('/users/:u/meals', { schema: { tags: ['meals'], params: zUserParams, body: zMeal } }, async (req, reply) => {
    const { ctx, owner: o } = await owner(req, req.params.u);
    await authorize(db, ctx, o.id, 'meals', 'write');
    return reply.code(201).send(await createMeal(db, ctx, o, req.body, ctx.actor.kind === 'agent' ? 'agent' : (req.body.source ?? sourceFor(ctx))));
  });

  app.post('/users/:u/meals::quick', { schema: { tags: ['meals'], params: zUserParams, body: zItem.extend({ tz: z.string().max(64).optional(), occurred_at: zTimestamp.optional() }) } }, async (req, reply) => {
    const { ctx, owner: o } = await owner(req, req.params.u);
    await authorize(db, ctx, o.id, 'meals', 'write');
    return reply.code(201).send(await quickMeal(db, ctx, o, req.body, sourceFor(ctx)));
  });

  app.get('/users/:u/meals/:id', { schema: { tags: ['meals'], params: zUserIdParams } }, async (req) => {
    const { ctx, owner: o } = await owner(req, req.params.u);
    await authorize(db, ctx, o.id, 'meals', 'read');
    return getMeal(db, o.id, req.params.id);
  });

  app.patch('/users/:u/meals/:id', { schema: { tags: ['meals'], params: zUserIdParams, body: zMeal.partial() } }, async (req) => {
    const { ctx, owner: o } = await owner(req, req.params.u);
    await authorize(db, ctx, o.id, 'meals', 'write');
    return patchMeal(db, ctx, o, req.params.id, req.body);
  });

  app.delete('/users/:u/meals/:id', { schema: { tags: ['meals'], params: zUserIdParams } }, async (req, reply) => {
    const { ctx, owner: o } = await owner(req, req.params.u);
    await authorize(db, ctx, o.id, 'meals', 'write');
    await deleteMeal(db, ctx, o.id, req.params.id);
    return reply.code(204).send();
  });

  app.post('/users/:u/meals/:id/items', { schema: { tags: ['meals'], params: zUserIdParams, body: zItem } }, async (req, reply) => {
    const { ctx, owner: o } = await owner(req, req.params.u);
    await authorize(db, ctx, o.id, 'meals', 'write');
    return reply.code(201).send(await appendItem(db, ctx, o.id, req.params.id, req.body));
  });
};
