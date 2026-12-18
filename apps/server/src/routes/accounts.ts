import { sql } from 'kysely';
import { z } from 'zod';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { uuidv7 } from '@metabolism/db';
import {
  ALL_SCOPES, AGENT_DEFAULT_SCOPES, RESOURCES, authorize, createSession, hashPassword, hasScope, newSecret, requireAccount, requireOwner,
  resolveUser, SESSION_COOKIE, SESSION_TTL_MS, sha256, verifyPassword,
} from '../auth.js';
import { audit } from '../audit.js';
import { badRequest, conflict, forbidden, notFound, unauthorized } from '../errors.js';
import { assertTz } from '../time.js';
import { ctxOf, owner, zDate, zUserParams, zUuid } from './common.js';

const zHandle = z.string().regex(/^@?[a-z0-9_][a-z0-9_.-]{0,62}$/i, 'letters, digits, _ . - (max 63)');
const zResource = z.enum(RESOURCES);
const zLevel = z.enum(['read', 'write']);

export const accountRoutes: FastifyPluginAsyncZod = async (app) => {
  const db = app.db;

  const userJson = (u: { id: string; handle: string; display_name: string; kind: string; timezone: string; is_admin: boolean }) => ({
    id: u.id, handle: u.handle, display_name: u.display_name, kind: u.kind, timezone: u.timezone, is_admin: u.is_admin,
  });

  async function accessible(userId: string) {
    const rows = await db
      .selectFrom('access_grant')
      .innerJoin('app_user', 'app_user.id', 'access_grant.owner_id')
      .select(['app_user.id', 'app_user.handle', 'app_user.display_name', 'access_grant.resource', 'access_grant.level', 'access_grant.expires_at'])
      .where('grantee_id', '=', userId)
      .where((eb) => eb.or([eb('access_grant.expires_at', 'is', null), eb('access_grant.expires_at', '>', new Date())]))
      .execute();
    const owners = new Map<string, { id: string; handle: string; display_name: string; resources: Record<string, string> }>();
    for (const r of rows) {
      const o = owners.get(r.id) ?? { id: r.id, handle: r.handle, display_name: r.display_name, resources: {} };
      o.resources[r.resource] = r.level;
      owners.set(r.id, o);
    }
    return [...owners.values()];
  }

  app.post('/auth/login', { schema: { tags: ['auth'], body: z.object({ handle: zHandle, password: z.string().min(1).max(500) }) }, config: { rateLimit: { max: 30, timeWindow: '15 minutes' } } }, async (req, reply) => {
    const u = await db
      .selectFrom('app_user')
      .innerJoin('credential_password', 'credential_password.user_id', 'app_user.id')
      .select(['app_user.id', 'app_user.handle', 'app_user.display_name', 'app_user.kind', 'app_user.timezone', 'app_user.is_admin', 'credential_password.hash'])
      .where('app_user.handle', '=', req.body.handle.replace(/^@/, ''))
      .where('app_user.disabled_at', 'is', null)
      .where('app_user.kind', '=', 'human')
      .executeTakeFirst();
    if (!u || !(await verifyPassword(u.hash, req.body.password))) {
      await audit(db, null, u?.id ?? null, 'auth.login_failed', req.body.handle, { ip: req.ip });
      throw unauthorized('wrong handle or password');
    }
    const s = await createSession(db, u.id);
    reply.setCookie(SESSION_COOKIE, s.secret, { httpOnly: true, secure: app.config.cookieSecure, sameSite: 'lax', path: '/', maxAge: SESSION_TTL_MS / 1000 });
    return { user: userJson(u), csrf_token: s.csrf };
  });

  app.post('/auth/logout', { schema: { tags: ['auth'] } }, async (req, reply) => {
    const sid = req.cookies[SESSION_COOKIE];
    if (sid) await db.deleteFrom('session').where('id_hash', '=', sha256(sid)).execute();
    reply.clearCookie(SESSION_COOKIE, { path: '/' });
    return reply.code(204).send();
  });

  app.get('/users/me', { schema: { tags: ['users'] } }, async (req) => {
    const ctx = ctxOf(req);
    const u = await db.selectFrom('app_user').selectAll().where('id', '=', ctx.actor.id).executeTakeFirstOrThrow();
    return {
      ...userJson(u),
      scopes: ctx.allScopes ? ALL_SCOPES.filter((s) => s !== 'admin' || u.is_admin) : [...ctx.scopes],
      auth: ctx.via,
      csrf_token: req.csrf,
      accessible: await accessible(ctx.actor.id),
    };
  });

  app.patch('/users/me', { schema: { tags: ['users'], body: z.object({ display_name: z.string().min(1).max(100).optional(), timezone: z.string().max(64).optional() }) } }, async (req) => {
    const ctx = ctxOf(req);
    requireAccount(ctx);
    if (req.body.timezone) assertTz(req.body.timezone);
    await db.updateTable('app_user').set(req.body).where('id', '=', ctx.actor.id).execute();
    return userJson(await db.selectFrom('app_user').selectAll().where('id', '=', ctx.actor.id).executeTakeFirstOrThrow());
  });

  app.put('/users/me/password', { schema: { tags: ['users'], body: z.object({ current_password: z.string().max(500).optional(), new_password: z.string().min(10).max(500) }) } }, async (req, reply) => {
    const ctx = ctxOf(req);
    if (ctx.via !== 'session') throw forbidden('change your password from a browser session');
    const cur = await db.selectFrom('credential_password').select('hash').where('user_id', '=', ctx.actor.id).executeTakeFirst();
    if (cur && !(await verifyPassword(cur.hash, req.body.current_password ?? ''))) throw unauthorized('current password is wrong');
    const hash = await hashPassword(req.body.new_password);
    await db.insertInto('credential_password').values({ user_id: ctx.actor.id, hash }).onConflict((oc) => oc.column('user_id').doUpdateSet({ hash, updated_at: new Date() })).execute();
    await audit(db, ctx, ctx.actor.id, 'password.change');
    return reply.code(204).send();
  });

  app.delete('/users/me', { schema: { tags: ['users'], body: z.object({ password: z.string().max(500), confirm_handle: z.string() }) } }, async (req, reply) => {
    const ctx = ctxOf(req);
    if (ctx.via !== 'session') throw forbidden('delete your account from a browser session');
    if (req.body.confirm_handle.replace(/^@/, '') !== ctx.actor.handle) throw badRequest('confirm_handle does not match');
    const cur = await db.selectFrom('credential_password').select('hash').where('user_id', '=', ctx.actor.id).executeTakeFirst();
    if (!cur || !(await verifyPassword(cur.hash, req.body.password))) throw unauthorized('password is wrong');
    // Catalogue rows stay; personal rows cascade. Custom foods referenced by others' logs are detached first.
    await db.transaction().execute(async (tx) => {
      const referenced = await tx
        .selectFrom('food')
        .select('food.id')
        .where('food.owner_id', '=', ctx.actor.id)
        .where((eb) => eb.exists(eb.selectFrom('meal_item').innerJoin('meal', 'meal.id', 'meal_item.meal_id').select('meal_item.id').whereRef('meal_item.food_id', '=', 'food.id').where('meal.user_id', '<>', ctx.actor.id)))
        .execute();
      if (referenced.length) throw conflict('foods_in_use', 'some of your custom foods are used in other users\' logs; remove those grants/logs first');
      await tx.deleteFrom('meal').where('user_id', '=', ctx.actor.id).execute();
      await tx.deleteFrom('recipe_component').where('recipe_id', 'in', tx.selectFrom('food').select('id').where('owner_id', '=', ctx.actor.id)).execute();
      await tx.deleteFrom('exercise_log').where('user_id', '=', ctx.actor.id).execute();
      await tx.deleteFrom('exercise_type').where('owner_id', '=', ctx.actor.id).execute();
      await tx.deleteFrom('food').where('owner_id', '=', ctx.actor.id).execute();
      await tx.deleteFrom('app_user').where('id', '=', ctx.actor.id).execute();
    });
    reply.clearCookie(SESSION_COOKIE, { path: '/' });
    return reply.code(204).send();
  });

  // ---- admin: users -----------------------------------------------------------
  app.get('/users', { schema: { tags: ['users'] } }, async (req) => {
    const ctx = ctxOf(req);
    requireAccount(ctx);
    const rows = await db.selectFrom('app_user').select(['id', 'handle', 'display_name', 'kind', 'timezone', 'is_admin', 'created_at', 'disabled_at']).orderBy('created_at').execute();
    return ctx.actor.is_admin ? rows : rows.filter((r) => !r.disabled_at).map((r) => ({ id: r.id, handle: r.handle, display_name: r.display_name, kind: r.kind }));
  });

  app.post(
    '/users',
    {
      schema: {
        tags: ['users'],
        body: z.object({
          handle: zHandle,
          display_name: z.string().min(1).max(100),
          kind: z.enum(['human', 'agent']).default('human'),
          timezone: z.string().default('UTC'),
          password: z.string().min(10).max(500).optional(),
          is_admin: z.boolean().default(false),
        }),
      },
    },
    async (req, reply) => {
      const ctx = ctxOf(req);
      if (!ctx.actor.is_admin || !hasScope(ctx, 'admin')) throw forbidden('admin only');
      assertTz(req.body.timezone);
      const handle = req.body.handle.replace(/^@/, '').toLowerCase();
      if (await db.selectFrom('app_user').select('id').where('handle', '=', handle).executeTakeFirst()) throw conflict('handle_taken', `@${handle} exists`);
      const id = uuidv7();
      await db.insertInto('app_user').values({ id, handle, display_name: req.body.display_name, kind: req.body.kind, timezone: req.body.timezone, is_admin: req.body.kind === 'human' && req.body.is_admin }).execute();
      if (req.body.password && req.body.kind === 'human') await db.insertInto('credential_password').values({ user_id: id, hash: await hashPassword(req.body.password) }).execute();
      await audit(db, ctx, id, 'user.create', handle, { kind: req.body.kind });
      return reply.code(201).send(userJson(await db.selectFrom('app_user').selectAll().where('id', '=', id).executeTakeFirstOrThrow()));
    },
  );

  // ---- profile ------------------------------------------------------------------
  const zProfile = z.object({
    sex_for_bmr: z.enum(['male', 'female']).nullable().optional(),
    birth_date: zDate.nullable().optional(),
    height_cm: z.number().min(50).max(272).nullable().optional(),
    activity_level: z.enum(['sedentary', 'light', 'moderate', 'active', 'very_active']).nullable().optional(),
    default_weight_kg: z.number().min(20).max(400).nullable().optional(),
  });

  app.get('/users/:u/profile', { schema: { tags: ['users'], params: zUserParams } }, async (req) => {
    const { ctx, owner: o } = await owner(req, req.params.u);
    await authorize(db, ctx, o.id, 'profile', 'read');
    const p = await db.selectFrom('user_profile').select(['sex_for_bmr', 'birth_date', 'height_cm', 'activity_level', 'default_weight_kg', 'updated_at']).where('user_id', '=', o.id).executeTakeFirst();
    return { user: { id: o.id, handle: o.handle, timezone: o.timezone }, ...(p ?? { sex_for_bmr: null, birth_date: null, height_cm: null, activity_level: null, default_weight_kg: null, updated_at: null }) };
  });

  app.put('/users/:u/profile', { schema: { tags: ['users'], params: zUserParams, body: zProfile } }, async (req) => {
    const { ctx, owner: o } = await owner(req, req.params.u);
    await authorize(db, ctx, o.id, 'profile', 'write');
    const v = { ...req.body, updated_at: new Date() };
    await db.insertInto('user_profile').values({ user_id: o.id, ...v }).onConflict((oc) => oc.column('user_id').doUpdateSet(v)).execute();
    if (ctx.actor.id !== o.id) await audit(db, ctx, o.id, 'profile.write');
    return db.selectFrom('user_profile').select(['sex_for_bmr', 'birth_date', 'height_cm', 'activity_level', 'default_weight_kg', 'updated_at']).where('user_id', '=', o.id).executeTakeFirstOrThrow();
  });

  // ---- tokens ---------------------------------------------------------------------
  app.get('/tokens', { schema: { tags: ['tokens'] } }, async (req) => {
    const ctx = ctxOf(req);
    requireAccount(ctx);
    const agentIds = ctx.actor.is_admin ? (await db.selectFrom('app_user').select('id').where('kind', '=', 'agent').execute()).map((a) => a.id) : [];
    return db
      .selectFrom('api_token')
      .innerJoin('app_user', 'app_user.id', 'api_token.user_id')
      .select(['api_token.id', 'api_token.name', 'api_token.scopes', 'api_token.oauth_client', 'api_token.expires_at', 'api_token.last_used_at', 'api_token.revoked_at', 'api_token.created_at', 'app_user.handle as acting_as'])
      .where('api_token.user_id', 'in', [ctx.actor.id, ...agentIds])
      .where('api_token.revoked_at', 'is', null)
      .orderBy('api_token.created_at', 'desc')
      .execute();
  });

  app.post(
    '/tokens',
    {
      schema: {
        tags: ['tokens'],
        body: z.object({
          name: z.string().min(1).max(100),
          scopes: z.array(z.string()).min(1).optional(),
          expires_in_days: z.number().int().min(1).max(3650).nullable().optional(),
          /** Admins may mint a token acting as an agent user (e.g. @claude, §12.2). */
          user: z.string().optional(),
        }),
      },
    },
    async (req, reply) => {
      const ctx = ctxOf(req);
      requireAccount(ctx);
      let actingId = ctx.actor.id;
      let isAgent = ctx.actor.kind === 'agent';
      if (req.body.user && req.body.user !== 'me') {
        if (!ctx.actor.is_admin) throw forbidden('only admins can create tokens for other users');
        const target = await resolveUser(db, ctx, req.body.user);
        if (target.kind !== 'agent') throw forbidden('tokens can only be minted for agent users');
        actingId = target.id;
        isAgent = true;
      }
      const scopes = req.body.scopes ?? (isAgent ? AGENT_DEFAULT_SCOPES : ALL_SCOPES.filter((s) => s !== 'admin'));
      for (const s of scopes) {
        if (!ALL_SCOPES.includes(s)) throw badRequest(`unknown scope ${s}`);
        if (s === 'admin' && (!ctx.actor.is_admin || isAgent)) throw forbidden('admin scope not allowed');
        if (!ctx.allScopes && !ctx.scopes.has(s) && actingId === ctx.actor.id) throw forbidden(`cannot grant ${s}: your token lacks it`);
      }
      let days = req.body.expires_in_days ?? (isAgent ? 90 : null);
      if (isAgent && (days == null || days > 90)) days = 90; // §12.2: agent PATs expire within 90 days
      const secret = newSecret('mbp');
      const id = uuidv7();
      await db
        .insertInto('api_token')
        .values({ id, user_id: actingId, name: req.body.name, token_hash: sha256(secret), scopes, expires_at: days ? new Date(Date.now() + days * 86400_000) : null })
        .execute();
      await audit(db, ctx, actingId, 'token.create', id, { name: req.body.name, scopes, expires_in_days: days });
      return reply.code(201).send({ id, name: req.body.name, scopes, expires_at: days ? new Date(Date.now() + days * 86400_000) : null, token: secret, note: 'Store this token now; it is not shown again.' });
    },
  );

  app.delete('/tokens/:id', { schema: { tags: ['tokens'], params: z.object({ id: zUuid }) } }, async (req, reply) => {
    const ctx = ctxOf(req);
    requireAccount(ctx);
    const t = await db.selectFrom('api_token').innerJoin('app_user', 'app_user.id', 'api_token.user_id').select(['api_token.id', 'api_token.user_id', 'app_user.kind']).where('api_token.id', '=', req.params.id).executeTakeFirst();
    if (!t || (t.user_id !== ctx.actor.id && !(ctx.actor.is_admin && t.kind === 'agent'))) throw notFound('token');
    await db.updateTable('api_token').set({ revoked_at: new Date() }).where('id', '=', t.id).execute();
    await audit(db, ctx, t.user_id, 'token.revoke', t.id);
    return reply.code(204).send();
  });

  // ---- grants -----------------------------------------------------------------------
  app.get('/users/:u/grants', { schema: { tags: ['grants'], params: zUserParams } }, async (req) => {
    const { ctx, owner: o } = await owner(req, req.params.u);
    requireOwner(ctx, o.id, 'grant management');
    requireAccount(ctx);
    const rows = await db
      .selectFrom('access_grant')
      .innerJoin('app_user', 'app_user.id', 'access_grant.grantee_id')
      .select(['app_user.id as grantee_id', 'app_user.handle', 'app_user.display_name', 'app_user.kind', 'access_grant.resource', 'access_grant.level', 'access_grant.expires_at', 'access_grant.created_at'])
      .where('owner_id', '=', o.id)
      .orderBy('app_user.handle')
      .execute();
    const by = new Map<string, { grantee: { id: string; handle: string; display_name: string; kind: string }; resources: Record<string, string>; expires_at: Date | null }>();
    for (const r of rows) {
      const g = by.get(r.grantee_id) ?? { grantee: { id: r.grantee_id, handle: r.handle, display_name: r.display_name, kind: r.kind }, resources: {}, expires_at: r.expires_at };
      g.resources[r.resource] = r.level;
      by.set(r.grantee_id, g);
    }
    return [...by.values()];
  });

  app.put(
    '/users/:u/grants/:grantee',
    { schema: { tags: ['grants'], params: z.object({ u: z.string(), grantee: z.string() }), body: z.object({ resources: z.partialRecord(zResource, zLevel.nullable()), expires_at: z.string().datetime({ offset: true }).nullable().optional() }) } },
    async (req) => {
      const { ctx, owner: o } = await owner(req, req.params.u);
      requireOwner(ctx, o.id, 'grant management');
      requireAccount(ctx);
      const g = await resolveUser(db, ctx, req.params.grantee);
      if (g.id === o.id) throw badRequest('cannot grant access to yourself');
      const expires = req.body.expires_at ? new Date(req.body.expires_at) : null;
      await db.transaction().execute(async (tx) => {
        await tx.deleteFrom('access_grant').where('owner_id', '=', o.id).where('grantee_id', '=', g.id).execute();
        const rows = Object.entries(req.body.resources)
          .filter(([, l]) => l)
          .map(([r, l]) => ({ owner_id: o.id, grantee_id: g.id, resource: r as (typeof RESOURCES)[number], level: l!, created_by: ctx.actor.id, expires_at: expires }));
        if (rows.length) await tx.insertInto('access_grant').values(rows).execute();
      });
      await audit(db, ctx, o.id, 'grant.set', g.handle, { resources: req.body.resources, expires_at: req.body.expires_at ?? null });
      return { grantee: { id: g.id, handle: g.handle }, resources: Object.fromEntries(Object.entries(req.body.resources).filter(([, l]) => l)), expires_at: expires };
    },
  );

  app.delete('/users/:u/grants/:grantee', { schema: { tags: ['grants'], params: z.object({ u: z.string(), grantee: z.string() }) } }, async (req, reply) => {
    const { ctx, owner: o } = await owner(req, req.params.u);
    requireOwner(ctx, o.id, 'grant management');
    requireAccount(ctx);
    const g = await resolveUser(db, ctx, req.params.grantee);
    await db.deleteFrom('access_grant').where('owner_id', '=', o.id).where('grantee_id', '=', g.id).execute();
    await audit(db, ctx, o.id, 'grant.revoke', g.handle);
    return reply.code(204).send();
  });

  app.get('/users/me/accessible', { schema: { tags: ['grants'] } }, async (req) => accessible(ctxOf(req).actor.id));

  // ---- day completeness marks (§10.1) -------------------------------------------------
  app.put('/users/:u/days/:date', { schema: { tags: ['meals'], params: z.object({ u: z.string(), date: zDate }), body: z.object({ complete: z.boolean().nullable() }) } }, async (req) => {
    const { ctx, owner: o } = await owner(req, req.params.u);
    await authorize(db, ctx, o.id, 'meals', 'write');
    if (req.body.complete === null) await db.deleteFrom('day_mark').where('user_id', '=', o.id).where('local_date', '=', req.params.date).execute();
    else
      await db
        .insertInto('day_mark')
        .values({ user_id: o.id, local_date: req.params.date, complete: req.body.complete })
        .onConflict((oc) => oc.columns(['user_id', 'local_date']).doUpdateSet({ complete: req.body.complete!, updated_at: new Date() }))
        .execute();
    return { date: req.params.date, complete: req.body.complete };
  });

  // ---- audit (owner): "what Claude read and wrote this week" (§13) -----------------------
  app.get('/users/:u/audit', { schema: { tags: ['audit'], params: zUserParams, querystring: z.object({ since: z.string().optional(), actor: z.string().optional(), limit: z.coerce.number().int().min(1).max(1000).default(200) }) } }, async (req) => {
    const { ctx, owner: o } = await owner(req, req.params.u);
    requireOwner(ctx, o.id, 'audit');
    requireAccount(ctx);
    let q = db
      .selectFrom('audit_event')
      .leftJoin('app_user', 'app_user.id', 'audit_event.actor_id')
      .leftJoin('api_token', 'api_token.id', 'audit_event.token_id')
      .select(['audit_event.id', 'audit_event.at', 'audit_event.action', 'audit_event.target', 'audit_event.detail', sql<string>`host(audit_event.ip)`.as('ip'), 'app_user.handle as actor', 'app_user.kind as actor_kind', 'api_token.name as token_name'])
      .where('audit_event.owner_id', '=', o.id)
      .orderBy('audit_event.at', 'desc')
      .limit(req.query.limit);
    if (req.query.since) q = q.where('audit_event.at', '>=', new Date(req.query.since));
    if (req.query.actor) q = q.where('app_user.handle', '=', req.query.actor.replace(/^@/, ''));
    return q.execute();
  });
};
