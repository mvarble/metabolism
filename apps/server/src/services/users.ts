/**
 * User, token and grant management shared by REST routes and the admin CLI.
 */
import { ALL_SCOPES, hashPassword, newSecret, RESOURCES, sha256, TOKEN_PREFIX, type Level, type Resource } from "../auth.js";
import type { Database } from "../db.js";
import { badRequest, conflict } from "../errors.js";
import { isValidTimeZone } from "../time.js";

export const HANDLE_RE = /^[a-z0-9][a-z0-9_.-]{1,31}$/;

export interface NewUser {
  handle: string;
  display_name?: string;
  kind?: "human" | "agent" | "system";
  timezone?: string;
  is_admin?: boolean;
  password?: string | null;
}

export async function createUser(db: Database, u: NewUser) {
  const handle = u.handle.replace(/^@/, "").toLowerCase();
  if (!HANDLE_RE.test(handle)) throw badRequest("Handle must be 2–32 chars of a-z, 0-9, _ . -");
  const tz = u.timezone ?? "UTC";
  if (!isValidTimeZone(tz)) throw badRequest("Unknown time zone");
  const exists = await db.selectFrom("app_user").select("id").where("handle", "=", handle).executeTakeFirst();
  if (exists) throw conflict("handle_taken", `@${handle} already exists`);
  return db.transaction().execute(async (trx) => {
    const user = await trx
      .insertInto("app_user")
      .values({ handle, display_name: u.display_name ?? handle, kind: u.kind ?? "human", timezone: tz, is_admin: u.is_admin ?? false })
      .returning(["id", "handle", "display_name", "kind", "timezone", "is_admin", "created_at"])
      .executeTakeFirstOrThrow();
    if (u.password) {
      await trx.insertInto("credential_password").values({ user_id: user.id, hash: await hashPassword(u.password) }).execute();
    }
    return user;
  });
}

export async function setPassword(db: Database, userId: string, password: string) {
  if (password.length < 10) throw badRequest("Password must be at least 10 characters");
  const hash = await hashPassword(password);
  await db
    .insertInto("credential_password")
    .values({ user_id: userId, hash })
    .onConflict((oc) => oc.column("user_id").doUpdateSet({ hash, updated_at: new Date() }))
    .execute();
}

export function validateScopes(scopes: string[]): string[] {
  const bad = scopes.filter((s) => !ALL_SCOPES.includes(s));
  if (bad.length) throw badRequest(`Unknown scopes: ${bad.join(", ")}`, { valid_scopes: ALL_SCOPES });
  return [...new Set(scopes)].sort();
}

export async function createToken(
  db: Database,
  userId: string,
  t: { name: string; scopes: string[]; expires_at?: Date | null; oauth_client?: string | null },
): Promise<{ id: string; secret: string; name: string; scopes: string[]; expires_at: Date | null; created_at: Date }> {
  const secret = newSecret(TOKEN_PREFIX);
  const row = await db
    .insertInto("api_token")
    .values({
      user_id: userId,
      name: t.name,
      token_hash: sha256(secret),
      scopes: validateScopes(t.scopes),
      expires_at: t.expires_at ?? null,
      oauth_client: t.oauth_client ?? null,
    })
    .returning(["id", "name", "scopes", "expires_at", "created_at"])
    .executeTakeFirstOrThrow();
  return { ...row, secret };
}

/** Replace every grant from owner → grantee with `resources` (null level = no grant). */
export async function setGrants(
  db: Database,
  ownerId: string,
  granteeId: string,
  resources: Partial<Record<Resource, Level | null>>,
  expiresAt: Date | null,
  createdBy: string,
) {
  if (ownerId === granteeId) throw badRequest("You can't grant access to yourself");
  await db.transaction().execute(async (trx) => {
    await trx.deleteFrom("access_grant").where("owner_id", "=", ownerId).where("grantee_id", "=", granteeId).execute();
    const rows = Object.entries(resources)
      .filter((e): e is [Resource, Level] => e[1] != null && (RESOURCES as readonly string[]).includes(e[0]))
      .map(([resource, level]) => ({ owner_id: ownerId, grantee_id: granteeId, resource, level, created_by: createdBy, expires_at: expiresAt }));
    if (rows.length) await trx.insertInto("access_grant").values(rows).execute();
  });
}

/** Default grants for the Claude agent (SPEC §12.2). */
export const CLAUDE_GRANTS: Partial<Record<Resource, Level>> = {
  profile: "read",
  goals: "read",
  meals: "read",
  exercise: "read",
  body: "read",
  stats: "read",
  notes: "write",
};

/** Token scopes matching the default grants (the token acts as @claude on the owner's data). */
export const CLAUDE_SCOPES = Object.entries(CLAUDE_GRANTS).map(([r, l]) => `${r}:${l}`).concat(["foods:read"]);
