/**
 * Authentication (sessions, personal access tokens) and the single authorization
 * choke point (SPEC §5.1).
 */
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { hash as argonHash, verify as argonVerify } from "@node-rs/argon2";
import type { FastifyRequest } from "fastify";
import type { Database } from "./db.js";
import { forbidden, notFound, unauthorized } from "./errors.js";

export const RESOURCES = ["profile", "goals", "meals", "exercise", "body", "notes", "foods", "stats"] as const;
export type Resource = (typeof RESOURCES)[number];
export type Level = "read" | "write";
export const ALL_SCOPES: string[] = RESOURCES.flatMap((r) => [`${r}:read`, `${r}:write`]);

export interface AuthUser {
  id: string;
  handle: string;
  display_name: string;
  kind: "human" | "agent" | "system";
  timezone: string;
  is_admin: boolean;
}

export interface AuthContext {
  user: AuthUser;
  via: "session" | "token";
  tokenId: string | null;
  sessionId: string | null;
  scopes: Set<string>;
  csrfToken: string | null;
}

declare module "fastify" {
  interface FastifyRequest {
    auth: AuthContext | null;
  }
}

export const SESSION_COOKIE = "metabolism_session";
export const TOKEN_PREFIX = "mtb_";

export function newSecret(prefix = ""): string {
  return prefix + randomBytes(32).toString("base64url");
}

export function sha256(s: string): Buffer {
  return createHash("sha256").update(s).digest();
}

export async function hashPassword(pw: string): Promise<string> {
  return argonHash(pw, { algorithm: 2 /* argon2id */, memoryCost: 19456, timeCost: 2, parallelism: 1 });
}

export async function verifyPassword(hash: string, pw: string): Promise<boolean> {
  try {
    return await argonVerify(hash, pw);
  } catch {
    return false;
  }
}

export function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  return ab.length === bb.length && timingSafeEqual(ab, bb);
}

const USER_COLUMNS = ["app_user.id", "app_user.handle", "app_user.display_name", "app_user.kind", "app_user.timezone", "app_user.is_admin"] as const;

/** Resolve Authorization: Bearer or the session cookie. Returns null if neither is present. */
export async function authenticate(db: Database, req: FastifyRequest): Promise<AuthContext | null> {
  const header = req.headers.authorization;
  if (header) {
    const m = /^Bearer\s+(\S+)$/i.exec(header);
    if (!m) throw unauthorized("Malformed Authorization header");
    const row = await db
      .selectFrom("api_token")
      .innerJoin("app_user", "app_user.id", "api_token.user_id")
      .select([...USER_COLUMNS, "api_token.id as token_id", "api_token.scopes", "api_token.expires_at", "api_token.revoked_at", "api_token.last_used_at"])
      .where("api_token.token_hash", "=", sha256(m[1]!))
      .where("app_user.disabled_at", "is", null)
      .executeTakeFirst();
    if (!row || row.revoked_at || (row.expires_at && row.expires_at < new Date())) throw unauthorized("Invalid or expired token");
    if (!row.last_used_at || Date.now() - row.last_used_at.getTime() > 60_000) {
      await db.updateTable("api_token").set({ last_used_at: new Date() }).where("id", "=", row.token_id).execute();
    }
    return {
      user: { id: row.id, handle: row.handle, display_name: row.display_name, kind: row.kind, timezone: row.timezone, is_admin: row.is_admin },
      via: "token",
      tokenId: row.token_id,
      sessionId: null,
      scopes: new Set(row.scopes),
      csrfToken: null,
    };
  }
  const cookie = req.cookies?.[SESSION_COOKIE];
  if (cookie) {
    const row = await db
      .selectFrom("user_session")
      .innerJoin("app_user", "app_user.id", "user_session.user_id")
      .select([...USER_COLUMNS, "user_session.id as session_id", "user_session.csrf_token", "user_session.expires_at"])
      .where("user_session.token_hash", "=", sha256(cookie))
      .where("app_user.disabled_at", "is", null)
      .executeTakeFirst();
    if (!row || row.expires_at < new Date()) return null;
    return {
      user: { id: row.id, handle: row.handle, display_name: row.display_name, kind: row.kind, timezone: row.timezone, is_admin: row.is_admin },
      via: "session",
      tokenId: null,
      sessionId: row.session_id,
      scopes: new Set(ALL_SCOPES),
      csrfToken: row.csrf_token,
    };
  }
  return null;
}

export function requireAuth(req: FastifyRequest): AuthContext {
  if (!req.auth) throw unauthorized();
  return req.auth;
}

export function hasScope(ctx: AuthContext, resource: Resource, level: Level): boolean {
  return ctx.scopes.has(`${resource}:${level}`) || (level === "read" && ctx.scopes.has(`${resource}:write`));
}

/**
 * The authorization rule (SPEC §5.1): scope on the credential AND (own data OR an
 * unexpired grant at a sufficient level). Throws 403 otherwise.
 */
export async function authorize(db: Database, ctx: AuthContext, ownerId: string, resource: Resource, level: Level): Promise<void> {
  if (!(await can(db, ctx, ownerId, resource, level))) {
    throw forbidden(`Requires ${resource}:${level} on this user`);
  }
}

export async function can(db: Database, ctx: AuthContext, ownerId: string, resource: Resource, level: Level): Promise<boolean> {
  if (!hasScope(ctx, resource, level)) return false;
  if (ctx.user.id === ownerId) return true;
  const grant = await db
    .selectFrom("access_grant")
    .select(["level"])
    .where("owner_id", "=", ownerId)
    .where("grantee_id", "=", ctx.user.id)
    .where("resource", "=", resource)
    .where((eb) => eb.or([eb("expires_at", "is", null), eb("expires_at", ">", new Date())]))
    .executeTakeFirst();
  if (!grant) return false;
  return level === "read" || grant.level === "write";
}

/** Resources (at read level) the caller may see for this owner. */
export async function readableResources(db: Database, ctx: AuthContext, ownerId: string): Promise<Set<Resource>> {
  const out = new Set<Resource>();
  if (ctx.user.id === ownerId) {
    for (const r of RESOURCES) if (hasScope(ctx, r, "read")) out.add(r);
    return out;
  }
  const grants = await db
    .selectFrom("access_grant")
    .select(["resource"])
    .where("owner_id", "=", ownerId)
    .where("grantee_id", "=", ctx.user.id)
    .where((eb) => eb.or([eb("expires_at", "is", null), eb("expires_at", ">", new Date())]))
    .execute();
  for (const g of grants) if (hasScope(ctx, g.resource, "read")) out.add(g.resource);
  return out;
}

export interface UserRow {
  id: string;
  handle: string;
  display_name: string;
  kind: "human" | "agent" | "system";
  timezone: string;
  is_admin: boolean;
}

/** `me` | UUID | `@handle` → user row (404 if missing). */
export async function resolveUser(db: Database, ctx: AuthContext, ref: string): Promise<UserRow> {
  if (ref === "me") return ctx.user;
  const q = db.selectFrom("app_user").select(["id", "handle", "display_name", "kind", "timezone", "is_admin"]).where("disabled_at", "is", null);
  const row = ref.startsWith("@")
    ? await q.where("handle", "=", ref.slice(1).toLowerCase()).executeTakeFirst()
    : /^[0-9a-f-]{36}$/i.test(ref)
      ? await q.where("id", "=", ref).executeTakeFirst()
      : undefined;
  if (!row) throw notFound("User");
  return row;
}
