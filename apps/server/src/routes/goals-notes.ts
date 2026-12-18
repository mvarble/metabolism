import { z } from 'zod';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { authorize } from '../auth.js';
import { auditRead } from '../audit.js';
import { createNote, currentGoal, goalVersion, goalVersions, listNotes, patchNote, writeGoal } from '../services/goals-notes.js';
import { ifMatchVersion, owner, zDate, zUserIdParams, zUserParams } from './common.js';

export const zNoteKind = z.enum(['tip', 'observation', 'question', 'journal']);

export const goalNoteRoutes: FastifyPluginAsyncZod = async (app) => {
  const db = app.db;

  app.get('/users/:u/goals', { schema: { tags: ['goals'], params: zUserParams } }, async (req, reply) => {
    const { ctx, owner: o } = await owner(req, req.params.u);
    await authorize(db, ctx, o.id, 'goals', 'read');
    await auditRead(db, ctx, o.id, 'goals.current');
    const g = await currentGoal(db, o.id);
    reply.header('etag', `"${g?.version ?? 0}"`);
    return g ?? { version: 0, body: null, change_note: null, created_at: null };
  });

  app.get('/users/:u/goals/versions', { schema: { tags: ['goals'], params: zUserParams, querystring: z.object({ limit: z.coerce.number().int().min(1).max(500).default(50) }) } }, async (req) => {
    const { ctx, owner: o } = await owner(req, req.params.u);
    await authorize(db, ctx, o.id, 'goals', 'read');
    return goalVersions(db, o.id, req.query.limit);
  });

  app.get('/users/:u/goals/versions/:n', { schema: { tags: ['goals'], params: z.object({ u: z.string(), n: z.coerce.number().int().min(1) }) } }, async (req, reply) => {
    const { ctx, owner: o } = await owner(req, req.params.u);
    await authorize(db, ctx, o.id, 'goals', 'read');
    const v = await goalVersion(db, o.id, req.params.n);
    reply.header('etag', `"${v.version}"`);
    return v;
  });

  app.put('/users/:u/goals', { schema: { tags: ['goals'], params: zUserParams, body: z.object({ body: z.string().min(1).max(20000), change_note: z.string().max(1000).nullable().optional(), base_version: z.number().int().min(0).optional() }) } }, async (req, reply) => {
    const { ctx, owner: o } = await owner(req, req.params.u);
    await authorize(db, ctx, o.id, 'goals', 'write');
    const base = ifMatchVersion(req.headers['if-match']) ?? req.body.base_version ?? null;
    const r = await writeGoal(db, ctx, o.id, base, req.body.body, req.body.change_note ?? null);
    reply.header('etag', `"${r.version}"`);
    return reply.code(201).send({ ...(await currentGoal(db, o.id)), version: r.version });
  });

  app.get('/users/:u/notes', { schema: { tags: ['notes'], params: zUserParams, querystring: z.object({ kind: zNoteKind.optional(), author: z.string().optional(), since: z.string().optional(), limit: z.coerce.number().int().min(1).max(500).default(100) }) } }, async (req) => {
    const { ctx, owner: o } = await owner(req, req.params.u);
    await authorize(db, ctx, o.id, 'notes', 'read');
    let authorId: string | undefined;
    if (req.query.author) authorId = (await owner(req, req.query.author)).owner.id;
    return listNotes(db, o.id, { kind: req.query.kind, author: authorId, since: req.query.since, limit: req.query.limit });
  });

  app.post(
    '/users/:u/notes',
    {
      schema: {
        tags: ['notes'],
        params: zUserParams,
        body: z.object({
          kind: zNoteKind,
          title: z.string().max(200).nullable().optional(),
          body: z.string().min(1).max(8192),
          goal_version: z.number().int().min(1).nullable().optional(),
          period_start: zDate.nullable().optional(),
          period_end: zDate.nullable().optional(),
          refs: z.record(z.string(), z.unknown()).nullable().optional(),
        }),
      },
    },
    async (req, reply) => {
      const { ctx, owner: o } = await owner(req, req.params.u);
      await authorize(db, ctx, o.id, 'notes', 'write');
      return reply.code(201).send(await createNote(db, ctx, o.id, req.body));
    },
  );

  app.patch('/users/:u/notes/:id', { schema: { tags: ['notes'], params: zUserIdParams, body: z.object({ acknowledged: z.boolean().optional(), feedback: z.union([z.literal(-1), z.literal(0), z.literal(1)]).nullable().optional() }) } }, async (req) => {
    const { ctx, owner: o } = await owner(req, req.params.u);
    return patchNote(db, ctx, o.id, req.params.id, req.body);
  });
};
