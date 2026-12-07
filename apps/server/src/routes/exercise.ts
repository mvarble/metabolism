import { metEnergy, round } from "@metabolism/nutrition";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { z } from "zod";
import { requireAuth, type AuthContext, type UserRow } from "../auth.js";
import { auditWrite } from "../audit.js";
import { num, sql, type Database } from "../db.js";
import { badRequest, notFound, unprocessable } from "../errors.js";
import { DateRange, entrySource, ownerFor, rangeOrDefault, Timestamp, TimeZone, UserIdParams, UserParams } from "../http.js";
import { localDate } from "../time.js";

const Source = z.enum(["web", "ios", "api", "healthkit", "import"]).optional();

const ExerciseBody = z
  .object({
    started_at: Timestamp,
    tz: TimeZone.optional(),
    duration_s: z.number().int().positive().max(7 * 86400).optional(),
    duration_min: z.number().positive().max(7 * 1440).optional(),
    exercise_type_id: z.uuid().nullable().optional(),
    label: z.string().min(1).max(200).nullable().optional(),
    met: z.number().positive().max(30).nullable().optional().describe("override the type's MET"),
    energy_kcal: z.number().min(0).max(20000).nullable().optional(),
    energy_method: z.enum(["met_gross", "met_net", "device", "user"]).optional(),
    distance_m: z.number().min(0).nullable().optional(),
    avg_hr_bpm: z.number().int().min(20).max(250).nullable().optional(),
    details: z.record(z.string(), z.unknown()).nullable().optional(),
    source: Source,
    external_id: z.string().max(200).nullable().optional(),
  })
  .refine((b) => b.duration_s || b.duration_min, { message: "give duration_s or duration_min" })
  .refine((b) => b.exercise_type_id || b.label, { message: "give exercise_type_id or label" });
type ExerciseInput = z.infer<typeof ExerciseBody>;

const BodyBody = z.object({
  metric: z.enum(["weight_kg", "body_fat_pct", "waist_cm", "resting_hr_bpm", "sleep_h", "steps"]),
  value: z.number().min(0).max(1_000_000),
  measured_at: Timestamp,
  tz: TimeZone.optional(),
  source: Source,
  external_id: z.string().max(200).nullable().optional(),
});
type BodyInput = z.infer<typeof BodyBody>;

/** Most recent weight at or before `at` (kg), or null. */
export async function bodyMassAt(db: Database, userId: string, at: Date): Promise<number | null> {
  const r = await db
    .selectFrom("body_measurement")
    .select("value")
    .where("user_id", "=", userId)
    .where("metric", "=", "weight_kg")
    .where("deleted_at", "is", null)
    .where("measured_at", "<=", at)
    .orderBy("measured_at", "desc")
    .limit(1)
    .executeTakeFirst();
  if (r) return num(r.value);
  // Fall back to the first weight after `at` (e.g. logging exercise before the first weigh-in).
  const after = await db
    .selectFrom("body_measurement")
    .select("value")
    .where("user_id", "=", userId)
    .where("metric", "=", "weight_kg")
    .where("deleted_at", "is", null)
    .orderBy("measured_at")
    .limit(1)
    .executeTakeFirst();
  return num(after?.value);
}

