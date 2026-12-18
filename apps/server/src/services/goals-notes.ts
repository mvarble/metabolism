// Goals (§5.2, versioned text with optimistic concurrency) and notes (§5.8, §12.4).
import { sql } from 'kysely';
import type { Db } from '@metabolism/db';
import { uuidv7 } from '@metabolism/db';
import type { Ctx } from '../auth.js';
import { auditWrite } from '../audit.js';
import { badRequest, conflict, forbidden, notFound, preconditionRequired, tooMany } from '../errors.js';

export async function currentGoal(db: Db, ownerId: string) {
  return (
    (await db
      .selectFrom('goal_version')
      .leftJoin('app_user', 'app_user.id', 'goal_version.created_by')
      .select(['goal_version.version', 'goal_version.body', 'goal_version.change_note', 'goal_version.created_at', 'goal_version.created_by', 'app_user.handle as created_by_handle'])
      .where('user_id', '=', ownerId)
      .orderBy('version', 'desc')
      .limit(1)
      .executeTakeFirst()) ?? null
  );
}

export async function goalVersions(db: Db, ownerId: string, limit = 50, truncate?: number) {
  const rows = await db
    .selectFrom('goal_version')
    .select(['version', 'body', 'change_note', 'created_at', 'created_by'])
    .where('user_id', '=', ownerId)
    .orderBy('version', 'desc')
    .limit(limit)
    .execute();
  return truncate ? rows.map((r) => ({ ...r, body: r.body.length > truncate ? `${r.body.slice(0, truncate)}…` : r.body })) : rows;
}

export async function goalVersion(db: Db, ownerId: string, n: number) {
  const r = await db.selectFrom('goal_version').select(['version', 'body', 'change_note', 'created_at', 'created_by']).where('user_id', '=', ownerId).where('version', '=', n).executeTakeFirst();
  if (!r) throw notFound('goal version');
  return r;
}

/** PUT goals: requires the base version (If-Match "n" or base_version); 409 on a lost race. */
export async function writeGoal(db: Db, ctx: Ctx, ownerId: string, base: number | null, body: string, changeNote: string | null) {
  if (base == null) throw preconditionRequired('If-Match: "<current version>" (or base_version) is required; use "0" for the first version');
  if (!body.trim()) throw badRequest('goal body must not be empty');
  if (body.length > 20000) throw badRequest('goal body is limited to 20,000 characters');
  const next = base + 1;
  try {
    await db.transaction().execute(async (tx) => {
      const cur = await tx.selectFrom('goal_version').select(sql<number>`coalesce(max(version), 0)`.as('v')).where('user_id', '=', ownerId).executeTakeFirstOrThrow();
      if (Number(cur.v) !== base) throw conflict('version_conflict', `goals are at version ${cur.v}, not ${base}; reload and retry`, { current_version: Number(cur.v) });
      await tx.insertInto('goal_version').values({ user_id: ownerId, version: next, body, change_note: changeNote, created_by: ctx.actor.id }).execute();
    });
  } catch (e) {
    if ((e as { code?: string }).code === '23505') throw conflict('version_conflict', 'someone else saved first; reload and retry');
    throw e;
  }
  await auditWrite(db, ctx, ownerId, 'goal.write', String(next));
  return { version: next };
}

// ---- notes -----------------------------------------------------------------------

export type NoteKind = 'tip' | 'observation' | 'question' | 'journal';

export async function listNotes(db: Db, ownerId: string, f: { kind?: NoteKind; author?: string; since?: string; limit?: number }) {
  let q = db
    .selectFrom('note')
    .innerJoin('app_user', 'app_user.id', 'note.author_id')
    .selectAll('note')
    .select(['app_user.handle as author_handle', 'app_user.kind as author_kind', 'app_user.display_name as author_name'])
    .where('note.user_id', '=', ownerId)
    .orderBy('note.created_at', 'desc')
    .limit(f.limit ?? 100);
  if (f.kind) q = q.where('note.kind', '=', f.kind);
  if (f.author) q = q.where('note.author_id', '=', f.author);
  if (f.since) q = q.where('note.created_at', '>=', new Date(f.since));
  const rows = await q.execute();
  return rows.map((n) => ({ ...n, ai_coach: n.author_kind === 'agent', untrusted_text: true }));
}

export interface NoteInput {
  kind: NoteKind;
  title?: string | null;
  body: string;
  goal_version?: number | null;
  period_start?: string | null;
  period_end?: string | null;
  refs?: Record<string, unknown> | null;
}

export async function createNote(db: Db, ctx: Ctx, ownerId: string, n: NoteInput) {
  if (Buffer.byteLength(n.body, 'utf8') > 8192) throw badRequest('note body is limited to 8 KB');
  if (n.kind === 'tip' && n.goal_version == null) throw badRequest('goal_version is required for tips');
  if (n.goal_version != null) {
    const g = await db.selectFrom('goal_version').select('version').where('user_id', '=', ownerId).where('version', '=', n.goal_version).executeTakeFirst();
    if (!g) throw badRequest(`goal version ${n.goal_version} does not exist`);
  }
  if (ctx.actor.kind === 'agent') {
    const today = await db
      .selectFrom('note')
      .select(sql<number>`count(*)::int`.as('n'))
      .where('author_id', '=', ctx.actor.id)
      .where('created_at', '>', sql<Date>`now() - interval '24 hours'`)
      .executeTakeFirstOrThrow();
    if (today.n >= 10) throw tooMany('agents may write at most 10 notes per day', 3600);
  }
  const id = uuidv7();
  await db
    .insertInto('note')
    .values({
      id, user_id: ownerId, author_id: ctx.actor.id, kind: n.kind, title: n.title ?? null, body: n.body,
      goal_version: n.goal_version ?? null, period_start: n.period_start ?? null, period_end: n.period_end ?? null,
      refs: n.refs ? JSON.stringify(n.refs) : null,
    })
    .execute();
  await auditWrite(db, ctx, ownerId, 'note.create', id, { kind: n.kind });
  return (await listNotes(db, ownerId, { limit: 1000 })).find((x) => x.id === id)!;
}

export async function patchNote(db: Db, ctx: Ctx, ownerId: string, id: string, p: { acknowledged?: boolean; feedback?: -1 | 0 | 1 | null }) {
  if (ctx.actor.id !== ownerId) throw forbidden('only the owner can acknowledge or rate notes');
  const set: { acknowledged_at?: Date | null; feedback?: number | null } = {};
  if (p.acknowledged !== undefined) set.acknowledged_at = p.acknowledged ? new Date() : null;
  if (p.feedback !== undefined) set.feedback = p.feedback;
  if (!Object.keys(set).length) throw badRequest('nothing to update');
  const r = await db.updateTable('note').set(set).where('id', '=', id).where('user_id', '=', ownerId).executeTakeFirst();
  if (!Number(r.numUpdatedRows)) throw notFound('note');
  return (await listNotes(db, ownerId, { limit: 1000 })).find((x) => x.id === id)!;
}
