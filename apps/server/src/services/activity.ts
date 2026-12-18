// Exercise (§5.6, §5.7, §7.5) and body measurements.
import { sql } from 'kysely';
import type { Db } from '@metabolism/db';
import { uuidv7 } from '@metabolism/db';
import { exerciseKcal } from '@metabolism/nutrition';
import type { Ctx } from '../auth.js';
import { auditWrite } from '../audit.js';
import { badRequest, notFound, unprocessable } from '../errors.js';
import { assertTz, localDate } from '../time.js';
import type { Source } from './meals.js';

export async function searchExerciseTypes(db: Db, ownerId: string, q: string | undefined, limit = 30) {
  const words = (q ?? '').toLowerCase().split(/[^a-z0-9]+/).filter(Boolean).slice(0, 8);
  let query = db
    .selectFrom('exercise_type')
    .select(['id', 'code', 'major_heading', 'name', 'met', 'source_id', 'owner_id'])
    .where('is_current', '=', true)
    .where((eb) => eb.or([eb('owner_id', 'is', null), eb('owner_id', '=', ownerId)]));
  if (words.length) {
    const tsq = words.map((w) => `${w}:*`).join(' & ');
    const text = words.join(' ');
    query = query
      .where((eb) => eb.or([sql<boolean>`search_tsv @@ to_tsquery('english', ${tsq})`, sql<boolean>`${text} <% name`]))
      .orderBy(sql`(CASE WHEN owner_id IS NOT NULL THEN 1 ELSE 0 END) + ts_rank(search_tsv, to_tsquery('english', ${tsq})) * 3 + word_similarity(${text}, name) - length(name) * 0.003`, 'desc');
  } else query = query.orderBy('major_heading').orderBy('code');
  return query.limit(limit).execute();
}

export async function createExerciseType(db: Db, ctx: Ctx, ownerId: string, body: { name: string; met?: number | null; major_heading?: string | null }) {
  const id = uuidv7();
  await db.insertInto('exercise_type').values({ id, source_id: 'user', name: body.name.trim(), met: body.met ?? null, major_heading: body.major_heading ?? null, owner_id: ownerId }).execute();
  await auditWrite(db, ctx, ownerId, 'exercise_type.create', id);
  return db.selectFrom('exercise_type').select(['id', 'code', 'major_heading', 'name', 'met', 'source_id', 'owner_id']).where('id', '=', id).executeTakeFirstOrThrow();
}

/** Latest weight on or before `at`, else the profile default (§7.5). */
export async function bodyMassAt(db: Db, ownerId: string, at: Date): Promise<number | null> {
  const w = await db
    .selectFrom('body_measurement')
    .select('value')
    .where('user_id', '=', ownerId)
    .where('metric', '=', 'weight_kg')
    .where('deleted_at', 'is', null)
    .where('measured_at', '<=', at)
    .orderBy('measured_at', 'desc')
    .limit(1)
    .executeTakeFirst();
  if (w) return w.value;
  const p = await db.selectFrom('user_profile').select('default_weight_kg').where('user_id', '=', ownerId).executeTakeFirst();
  return p?.default_weight_kg ?? null;
}

export interface ExerciseInput {
  started_at: string;
  tz?: string;
  duration_s: number;
  exercise_type_id?: string | null;
  label?: string | null;
  met?: number | null;
  energy_kcal?: number | null;
  energy_method?: 'met_gross' | 'met_net' | 'device' | 'user';
  distance_m?: number | null;
  avg_hr_bpm?: number | null;
  details?: Record<string, unknown> | null;
  external_id?: string | null;
  source?: Source;
}

async function computeExercise(db: Db, ownerId: string, tzDefault: string, e: ExerciseInput) {
  const tz = assertTz(e.tz ?? tzDefault);
  const at = new Date(e.started_at);
  if (Number.isNaN(at.getTime())) throw badRequest('started_at is not a valid timestamp');
  if (!(e.duration_s > 0)) throw badRequest('duration_s must be > 0');
  let met = e.met ?? null;
  let label = e.label ?? null;
  if (e.exercise_type_id) {
    const t = await db.selectFrom('exercise_type').select(['met', 'name', 'owner_id']).where('id', '=', e.exercise_type_id).executeTakeFirst();
    if (!t || (t.owner_id && t.owner_id !== ownerId)) throw badRequest('exercise_type_id not found');
    met = met ?? t.met;
    label = label ?? t.name;
  }
  if (!e.exercise_type_id && !label) throw badRequest('give exercise_type_id or label');
  let method = e.energy_method;
  let kcal = e.energy_kcal ?? null;
  let mass: number | null = null;
  if (kcal != null) {
    method = method && (method === 'device' || method === 'user') ? method : 'user';
  } else {
    method = method === 'met_net' ? 'met_net' : 'met_gross';
    if (met == null) throw unprocessable('needs_met', 'no MET value: pick an exercise type, give met, or give energy_kcal');
    mass = await bodyMassAt(db, ownerId, at);
    if (mass == null) throw unprocessable('needs_body_mass', 'no body weight on record: log a weight or set a default in your profile');
    kcal = exerciseKcal(met, mass, e.duration_s, method);
  }
  if (mass == null && met != null) mass = await bodyMassAt(db, ownerId, at);
  return {
    started_at: at, tz, local_date: localDate(at, tz), duration_s: Math.round(e.duration_s),
    exercise_type_id: e.exercise_type_id ?? null, label, met_used: met, body_mass_kg_used: mass,
    energy_kcal: kcal, energy_method: method!, distance_m: e.distance_m ?? null, avg_hr_bpm: e.avg_hr_bpm ?? null,
    details: e.details ? JSON.stringify(e.details) : null,
  };
}

