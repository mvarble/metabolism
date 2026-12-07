/**
 * Route helpers shared by every module: owner resolution + authorization,
 * common Zod schemas, ETags and cursors.
 */
import type { FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { authorize, requireAuth, resolveUser, type AuthContext, type Level, type Resource, type UserRow } from "./auth.js";
import type { Database } from "./db.js";
import { badRequest, forbidden } from "./errors.js";
import { DATE_RE, isValidTimeZone } from "./time.js";

/** Resolve `{u}`, check the authorization rule, and remember the owner for audit. */
export async function ownerFor(
  db: Database,
  req: FastifyRequest,
  ref: string,
  resource: Resource,
  level: Level,
): Promise<{ ctx: AuthContext; owner: UserRow }> {
  const ctx = requireAuth(req);
  const owner = await resolveUser(db, ctx, ref);
  await authorize(db, ctx, owner.id, resource, level);
  req.ownerId = owner.id;
  return { ctx, owner };
}

/** Owner-only endpoints (grants, note feedback): a session or token of the owner. */
export async function ownerOnly(db: Database, req: FastifyRequest, ref: string): Promise<{ ctx: AuthContext; owner: UserRow }> {
  const ctx = requireAuth(req);
  const owner = await resolveUser(db, ctx, ref);
  if (owner.id !== ctx.user.id) throw forbidden("Only the owner can do this");
  req.ownerId = owner.id;
  return { ctx, owner };
}

/** Which entry_source to record for a write. */
export function entrySource(ctx: AuthContext, requested?: string | null): "web" | "ios" | "api" | "agent" | "healthkit" | "import" {
  if (ctx.user.kind === "agent") return "agent";
  if (requested && ["web", "ios", "api", "healthkit", "import"].includes(requested)) return requested as "web";
  return ctx.via === "session" ? "web" : "api";
}

export const UserParams = z.object({ u: z.string().min(1).max(64).describe("`me`, a user UUID, or `@handle`") });
export const IdParam = z.object({ id: z.uuid() });
export const UserIdParams = UserParams.extend({ id: z.uuid() });

export const LocalDate = z.string().regex(DATE_RE, "expected YYYY-MM-DD");
export const TimeZone = z.string().refine(isValidTimeZone, "unknown IANA time zone");
export const Timestamp = z.iso.datetime({ offset: true });

export const DateRange = z.object({ from: LocalDate.optional(), to: LocalDate.optional() });

export const Pagination = z.object({
  limit: z.coerce.number().int().min(1).max(500).default(50),
  cursor: z.string().max(200).optional(),
});

export function encodeCursor(v: unknown): string {
  return Buffer.from(JSON.stringify(v)).toString("base64url");
}
export function decodeCursor<T>(c: string | undefined): T | null {
  if (!c) return null;
  try {
    return JSON.parse(Buffer.from(c, "base64url").toString("utf8")) as T;
  } catch {
    throw badRequest("Invalid cursor");
  }
}

export function setEtag(reply: FastifyReply, tag: string | number) {
  reply.header("etag", `"${tag}"`);
}

/** Parse `If-Match: "n"` (or W/"n"). Returns null when absent. */
export function ifMatch(req: FastifyRequest): string | null {
  const h = req.headers["if-match"];
  if (typeof h !== "string") return null;
  const m = /^(?:W\/)?"([^"]*)"$/.exec(h.trim());
  return m ? m[1]! : h.trim();
}

/** Clamp a from/to range; default to the last `defaultDays` days ending today in tz. */
export function rangeOrDefault(q: { from?: string; to?: string }, today: string, defaultDays: number, maxDays = 366): { from: string; to: string } {
  const to = q.to ?? today;
  const from = q.from ?? shift(to, -(defaultDays - 1));
  if (from > to) throw badRequest("`from` must be on or before `to`");
  if (shift(from, maxDays) <= to) throw badRequest(`Range is limited to ${maxDays} days`);
  return { from, to };
}

function shift(date: string, days: number): string {
  const d = new Date(date + "T00:00:00Z");
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}
