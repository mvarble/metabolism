// SPEC §5.9: audit every non-owner write and every grant/token change; sample
// agent reads to one row per token per endpoint per hour.
import type { Db } from '@metabolism/db';
import type { Ctx } from './auth.js';

export async function audit(
  db: Db,
  ctx: Ctx | null,
  ownerId: string | null,
  action: string,
  target?: string | null,
  detail?: Record<string, unknown>,
): Promise<void> {
  await db
    .insertInto('audit_event')
    .values({
      actor_id: ctx?.actor.id ?? null,
      token_id: ctx?.tokenId ?? null,
      owner_id: ownerId,
      action,
      target: target ?? null,
      ip: ctx?.ip ?? null,
      detail: detail ? JSON.stringify(detail) : null,
    })
    .execute();
}

/** Writes are audited when the actor isn't the owner (grantee writes). */
export async function auditWrite(db: Db, ctx: Ctx, ownerId: string, action: string, target?: string | null, detail?: Record<string, unknown>) {
  if (ctx.actor.id !== ownerId || ctx.actor.kind === 'agent') await audit(db, ctx, ownerId, action, target, detail);
}

const lastRead = new Map<string, number>();

/** Agent (or any token) reads of someone else's data, sampled hourly per token+endpoint. */
export async function auditRead(db: Db, ctx: Ctx, ownerId: string, endpoint: string): Promise<void> {
  if (ctx.actor.kind !== 'agent' && ctx.actor.id === ownerId) return;
  const key = `${ctx.tokenId ?? ctx.actor.id}|${ownerId}|${endpoint}`;
  const now = Date.now();
  const prev = lastRead.get(key);
  if (prev && now - prev < 3600_000) return;
  lastRead.set(key, now);
  if (lastRead.size > 10_000) lastRead.clear();
  await audit(db, ctx, ownerId, 'read', endpoint);
}