const exerciseCols = ['id', 'started_at', 'local_date', 'tz', 'duration_s', 'exercise_type_id', 'label', 'met_used', 'body_mass_kg_used', 'energy_kcal', 'energy_method', 'distance_m', 'avg_hr_bpm', 'details', 'source', 'external_id', 'created_by', 'created_at', 'updated_at'] as const;

export async function createExercise(db: Db, ctx: Ctx, owner: { id: string; timezone: string }, e: ExerciseInput, source: Source) {
  const row = await computeExercise(db, owner.id, owner.timezone, e);
  const id = uuidv7();
  await db.insertInto('exercise_log').values({ id, user_id: owner.id, ...row, source: e.source ?? source, external_id: e.external_id ?? null, created_by: ctx.actor.id }).execute();
  await auditWrite(db, ctx, owner.id, 'exercise.create', id);
  return getExercise(db, owner.id, id);
}

export async function getExercise(db: Db, ownerId: string, id: string) {
  const r = await db
    .selectFrom('exercise_log')
    .leftJoin('exercise_type', 'exercise_type.id', 'exercise_log.exercise_type_id')
    .select(exerciseCols.map((c) => `exercise_log.${c}` as const))
    .select(['exercise_type.name as type_name', 'exercise_type.code as type_code'])
    .where('exercise_log.id', '=', id)
    .where('exercise_log.user_id', '=', ownerId)
    .where('exercise_log.deleted_at', 'is', null)
    .executeTakeFirst();
  if (!r) throw notFound('exercise');
  return r;
}

export async function listExercise(db: Db, ownerId: string, from?: string, to?: string) {
  let q = db
    .selectFrom('exercise_log')
    .leftJoin('exercise_type', 'exercise_type.id', 'exercise_log.exercise_type_id')
    .select(exerciseCols.map((c) => `exercise_log.${c}` as const))
    .select(['exercise_type.name as type_name', 'exercise_type.code as type_code', 'exercise_type.major_heading as type_heading'])
    .where('exercise_log.user_id', '=', ownerId)
    .where('exercise_log.deleted_at', 'is', null)
    .orderBy('exercise_log.started_at');
  if (from) q = q.where('exercise_log.local_date', '>=', from);
  if (to) q = q.where('exercise_log.local_date', '<=', to);
  return q.execute();
}

export async function patchExercise(db: Db, ctx: Ctx, owner: { id: string; timezone: string }, id: string, patch: Partial<ExerciseInput>) {
  const cur = await getExercise(db, owner.id, id);
  const merged: ExerciseInput = {
    started_at: patch.started_at ?? cur.started_at.toISOString(),
    tz: patch.tz ?? cur.tz,
    duration_s: patch.duration_s ?? cur.duration_s,
    exercise_type_id: patch.exercise_type_id !== undefined ? patch.exercise_type_id : cur.exercise_type_id,
    label: patch.label !== undefined ? patch.label : cur.exercise_type_id ? null : cur.label,
    met: patch.met !== undefined ? patch.met : cur.exercise_type_id ? null : cur.met_used,
    energy_kcal: patch.energy_kcal !== undefined ? patch.energy_kcal : cur.energy_method === 'device' || cur.energy_method === 'user' ? cur.energy_kcal : null,
    energy_method: patch.energy_method ?? cur.energy_method,
    distance_m: patch.distance_m !== undefined ? patch.distance_m : cur.distance_m,
    avg_hr_bpm: patch.avg_hr_bpm !== undefined ? patch.avg_hr_bpm : cur.avg_hr_bpm,
    details: patch.details !== undefined ? patch.details : (cur.details as Record<string, unknown> | null),
  };
  const row = await computeExercise(db, owner.id, owner.timezone, merged);
  await db.updateTable('exercise_log').set({ ...row, updated_at: new Date() }).where('id', '=', id).execute();
  await auditWrite(db, ctx, owner.id, 'exercise.update', id);
  return getExercise(db, owner.id, id);
}

export async function deleteExercise(db: Db, ctx: Ctx, ownerId: string, id: string) {
  const r = await db.updateTable('exercise_log').set({ deleted_at: new Date() }).where('id', '=', id).where('user_id', '=', ownerId).where('deleted_at', 'is', null).executeTakeFirst();
  if (!Number(r.numUpdatedRows)) throw notFound('exercise');
  await auditWrite(db, ctx, ownerId, 'exercise.delete', id);
}