async function buildExerciseRow(db: Database, ctx: AuthContext, owner: UserRow, b: ExerciseInput, index?: number) {
  const where = index == null ? "" : ` (item ${index})`;
  const at = new Date(b.started_at);
  const tz = b.tz ?? owner.timezone;
  const duration = b.duration_s ?? Math.round(b.duration_min! * 60);
  let type: { id: string; met: string | null; name: string } | undefined;
  if (b.exercise_type_id) {
    type = await db
      .selectFrom("exercise_type")
      .select(["id", "met", "name"])
      .where("id", "=", b.exercise_type_id)
      .where((eb) => eb.or([eb("owner_id", "is", null), eb("owner_id", "=", owner.id)]))
      .executeTakeFirst();
    if (!type) throw unprocessable("unknown_exercise_type", `Exercise type not found${where}`, { item: index });
  }
  const source = entrySource(ctx, b.source);
  let energy: number | null = null;
  let method = b.energy_method;
  let metUsed: number | null = null;
  let mass: number | null = null;
  if (b.energy_kcal != null) {
    energy = b.energy_kcal;
    method ??= source === "healthkit" ? "device" : "user";
  } else {
    metUsed = b.met ?? num(type?.met);
    if (metUsed == null) throw unprocessable("needs_met", `No MET value: pick a Compendium activity, give met, or give energy_kcal${where}`, { item: index });
    mass = await bodyMassAt(db, owner.id, at);
    if (mass == null) throw unprocessable("needs_body_mass", `Log a weight first (body metric weight_kg) or give energy_kcal${where}`, { item: index });
    method = method === "met_net" ? "met_net" : "met_gross";
    energy = metEnergy(metUsed, mass, duration, method);
  }
  return {
    user_id: owner.id,
    started_at: at,
    local_date: localDate(at, tz),
    tz,
    duration_s: duration,
    exercise_type_id: type?.id ?? null,
    label: b.label ?? null,
    met_used: metUsed == null ? null : String(metUsed),
    body_mass_kg_used: mass == null ? null : String(mass),
    energy_kcal: energy == null ? null : String(round(energy, 2)),
    energy_method: method!,
    distance_m: b.distance_m == null ? null : String(b.distance_m),
    avg_hr_bpm: b.avg_hr_bpm ?? null,
    details: b.details == null ? null : JSON.stringify(b.details),
    source,
    external_id: b.external_id ?? null,
    created_by: ctx.user.id,
  };
}

function exerciseQuery(db: Database, userId: string) {
  return db
    .selectFrom("exercise_log as e")
    .leftJoin("exercise_type as t", "t.id", "e.exercise_type_id")
    .select([
      "e.id",
      "e.started_at",
      "e.local_date",
      "e.tz",
      "e.duration_s",
      "e.exercise_type_id",
      "t.name as type_name",
      "t.code as type_code",
      "e.label",
      "e.met_used",
      "e.body_mass_kg_used",
      "e.energy_kcal",
      "e.energy_method",
      "e.distance_m",
      "e.avg_hr_bpm",
      "e.details",
      "e.source",
      "e.external_id",
      "e.created_at",
      "e.updated_at",
    ])
    .where("e.user_id", "=", userId)
    .where("e.deleted_at", "is", null);
}

type ExerciseRow = Awaited<ReturnType<ReturnType<typeof exerciseQuery>["executeTakeFirstOrThrow"]>>;

export function presentExercise(r: ExerciseRow) {
  return {
    ...r,
    name: r.label ?? r.type_name,
    met_used: num(r.met_used),
    body_mass_kg_used: num(r.body_mass_kg_used),
    energy_kcal: num(r.energy_kcal),
    distance_m: num(r.distance_m),
  };
}

export async function listExercise(db: Database, userId: string, from: string, to: string) {
  const rows = await exerciseQuery(db, userId).where("e.local_date", ">=", from).where("e.local_date", "<=", to).orderBy("e.started_at").execute();
  return rows.map(presentExercise);
}

