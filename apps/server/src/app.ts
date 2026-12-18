import { existsSync } from 'node:fs';
import path from 'node:path';
import cookie from '@fastify/cookie';
import formbody from '@fastify/formbody';
import rateLimit from '@fastify/rate-limit';
import fastifyStatic from '@fastify/static';
import swagger from '@fastify/swagger';
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';
import { hasZodFastifySchemaValidationErrors, jsonSchemaTransform, serializerCompiler, validatorCompiler, type ZodTypeProvider } from 'fastify-type-provider-zod';
import type { Db } from '@metabolism/db';
import { type Ctx, ctxFromBearer, ctxFromSession, SESSION_COOKIE, safeEqual } from './auth.js';
import type { Config } from './config.js';
import { forbidden, Problem, unauthorized, unprocessable } from './errors.js';
import { mcpRoutes } from './mcp.js';
import { oauthRoutes } from './oauth.js';
import { accountRoutes } from './routes/accounts.js';
import { activityRoutes } from './routes/activity.js';
import { foodRoutes } from './routes/foods.js';
import { goalNoteRoutes } from './routes/goals-notes.js';
import { mealRoutes } from './routes/meals.js';
import { opsRoutes } from './routes/ops.js';
import { statsRoutes } from './routes/stats.js';

declare module 'fastify' {
  interface FastifyRequest {
    ctx: Ctx | null;
    csrf: string | null;
  }
  interface FastifyInstance {
    db: Db;
    config: Config;
  }
}

export type App = FastifyInstance;

const UNSAFE = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