/** Idempotent import keyed by (source, external_id) — HealthKit etc. */
export async function batchExercise(db: Db, ctx: Ctx, owner: { id: string; timezone: string }, items: (ExerciseInput & { external_id: string; source: Source })[]) {
  let created = 0;
  let updated = 0;
  for (const e of items) {
    const row = await computeExercise(db, owner.id, owner.timezone, e);
    const existing = await db.selectFrom('exercise_log').select('id').where('user_id', '=', owner.id).where('source', '=', e.source).where('external_id', '=', e.external_id).executeTakeFirst();
    if (existing) {
      await db.updateTable('exercise_log').set({ ...row, deleted_at: null, updated_at: new Date() }).where('id', '=', existing.id).execute();
      updated++;
    } else {
      await db.insertInto('exercise_log').values({ id: uuidv7(), user_id: owner.id, ...row, source: e.source, external_id: e.external_id, created_by: ctx.actor.id }).execute();
      created++;
    }
  }
  await auditWrite(db, ctx, owner.id, 'exercise.batch', null, { created, updated });
  return { created, updated };
}

// ---- body ---------------------------------------------------------------------

export type Metric = 'weight_kg' | 'body_fat_pct' | 'waist_cm' | 'resting_hr_bpm' | 'sleep_h' | 'steps';

export interface BodyInput {
  measured_at: string;
  tz?: string;
  metric: Metric;
  value: number;
  external_id?: string | null;
  source?: Source;
}

const METRIC_RANGES: Record<Metric, [number, number]> = {
  weight_kg: [20, 400],
  body_fat_pct: [2, 75],
  waist_cm: [30, 250],
  resting_hr_bpm: [25, 220],
  sleep_h: [0, 24],
  steps: [0, 200000],
};

function bodyRow(e: BodyInput, tzDefault: string) {
  const tz = assertTz(e.tz ?? tzDefault);
  const at = new Date(e.measured_at);
  if (Number.isNaN(at.getTime())) throw badRequest('measured_at is not a valid timestamp');
  const [lo, hi] = METRIC_RANGES[e.metric];
  if (!(e.value >= lo && e.value <= hi)) throw badRequest(`${e.metric} must be between ${lo} and ${hi}`);
  return { measured_at: at, tz, local_date: localDate(at, tz), metric: e.metric, value: e.value };
}

const bodyCols = ['id', 'measured_at', 'local_date', 'tz', 'metric', 'value', 'source', 'external_id', 'created_by', 'created_at'] as const;

export async function createBody(db: Db, ctx: Ctx, owner: { id: string; timezone: string }, e: BodyInput, source: Source) {
  const id = uuidv7();
  await db.insertInto('body_measurement').values({ id, user_id: owner.id, ...bodyRow(e, owner.timezone), source: e.source ?? source, external_id: e.external_id ?? null, created_by: ctx.actor.id }).execute();
  await auditWrite(db, ctx, owner.id, 'body.create', id);
  return db.selectFrom('body_measurement').select(bodyCols).where('id', '=', id).executeTakeFirstOrThrow();
}

export async function listBody(db: Db, ownerId: string, f: { metric?: Metric; from?: string; to?: string }) {
  let q = db.selectFrom('body_measurement').select(bodyCols).where('user_id', '=', ownerId).where('deleted_at', 'is', null).orderBy('measured_at');
  if (f.metric) q = q.where('metric', '=', f.metric);
  if (f.from) q = q.where('local_date', '>=', f.from);
  if (f.to) q = q.where('local_date', '<=', f.to);
  return q.execute();
}

export async function deleteBody(db: Db, ctx: Ctx, ownerId: string, id: string) {
  const r = await db.updateTable('body_measurement').set({ deleted_at: new Date() }).where('id', '=', id).where('user_id', '=', ownerId).where('deleted_at', 'is', null).executeTakeFirst();
  if (!Number(r.numUpdatedRows)) throw notFound('measurement');
  await auditWrite(db, ctx, ownerId, 'body.delete', id);
}

export async function batchBody(db: Db, ctx: Ctx, owner: { id: string; timezone: string }, items: (BodyInput & { external_id: string; source: Source })[]) {
  let created = 0;
  let updated = 0;
  for (const e of items) {
    const row = bodyRow(e, owner.timezone);
    const existing = await db.selectFrom('body_measurement').select('id').where('user_id', '=', owner.id).where('metric', '=', e.metric).where('source', '=', e.source).where('external_id', '=', e.external_id).executeTakeFirst();
    if (existing) {
      await db.updateTable('body_measurement').set({ ...row, deleted_at: null }).where('id', '=', existing.id).execute();
      updated++;
    } else {
      await db.insertInto('body_measurement').values({ id: uuidv7(), user_id: owner.id, ...row, source: e.source, external_id: e.external_id, created_by: ctx.actor.id }).execute();
      created++;
    }
  }
  await auditWrite(db, ctx, owner.id, 'body.batch', null, { created, updated });
  return { created, updated };
}