export const exerciseRoutes: FastifyPluginAsyncZod = async (app) => {
  const { db } = app.deps;

  // ---- catalogue ---------------------------------------------------------------------
  app.get(
    "/exercise-types",
    { schema: { tags: ["exercise"], querystring: z.object({ q: z.string().max(200).optional(), limit: z.coerce.number().int().min(1).max(100).default(20) }) } },
    async (req) => {
      const ctx = requireAuth(req);
      const q = req.query.q?.trim();
      const words = (q ?? "").toLowerCase().split(/[^a-z0-9]+/).filter(Boolean).slice(0, 8);
      const tsq = words.map((w) => `${w}:*`).join(" & ");
      const rows = await sql<{ id: string; code: string | null; major_heading: string | null; name: string; met: string | null; own: boolean }>`
        SELECT id, code, major_heading, name, met, owner_id IS NOT NULL AS own
        FROM exercise_type
        WHERE is_current AND (owner_id IS NULL OR owner_id = ${ctx.user.id})
          AND (${tsq} = '' OR search_tsv @@ to_tsquery('english', ${tsq}) OR name % ${q ?? ""})
        ORDER BY (owner_id IS NOT NULL) DESC,
                 CASE WHEN ${tsq} = '' THEN 0 ELSE ts_rank(search_tsv, to_tsquery('english', ${tsq})) + similarity(name, ${q ?? ""}) END DESC,
                 length(name)
        LIMIT ${req.query.limit}
      `.execute(db);
      return { items: rows.rows.map((r) => ({ ...r, met: num(r.met) })) };
    },
  );

  app.post(
    "/users/:u/exercise-types",
    { schema: { tags: ["exercise"], params: UserParams, body: z.object({ name: z.string().min(1).max(200), major_heading: z.string().max(100).nullable().optional(), met: z.number().positive().max(30).nullable().optional() }) } },
    async (req, reply) => {
      const { owner } = await ownerFor(db, req, req.params.u, "exercise", "write");
      const row = await db
        .insertInto("exercise_type")
        .values({ source_id: "user", name: req.body.name, major_heading: req.body.major_heading ?? null, met: req.body.met == null ? null : String(req.body.met), owner_id: owner.id })
        .returning(["id", "name", "major_heading", "met"])
        .executeTakeFirstOrThrow();
      await auditWrite(db, req, owner.id, "exercise_type.create", row.id);
      return reply.status(201).send({ ...row, met: num(row.met) });
    },
  );

  // ---- logs -------------------------------------------------------------------------
  app.get("/users/:u/exercise", { schema: { tags: ["exercise"], params: UserParams, querystring: DateRange } }, async (req) => {
    const { owner } = await ownerFor(db, req, req.params.u, "exercise", "read");
    const { from, to } = rangeOrDefault(req.query, localDate(new Date(), owner.timezone), 7, 400);
    return { from, to, sessions: await listExercise(db, owner.id, from, to) };
  });

  app.post("/users/:u/exercise", { schema: { tags: ["exercise"], params: UserParams, body: ExerciseBody } }, async (req, reply) => {
    const { ctx, owner } = await ownerFor(db, req, req.params.u, "exercise", "write");
    const row = await buildExerciseRow(db, ctx, owner, req.body);
    const ins = await db.insertInto("exercise_log").values(row).returning("id").executeTakeFirstOrThrow();
    await auditWrite(db, req, owner.id, "exercise.create", ins.id);
    return reply.status(201).send(presentExercise(await exerciseQuery(db, owner.id).where("e.id", "=", ins.id).executeTakeFirstOrThrow()));
  });

  app.post(
    "/users/:u/exercise::batch",
    {
      schema: {
        tags: ["exercise"],
        description: "Idempotent import keyed by (source, external_id); existing rows are updated.",
        params: UserParams,
        body: z.object({ items: z.array(ExerciseBody).min(1).max(1000) }),
      },
    },
    async (req) => {
      const { ctx, owner } = await ownerFor(db, req, req.params.u, "exercise", "write");
      const rows = [];
      for (const [i, b] of req.body.items.entries()) {
        if (!b.external_id) throw badRequest(`Item ${i}: external_id is required for batch import`);
        rows.push(await buildExerciseRow(db, ctx, owner, b, i));
      }
      const res = await db
        .insertInto("exercise_log")
        .values(rows)
        .onConflict((oc) =>
          oc.columns(["user_id", "source", "external_id"]).doUpdateSet((eb) => ({
            started_at: eb.ref("excluded.started_at"),
            local_date: eb.ref("excluded.local_date"),
            tz: eb.ref("excluded.tz"),
            duration_s: eb.ref("excluded.duration_s"),
            exercise_type_id: eb.ref("excluded.exercise_type_id"),
            label: eb.ref("excluded.label"),
            met_used: eb.ref("excluded.met_used"),
            body_mass_kg_used: eb.ref("excluded.body_mass_kg_used"),
            energy_kcal: eb.ref("excluded.energy_kcal"),
            energy_method: eb.ref("excluded.energy_method"),
            distance_m: eb.ref("excluded.distance_m"),
            avg_hr_bpm: eb.ref("excluded.avg_hr_bpm"),
            details: eb.ref("excluded.details"),
            deleted_at: null,
            updated_at: new Date(),
          })),
        )
        .returning(["id", "external_id", sql<boolean>`(xmax = 0)`.as("inserted")])
        .execute();
      await auditWrite(db, req, owner.id, "exercise.batch", undefined, { count: res.length });
      return { inserted: res.filter((r) => r.inserted).length, updated: res.filter((r) => !r.inserted).length, ids: res.map((r) => ({ id: r.id, external_id: r.external_id })) };
    },
  );

  app.get("/users/:u/exercise/:id", { schema: { tags: ["exercise"], params: UserIdParams } }, async (req) => {
    const { owner } = await ownerFor(db, req, req.params.u, "exercise", "read");
    const r = await exerciseQuery(db, owner.id).where("e.id", "=", req.params.id).executeTakeFirst();
    if (!r) throw notFound("Exercise");
    return presentExercise(r);
  });

  app.patch(
    "/users/:u/exercise/:id",
    { schema: { tags: ["exercise"], params: UserIdParams, body: z.record(z.string(), z.unknown()) } },
    async (req) => {
      const { ctx, owner } = await ownerFor(db, req, req.params.u, "exercise", "write");
      const cur = await exerciseQuery(db, owner.id).where("e.id", "=", req.params.id).executeTakeFirst();
      if (!cur) throw notFound("Exercise");
      // Re-validate the merged record so energy is recomputed consistently.
      const merged = ExerciseBody.safeParse({
        started_at: cur.started_at.toISOString(),
        tz: cur.tz,
        duration_s: cur.duration_s,
        exercise_type_id: cur.exercise_type_id,
        label: cur.label,
        distance_m: num(cur.distance_m),
        avg_hr_bpm: cur.avg_hr_bpm,
        details: cur.details as Record<string, unknown> | null,
        external_id: cur.external_id,
        ...(cur.energy_method === "device" || cur.energy_method === "user" ? { energy_kcal: num(cur.energy_kcal), energy_method: cur.energy_method } : { met: num(cur.met_used), energy_method: cur.energy_method }),
        ...("duration_min" in req.body ? { duration_s: undefined } : {}),
        ...req.body,
      });
      if (!merged.success) throw badRequest("Invalid update", { errors: merged.error.issues.map((i) => ({ path: i.path.join("."), message: i.message })) });
      const row = await buildExerciseRow(db, ctx, owner, merged.data);
      const { user_id: _u, created_by: _c, source: _s, ...set } = row;
      await db.updateTable("exercise_log").set({ ...set, updated_at: new Date() }).where("id", "=", cur.id).execute();
      await auditWrite(db, req, owner.id, "exercise.update", cur.id);
      return presentExercise(await exerciseQuery(db, owner.id).where("e.id", "=", cur.id).executeTakeFirstOrThrow());
    },
  );

  app.delete("/users/:u/exercise/:id", { schema: { tags: ["exercise"], params: UserIdParams } }, async (req, reply) => {
    const { owner } = await ownerFor(db, req, req.params.u, "exercise", "write");
    const r = await db.updateTable("exercise_log").set({ deleted_at: new Date() }).where("id", "=", req.params.id).where("user_id", "=", owner.id).where("deleted_at", "is", null).executeTakeFirst();
    if (Number(r.numUpdatedRows) === 0) throw notFound("Exercise");
    await auditWrite(db, req, owner.id, "exercise.delete", req.params.id);
    return reply.status(204).send();
  });

  // ---- body measurements -----------------------------------------------------------------
  const bodyRow = (ctx: AuthContext, owner: UserRow, b: BodyInput) => {
    const at = new Date(b.measured_at);
    const tz = b.tz ?? owner.timezone;
    return {
      user_id: owner.id,
      measured_at: at,
      local_date: localDate(at, tz),
      tz,
      metric: b.metric,
      value: String(b.value),
      source: entrySource(ctx, b.source),
      external_id: b.external_id ?? null,
      created_by: ctx.user.id,
    };
  };
  const bodyCols = ["id", "measured_at", "local_date", "tz", "metric", "value", "source", "external_id", "created_at"] as const;

  app.get(
    "/users/:u/body",
    { schema: { tags: ["body"], params: UserParams, querystring: DateRange.extend({ metric: BodyBody.shape.metric.optional() }) } },
    async (req) => {
      const { owner } = await ownerFor(db, req, req.params.u, "body", "read");
      const { from, to } = rangeOrDefault(req.query, localDate(new Date(), owner.timezone), 90, 3700);
      let q = db.selectFrom("body_measurement").select(bodyCols).where("user_id", "=", owner.id).where("deleted_at", "is", null).where("local_date", ">=", from).where("local_date", "<=", to).orderBy("measured_at");
      if (req.query.metric) q = q.where("metric", "=", req.query.metric);
      const rows = await q.execute();
      return { from, to, measurements: rows.map((r) => ({ ...r, value: num(r.value) })) };
    },
  );

  app.post("/users/:u/body", { schema: { tags: ["body"], params: UserParams, body: BodyBody } }, async (req, reply) => {
    const { ctx, owner } = await ownerFor(db, req, req.params.u, "body", "write");
    const row = await db.insertInto("body_measurement").values(bodyRow(ctx, owner, req.body)).returning(bodyCols).executeTakeFirstOrThrow();
    await auditWrite(db, req, owner.id, "body.create", row.id);
    return reply.status(201).send({ ...row, value: num(row.value) });
  });

  app.post(
    "/users/:u/body::batch",
    { schema: { tags: ["body"], params: UserParams, body: z.object({ items: z.array(BodyBody).min(1).max(5000) }) } },
    async (req) => {
      const { ctx, owner } = await ownerFor(db, req, req.params.u, "body", "write");
      req.body.items.forEach((b, i) => {
        if (!b.external_id) throw badRequest(`Item ${i}: external_id is required for batch import`);
      });
      const res = await db
        .insertInto("body_measurement")
        .values(req.body.items.map((b) => bodyRow(ctx, owner, b)))
        .onConflict((oc) =>
          oc.columns(["user_id", "metric", "source", "external_id"]).doUpdateSet((eb) => ({
            measured_at: eb.ref("excluded.measured_at"),
            local_date: eb.ref("excluded.local_date"),
            tz: eb.ref("excluded.tz"),
            value: eb.ref("excluded.value"),
            deleted_at: null,
          })),
        )
        .returning(["id", sql<boolean>`(xmax = 0)`.as("inserted")])
        .execute();
      await auditWrite(db, req, owner.id, "body.batch", undefined, { count: res.length });
      return { inserted: res.filter((r) => r.inserted).length, updated: res.filter((r) => !r.inserted).length };
    },
  );

  app.delete("/users/:u/body/:id", { schema: { tags: ["body"], params: UserIdParams } }, async (req, reply) => {
    const { owner } = await ownerFor(db, req, req.params.u, "body", "write");
    const r = await db.updateTable("body_measurement").set({ deleted_at: new Date() }).where("id", "=", req.params.id).where("user_id", "=", owner.id).where("deleted_at", "is", null).executeTakeFirst();
    if (Number(r.numUpdatedRows) === 0) throw notFound("Measurement");
    await auditWrite(db, req, owner.id, "body.delete", req.params.id);
    return reply.status(204).send();
  });
};
