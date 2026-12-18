import { z } from 'zod';
import type { FastifyRequest } from 'fastify';
import { type Ctx, requireCtx, resolveUser } from '../auth.js';
import { badRequest } from '../errors.js';

export const zDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'expected YYYY-MM-DD');
export const zUuid = z.uuid();
export const zTimestamp = z.string().refine((s) => !Number.isNaN(Date.parse(s)) && /T.*(Z|[+-]\d{2}:?\d{2})$/i.test(s), 'expected an RFC 3339 timestamp with offset');
export const zUserParams = z.object({ u: z.string().min(1).max(100) });
export const zUserIdParams = z.object({ u: z.string().min(1).max(100), id: zUuid });

export async function owner(req: FastifyRequest, u: string) {
  const ctx = requireCtx(req.ctx);
  const o = await resolveUser(req.server.db, ctx, u);
  return { ctx, owner: o };
}

export function ctxOf(req: FastifyRequest): Ctx {
  return requireCtx(req.ctx);
}

/** Parse `If-Match: "3"` (or W/"3"). */
export function ifMatchVersion(h: string | string[] | undefined): number | null {
  if (typeof h !== 'string') return null;
  const m = h.match(/^(?:W\/)?"?(\d+)"?$/);
  if (!m) throw badRequest('If-Match must be a quoted version number, e.g. "3"');
  return Number(m[1]);
}