export async function buildApp(db: Db, config: Config): Promise<FastifyInstance> {
  const app = Fastify({
    logger: config.logLevel === 'silent' ? false : { level: config.logLevel, redact: ['req.headers.authorization', 'req.headers.cookie'] },
    trustProxy: true,
    bodyLimit: 2 * 1024 * 1024,
  }).withTypeProvider<ZodTypeProvider>();
  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);
  app.decorate('db', db);
  app.decorate('config', config);
  app.decorateRequest('ctx', null);
  app.decorateRequest('csrf', null);

  await app.register(cookie);
  await app.register(formbody);
  await app.register(swagger, {
    openapi: {
      openapi: '3.1.0',
      info: { title: 'Metabolism API', version: '1.0.0', description: 'Self-hosted meal, exercise and body logging with statistics and an MCP surface for an AI coach.' },
      servers: [{ url: config.publicUrl }],
      components: { securitySchemes: { bearer: { type: 'http', scheme: 'bearer' }, session: { type: 'apiKey', in: 'cookie', name: SESSION_COOKIE } } },
      security: [{ bearer: [] }, { session: [] }],
    },
    transform: jsonSchemaTransform,
  });

  // Authentication: bearer token, else session cookie (+ CSRF header on writes).
  app.addHook('onRequest', async (req) => {
    const auth = req.headers.authorization;
    if (auth?.startsWith('Bearer ')) {
      req.ctx = await ctxFromBearer(db, auth.slice(7).trim(), req.ip);
      if (!req.ctx) throw unauthorized('invalid or expired token');
      return;
    }
    const sid = req.cookies[SESSION_COOKIE];
    if (sid) {
      const s = await ctxFromSession(db, sid, req.ip);
      if (s) {
        const { csrf, ...ctx } = s;
        req.ctx = ctx;
        req.csrf = csrf;
        const url = req.url.split('?')[0]!;
        const exempt = url === '/v1/auth/login' || url.startsWith('/oauth/');
        if (UNSAFE.has(req.method) && !exempt) {
          const h = req.headers['x-csrf-token'];
          if (typeof h !== 'string' || !safeEqual(h, csrf)) throw forbidden('missing or wrong X-CSRF-Token header');
        }
      }
    }
  });

  // Per-token rate limits (§9.1): generous for humans, 600/h for agent tokens.
  await app.register(rateLimit, {
    global: true,
    hook: 'preHandler',
    timeWindow: '1 hour',
    max: (req: FastifyRequest) => (req.ctx?.actor.kind === 'agent' ? 600 : req.ctx ? 20000 : 2000),
    keyGenerator: (req: FastifyRequest) => req.ctx?.tokenId ?? (req.ctx ? `u:${req.ctx.actor.id}` : `ip:${req.ip}`),
    errorResponseBuilder: (_req, c) => {
      const p = new Problem(429, 'rate_limited', 'Too many requests', `limit ${c.max} per ${c.after}`, { retry_after: Math.ceil(c.ttl / 1000) });
      return Object.assign(p, { statusCode: 429 });
    },
  });

  // Idempotency-Key replay (§9.1): same key within 24 h returns the original response.
  app.addHook('preHandler', async (req, reply) => {
    const key = req.headers['idempotency-key'];
    if (!req.ctx || !UNSAFE.has(req.method) || typeof key !== 'string' || !key) return;
    if (key.length > 200) throw unprocessable('bad_idempotency_key', 'Idempotency-Key is too long');
    const row = await db
      .selectFrom('idempotency_key')
      .selectAll()
      .where('user_id', '=', req.ctx.actor.id)
      .where('key', '=', key)
      .where('created_at', '>', new Date(Date.now() - 24 * 3600_000))
      .executeTakeFirst();
    const target = req.url.split('?')[0]!;
    if (row) {
      if (row.method !== req.method || row.path !== target) throw unprocessable('idempotency_key_reuse', 'this Idempotency-Key was used for a different request');
      reply.header('idempotent-replayed', 'true');
      return reply.code(row.status).send(row.body);
    }
    (req as FastifyRequest & { idemKey?: string }).idemKey = key;
  });
  app.addHook('onSend', async (req, reply, payload) => {
    const key = (req as FastifyRequest & { idemKey?: string }).idemKey;
    if (!key || !req.ctx || reply.statusCode >= 500 || reply.getHeader('idempotent-replayed')) return payload;
    let body: unknown = null;
    try {
      body = typeof payload === 'string' && payload ? JSON.parse(payload) : null;
    } catch {
      body = null;
    }
    await db
      .insertInto('idempotency_key')
      .values({ user_id: req.ctx.actor.id, key, method: req.method, path: req.url.split('?')[0]!, status: reply.statusCode, body: JSON.stringify(body) })
      .onConflict((oc) => oc.columns(['user_id', 'key']).doUpdateSet({ method: req.method, path: req.url.split('?')[0]!, status: reply.statusCode, body: JSON.stringify(body), created_at: new Date() }))
      .execute();
    return payload;
  });

  // Security headers (SPEC §16 put these in Caddy; the host nginx doesn't add them).
  // No form-action: Chrome applies it to the OAuth consent redirect to the client.
  const csp = "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; connect-src 'self'; frame-ancestors 'none'; base-uri 'self'; object-src 'none'";
  app.addHook('onSend', async (_req, reply, payload) => {
    reply.header('x-content-type-options', 'nosniff');
    reply.header('referrer-policy', 'same-origin');
    reply.header('x-frame-options', 'DENY');
    reply.header('content-security-policy', csp);
    if (config.cookieSecure) reply.header('strict-transport-security', 'max-age=31536000');
    return payload;
  });

  app.setErrorHandler((err: Error & { statusCode?: number; validation?: unknown }, req, reply: FastifyReply) => {
    if (err instanceof Problem) {
      if (err.status === 429 && err.extra.retry_after) reply.header('retry-after', String(err.extra.retry_after));
      return reply.code(err.status).type('application/problem+json').send(err.toJSON());
    }
    if (hasZodFastifySchemaValidationErrors(err)) {
      const errors = err.validation.map((v) => ({ path: `${err.validationContext ?? ''}${v.instancePath}`, message: v.message ?? 'invalid' }));
      return reply.code(400).type('application/problem+json').send(new Problem(400, 'validation', 'Validation failed', errors.map((e) => `${e.path}: ${e.message}`).join('; '), {}, errors).toJSON());
    }
    if (err.statusCode && err.statusCode < 500) {
      return reply.code(err.statusCode).type('application/problem+json').send(new Problem(err.statusCode, 'bad_request', 'Bad request', err.message).toJSON());
    }
    req.log.error(err);
    return reply.code(500).type('application/problem+json').send(new Problem(500, 'internal', 'Internal error', 'something went wrong').toJSON());
  });

  await app.register(opsRoutes);
  await app.register(accountRoutes, { prefix: '/v1' });
  await app.register(foodRoutes, { prefix: '/v1' });
  await app.register(mealRoutes, { prefix: '/v1' });
  await app.register(activityRoutes, { prefix: '/v1' });
  await app.register(goalNoteRoutes, { prefix: '/v1' });
  await app.register(statsRoutes, { prefix: '/v1' });
  await app.register(oauthRoutes);
  await app.register(mcpRoutes);

  app.get('/v1/openapi.json', { schema: { hide: true } }, async () => app.swagger());

  if (config.webDist && existsSync(path.join(config.webDist, 'index.html'))) {
    await app.register(fastifyStatic, { root: path.resolve(config.webDist), wildcard: true,
      index: ['index.html'],
      // Hashed assets are immutable; index.html must always revalidate.
      setHeaders: (res, file) => res.header('cache-control', file.endsWith('index.html') ? 'no-cache' : 'public, max-age=31536000, immutable'),
    });
    app.setNotFoundHandler((req, reply) => {
      const p = req.url.split('?')[0]!;
      if (req.method === 'GET' && !p.startsWith('/v1/') && !p.startsWith('/assets/') && !p.startsWith('/mcp') && !p.startsWith('/oauth') && !p.startsWith('/.well-known')) {
        return reply.type('text/html').header('cache-control', 'no-cache').sendFile('index.html');
      }
      return reply.code(404).type('application/problem+json').send(new Problem(404, 'not_found', 'Not found', `${req.method} ${p}`).toJSON());
    });
  } else {
    app.setNotFoundHandler((req, reply) => reply.code(404).type('application/problem+json').send(new Problem(404, 'not_found', 'Not found', `${req.method} ${req.url.split('?')[0]}`).toJSON()));
  }
  return app;
}
