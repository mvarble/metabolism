import { z } from 'zod';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { authorize } from '../auth.js';
import { auditRead } from '../audit.js';
import {
  batchBody, batchExercise, createBody, createExercise, createExerciseType, deleteBody, deleteExercise, getExercise, listBody, listExercise, patchExercise, searchExerciseTypes,
} from '../services/activity.js';
import { sourceFor } from '../services/meals.js';
import { ctxOf, owner, zDate, zTimestamp, zUserIdParams, zUserParams, zUuid } from './common.js';

const zSource = z.enum(['web', 'ios', 'api', 'agent', 'healthkit', 'import']);
const zExercise = z.object({
  started_at: zTimestamp,
  tz: z.string().max(64).optional(),
  duration_s: z.number().positive().max(7 * 24 * 3600),
  exercise_type_id: zUuid.nullable().optional(),
  label: z.string().max(200).nullable().optional(),
  met: z.number().positive().max(30).nullable().optional(),
  energy_kcal: z.number().min(0).max(20000).nullable().optional(),
  energy_method: z.enum(['met_gross', 'met_net', 'device', 'user']).optional(),
  distance_m: z.number().min(0).max(1e6).nullable().optional(),
  avg_hr_bpm: z.number().int().min(20).max(250).nullable().optional(),
  details: z.record(z.string(), z.unknown()).nullable().optional(),
  external_id: z.string().max(200).nullable().optional(),
  source: zSource.optional(),
});
const zMetric = z.enum(['weight_kg', 'body_fat_pct', 'waist_cm', 'resting_hr_bpm', 'sleep_h', 'steps']);
const zBody = z.object({ measured_at: zTimestamp, tz: z.string().max(64).optional(), metric: zMetric, value: z.number(), external_id: z.string().max(200).nullable().optional(), source: zSource.optional() });

export const activityRoutes: FastifyPluginAsyncZod = async (app) => {
  const db = app.db;
  const src = (ctx: ReturnType<typeof ctxOf>, s?: z.infer<typeof zSource>) => (ctx.actor.kind === 'agent' ? 'agent' : (s ?? sourceFor(ctx)));

  app.get('/exercise-types', { schema: { tags: ['exercise'], querystring: z.object({ q: z.string().max(200).optional(), limit: z.coerce.number().int().min(1).max(200).default(30) }) } }, async (req) =>
    searchExerciseTypes(db, ctxOf(req).actor.id, req.query.q, req.query.limit),
  );

  app.post('/users/:u/exercise-types', { schema: { tags: ['exercise'], params: zUserParams, body: z.object({ name: z.string().min(1).max(200), met: z.number().positive().max(30).nullable().optional(), major_heading: z.string().max(100).nullable().optional() }) } }, async (req, reply) => {
    const { ctx, owner: o } = await owner(req, req.params.u);
    await authorize(db, ctx, o.id, 'exercise', 'write');
    return reply.code(201).send(await createExerciseType(db, ctx, o.id, req.body));
  });

  app.get('/users/:u/exercise', { schema: { tags: ['exercise'], params: zUserParams, querystring: z.object({ from: zDate.optional(), to: zDate.optional() }) } }, async (req) => {
    const { ctx, owner: o } = await owner(req, req.params.u);
    await authorize(db, ctx, o.id, 'exercise', 'read');
    await auditRead(db, ctx, o.id, 'exercise.list');
    return listExercise(db, o.id, req.query.from, req.query.to);
  });

  app.post('/users/:u/exercise', { schema: { tags: ['exercise'], params: zUserParams, body: zExercise } }, async (req, reply) => {
    const { ctx, owner: o } = await owner(req, req.params.u);
    await authorize(db, ctx, o.id, 'exercise', 'write');
    return reply.code(201).send(await createExercise(db, ctx, o, { ...req.body, source: undefined }, src(ctx, req.body.source)));
  });

  app.post('/users/:u/exercise::batch', { schema: { tags: ['exercise'], params: zUserParams, body: z.object({ items: z.array(zExercise.extend({ external_id: z.string().min(1).max(200), source: zSource })).min(1).max(1000) }) } }, async (req) => {
    const { ctx, owner: o } = await owner(req, req.params.u);
    await authorize(db, ctx, o.id, 'exercise', 'write');
    return batchExercise(db, ctx, o, req.body.items.map((i) => ({ ...i, source: src(ctx, i.source) })));
  });

  app.get('/users/:u/exercise/:id', { schema: { tags: ['exercise'], params: zUserIdParams } }, async (req) => {
    const { ctx, owner: o } = await owner(req, req.params.u);
    await authorize(db, ctx, o.id, 'exercise', 'read');
    return getExercise(db, o.id, req.params.id);
  });

  app.patch('/users/:u/exercise/:id', { schema: { tags: ['exercise'], params: zUserIdParams, body: zExercise.partial() } }, async (req) => {
    const { ctx, owner: o } = await owner(req, req.params.u);
    await authorize(db, ctx, o.id, 'exercise', 'write');
    return patchExercise(db, ctx, o, req.params.id, req.body);
  });

  app.delete('/users/:u/exercise/:id', { schema: { tags: ['exercise'], params: zUserIdParams } }, async (req, reply) => {
    const { ctx, owner: o } = await owner(req, req.params.u);
    await authorize(db, ctx, o.id, 'exercise', 'write');
    await deleteExercise(db, ctx, o.id, req.params.id);
    return reply.code(204).send();
  });

  app.get('/users/:u/body', { schema: { tags: ['body'], params: zUserParams, querystring: z.object({ metric: zMetric.optional(), from: zDate.optional(), to: zDate.optional() }) } }, async (req) => {
    const { ctx, owner: o } = await owner(req, req.params.u);
    await authorize(db, ctx, o.id, 'body', 'read');
    await auditRead(db, ctx, o.id, 'body.list');
    return listBody(db, o.id, req.query);
  });

  app.post('/users/:u/body', { schema: { tags: ['body'], params: zUserParams, body: zBody } }, async (req, reply) => {
    const { ctx, owner: o } = await owner(req, req.params.u);
    await authorize(db, ctx, o.id, 'body', 'write');
    return reply.code(201).send(await createBody(db, ctx, o, { ...req.body, source: undefined }, src(ctx, req.body.source)));
  });

  app.post('/users/:u/body::batch', { schema: { tags: ['body'], params: zUserParams, body: z.object({ items: z.array(zBody.extend({ external_id: z.string().min(1).max(200), source: zSource })).min(1).max(5000) }) } }, async (req) => {
    const { ctx, owner: o } = await owner(req, req.params.u);
    await authorize(db, ctx, o.id, 'body', 'write');
    return batchBody(db, ctx, o, req.body.items.map((i) => ({ ...i, source: src(ctx, i.source) })));
  });

  app.delete('/users/:u/body/:id', { schema: { tags: ['body'], params: zUserIdParams } }, async (req, reply) => {
    const { ctx, owner: o } = await owner(req, req.params.u);
    await authorize(db, ctx, o.id, 'body', 'write');
    await deleteBody(db, ctx, o.id, req.params.id);
    return reply.code(204).send();
  });
};
