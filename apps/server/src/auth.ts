// Authentication (bearer tokens, session cookies) and the single
// authorization choke point `authorize()` (SPEC §5.1).
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { hash as argonHash, verify as argonVerify } from '@node-rs/argon2';
import type { Db } from '@metabolism/db';
import { forbidden, notFound, unauthorized } from './errors.js';

export const RESOURCES = ['profile', 'goals', 'meals', 'exercise', 'body', 'notes', 'foods', 'stats'] as const;
export type Resource = (typeof RESOURCES)[number];
export type Level = 'read' | 'write';

/** `account`: manage own tokens, grants and account settings. `admin`: create users. */
export const ALL_SCOPES = [...RESOURCES.flatMap((r) => [`${r}:read`, `${r}:write`]), 'account', 'admin'];

/** SPEC §12.2: what the Claude agent user gets by default. */
export const AGENT_DEFAULT_SCOPES = ['profile:read', 'goals:read', 'meals:read', 'exercise:read', 'body:read', 'stats:read', 'notes:write', 'foods:read'];

export interface Actor {
  id: string;
  handle: string;
  display_name: string;
  kind: 'human' | 'agent' | 'system';
  timezone: string;
  is_admin: boolean;
}

export interface Ctx {
  actor: Actor;
  scopes: Set<string>;
  /** Session cookies carry every scope. */
  allScopes: boolean;
  tokenId: string | null;
  via: 'session' | 'pat' | 'oauth' | 'system';
  ip: string | null;
}

export function hasScope(ctx: Ctx, resource: Resource | 'account' | 'admin', level: Level = 'read'): boolean {
  if (ctx.allScopes) return true;
  if (resource === 'account' || resource === 'admin') return ctx.scopes.has(resource);
  return ctx.scopes.has(`${resource}:${level}`) || (level === 'read' && ctx.scopes.has(`${resource}:write`));
}

export function sha256(s: string): Buffer {
  return createHash('sha256').update(s).digest();
}

export function newSecret(prefix: string): string {
  return `${prefix}_${randomBytes(32).toString('base64url')}`;
}

