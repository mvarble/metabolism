/**
 * Audit log (SPEC §5.9): every write by a non-owner and every grant/token change
 * MUST be audited; agent reads are sampled to one row per token per endpoint per hour.
 */
import type { FastifyRequest } from "fastify";
import type { Database } from "./db.js";

export async function audit(
  db: Database,
  req: FastifyRequest,
  e: { ownerId: string | null; action: string; target?: string | null; detail?: unknown },
): Promise<void> {
  await db
    .insertInto("audit_event")
    .values({
      actor_id: req.auth?.user.id ?? null,
      token_id: req.auth?.tokenId ?? null,
      owner_id: e.ownerId,
      action: e.action,
      target: e.target ?? null,
      ip: req.ip ?? null,
      detail: e.detail === undefined ? null : JSON.stringify(e.detail),
    })
    .execute();
}

/** Audit a write if the actor isn't the owner. */
export async function auditWrite(db: Database, req: FastifyRequest, ownerId: string, action: string, target?: string, detail?: unknown) {
  if (req.auth && req.auth.user.id !== ownerId) await audit(db, req, { ownerId, action, target, detail });
}

const seen = new Map<string, number>();

export async function auditAgentRead(db: Database, req: FastifyRequest): Promise<void> {
  const route = req.routeOptions.url ?? req.url.split("?")[0]!;
  const hour = Math.floor(Date.now() / 3_600_000);
  const key = `${req.auth?.tokenId ?? req.auth?.user.id}|${route}|${req.ownerId}`;
  if (seen.get(key) === hour) return;
  seen.set(key, hour);
  if (seen.size > 10_000) seen.clear();
  await audit(db, req, { ownerId: req.ownerId ?? null, action: "read", target: route, detail: { sampled: "hourly" } });
}