export function safeEqual(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

export const hashPassword = (pw: string) => argonHash(pw, { algorithm: 2, memoryCost: 19456, timeCost: 2, parallelism: 1 });
export const verifyPassword = (hash: string, pw: string) => argonVerify(hash, pw).catch(() => false);

const actorCols = ['app_user.id', 'app_user.handle', 'app_user.display_name', 'app_user.kind', 'app_user.timezone', 'app_user.is_admin'] as const;

export async function ctxFromBearer(db: Db, token: string, ip: string | null): Promise<Ctx | null> {
  const row = await db
    .selectFrom('api_token')
    .innerJoin('app_user', 'app_user.id', 'api_token.user_id')
    .select([...actorCols, 'api_token.id as token_id', 'api_token.scopes', 'api_token.oauth_client', 'api_token.expires_at', 'api_token.last_used_at'])
    .where('api_token.token_hash', '=', sha256(token))
    .where('api_token.revoked_at', 'is', null)
    .where('app_user.disabled_at', 'is', null)
    .executeTakeFirst();
  if (!row) return null;
  if (row.expires_at && row.expires_at.getTime() < Date.now()) return null;
  if (!row.last_used_at || Date.now() - row.last_used_at.getTime() > 5 * 60_000) {
    await db.updateTable('api_token').set({ last_used_at: new Date() }).where('id', '=', row.token_id).execute();
  }
  return {
    actor: { id: row.id, handle: row.handle, display_name: row.display_name, kind: row.kind, timezone: row.timezone, is_admin: row.is_admin },
    scopes: new Set(row.scopes),
    allScopes: false,
    tokenId: row.token_id,
    via: row.oauth_client ? 'oauth' : 'pat',
    ip,
  };
}

export async function ctxFromSession(db: Db, secret: string, ip: string | null): Promise<(Ctx & { csrf: string }) | null> {
  const row = await db
    .selectFrom('session')
    .innerJoin('app_user', 'app_user.id', 'session.user_id')
    .select([...actorCols, 'session.csrf_token', 'session.expires_at', 'session.last_seen_at'])
    .where('session.id_hash', '=', sha256(secret))
    .where('app_user.disabled_at', 'is', null)
    .executeTakeFirst();
  if (!row || row.expires_at.getTime() < Date.now()) return null;
  if (Date.now() - row.last_seen_at.getTime() > 10 * 60_000) {
    await db.updateTable('session').set({ last_seen_at: new Date(), expires_at: new Date(Date.now() + SESSION_TTL_MS) }).where('id_hash', '=', sha256(secret)).execute();
  }
  return {
    actor: { id: row.id, handle: row.handle, display_name: row.display_name, kind: row.kind, timezone: row.timezone, is_admin: row.is_admin },
    scopes: new Set(),
    allScopes: true,
    tokenId: null,
    via: 'session',
    ip,
    csrf: row.csrf_token,
  };
}

export const SESSION_TTL_MS = 30 * 24 * 3600_000;
export const SESSION_COOKIE = 'mb_session';

export async function createSession(db: Db, userId: string): Promise<{ secret: string; csrf: string }> {
  const secret = newSecret('mbs');
  const csrf = randomBytes(24).toString('base64url');
  await db
    .insertInto('session')
    .values({ id_hash: sha256(secret), user_id: userId, csrf_token: csrf, expires_at: new Date(Date.now() + SESSION_TTL_MS) })
    .execute();
  return { secret, csrf };
}

/** Resolve `{u}`: `me`, a UUID, `@handle` or `handle`. */
export async function resolveUser(db: Db, ctx: Ctx, u: string): Promise<{ id: string; handle: string; timezone: string; kind: Actor['kind']; display_name: string }> {
  if (u === 'me') return { id: ctx.actor.id, handle: ctx.actor.handle, timezone: ctx.actor.timezone, kind: ctx.actor.kind, display_name: ctx.actor.display_name };
  const q = db.selectFrom('app_user').select(['id', 'handle', 'timezone', 'kind', 'display_name']).where('disabled_at', 'is', null);
  const row = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(u)
    ? await q.where('id', '=', u).executeTakeFirst()
    : await q.where('handle', '=', u.replace(/^@/, '')).executeTakeFirst();
  if (!row) throw notFound('user');
  return row;
}

/**
 * SPEC §5.1 authorization rule. Every route and MCP tool goes through here.
 * Allowed iff the token carries the scope AND (actor is owner OR an unexpired
 * grant at ≥ level exists).
 */
export async function authorize(db: Db, ctx: Ctx, ownerId: string, resource: Resource, level: Level): Promise<void> {
  if (!hasScope(ctx, resource, level)) throw forbidden(`token lacks scope ${resource}:${level}`);
  if (ctx.actor.id === ownerId) return;
  if (await hasGrant(db, ownerId, ctx.actor.id, resource, level)) return;
  throw forbidden(`no ${level} access to this user's ${resource}`);
}

export async function hasGrant(db: Db, ownerId: string, granteeId: string, resource: Resource, level: Level): Promise<boolean> {
  const g = await db
    .selectFrom('access_grant')
    .select(['level', 'expires_at'])
    .where('owner_id', '=', ownerId)
    .where('grantee_id', '=', granteeId)
    .where('resource', '=', resource)
    .executeTakeFirst();
  if (!g) return false;
  if (g.expires_at && g.expires_at.getTime() < Date.now()) return false;
  return level === 'read' || g.level === 'write';
}

/** Which resources can ctx read on owner? Used to trim stats/digest (SPEC §5.1 `stats`). */
export async function readableResources(db: Db, ctx: Ctx, ownerId: string): Promise<Set<Resource>> {
  const out = new Set<Resource>();
  let grants: Map<string, { level: string; expires_at: Date | null }> | null = null;
  if (ctx.actor.id !== ownerId) {
    const rows = await db.selectFrom('access_grant').select(['resource', 'level', 'expires_at']).where('owner_id', '=', ownerId).where('grantee_id', '=', ctx.actor.id).execute();
    grants = new Map(rows.map((r) => [r.resource, r]));
  }
  for (const r of RESOURCES) {
    if (!hasScope(ctx, r, 'read')) continue;
    if (!grants) {
      out.add(r);
      continue;
    }
    const g = grants.get(r);
    if (g && (!g.expires_at || g.expires_at.getTime() > Date.now())) out.add(r);
  }
  return out;
}

export function requireOwner(ctx: Ctx, ownerId: string, what = 'this'): void {
  if (ctx.actor.id !== ownerId) throw forbidden(`only the owner can do ${what}`);
}

export function requireAccount(ctx: Ctx): void {
  if (!hasScope(ctx, 'account')) throw forbidden('token lacks scope account');
}

export function requireCtx(ctx: Ctx | null | undefined): Ctx {
  if (!ctx) throw unauthorized();
  return ctx;
}
