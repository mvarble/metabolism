import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { z } from "zod";
import { resolveUser } from "../auth.js";
import { auditWrite } from "../audit.js";
import type { Database } from "../db.js";
import { notFound, Problem, unprocessable } from "../errors.js";
import { LocalDate, ownerFor, ownerOnly, Timestamp, UserIdParams, UserParams } from "../http.js";

export const NOTE_KINDS = ["tip", "observation", "question", "journal"] as const;
export const AGENT_NOTES_PER_DAY = 10;

export const NoteBody = z.object({
  kind: z.enum(NOTE_KINDS),
  title: z.string().max(200).nullable().optional(),
  body: z.string().min(1).refine((s) => Buffer.byteLength(s) <= 8192, "body is limited to 8 KB"),
  goal_version: z.number().int().min(1).nullable().optional().describe("required for tips: the goal version the advice refers to"),
  period_start: LocalDate.nullable().optional(),
  period_end: LocalDate.nullable().optional(),
  refs: z.record(z.string(), z.unknown()).nullable().optional(),
});

const noteCols = ["note.id", "note.kind", "note.title", "note.body", "note.goal_version", "note.period_start", "note.period_end", "note.refs", "note.created_at", "note.acknowledged_at", "note.feedback"] as const;

export function notesQuery(db: Database, userId: string) {
  return db
    .selectFrom("note")
    .innerJoin("app_user", "app_user.id", "note.author_id")
    .select([...noteCols, "app_user.handle as author", "app_user.kind as author_kind"])
    .where("note.user_id", "=", userId);
}

export async function createNote(db: Database, ownerId: string, author: { id: string; kind: string }, b: z.infer<typeof NoteBody>) {
  if (b.kind === "tip" && b.goal_version == null) throw unprocessable("goal_version_required", "Tips must reference the goal_version they address");
  if (b.period_start && b.period_end && b.period_end < b.period_start) throw unprocessable("invalid_period", "period_end is before period_start");
  if (b.goal_version != null) {
    const g = await db.selectFrom("goal_version").select("version").where("user_id", "=", ownerId).where("version", "=", b.goal_version).executeTakeFirst();
    if (!g) throw unprocessable("unknown_goal_version", `Goal version ${b.goal_version} doesn't exist`);
  }
  if (author.kind === "agent") {
    const r = await db
      .selectFrom("note")
      .select((eb) => eb.fn.countAll<string>().as("n"))
      .where("author_id", "=", author.id)
      .where("user_id", "=", ownerId)
      .where("created_at", ">", new Date(Date.now() - 86400_000))
      .executeTakeFirstOrThrow();
    if (Number(r.n) >= AGENT_NOTES_PER_DAY) throw new Problem(429, "note_quota", "Too many notes", `Agents may write at most ${AGENT_NOTES_PER_DAY} notes per day for a user`);
  }
  const row = await db
    .insertInto("note")
    .values({
      user_id: ownerId,
      author_id: author.id,
      kind: b.kind,
      title: b.title ?? null,
      body: b.body,
      goal_version: b.goal_version ?? null,
      period_start: b.period_start ?? null,
      period_end: b.period_end ?? null,
      refs: b.refs == null ? null : JSON.stringify(b.refs),
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  return notesQuery(db, ownerId).where("note.id", "=", row.id).executeTakeFirstOrThrow();
}

export const noteRoutes: FastifyPluginAsyncZod = async (app) => {
  const { db } = app.deps;

  app.get(
    "/users/:u/notes",
    {
      schema: {
        tags: ["notes"],
        params: UserParams,
        querystring: z.object({
          kind: z.enum(NOTE_KINDS).optional(),
          author: z.string().max(64).optional(),
          since: Timestamp.optional(),
          limit: z.coerce.number().int().min(1).max(500).default(50),
        }),
      },
    },
    async (req) => {
      const { ctx, owner } = await ownerFor(db, req, req.params.u, "notes", "read");
      let q = notesQuery(db, owner.id).orderBy("note.created_at", "desc").limit(req.query.limit);
      if (req.query.kind) q = q.where("note.kind", "=", req.query.kind);
      if (req.query.since) q = q.where("note.created_at", ">", new Date(req.query.since));
      if (req.query.author) q = q.where("note.author_id", "=", (await resolveUser(db, ctx, req.query.author)).id);
      return { notes: await q.execute() };
    },
  );

  app.post("/users/:u/notes", { schema: { tags: ["notes"], params: UserParams, body: NoteBody } }, async (req, reply) => {
    const { ctx, owner } = await ownerFor(db, req, req.params.u, "notes", "write");
    const note = await createNote(db, owner.id, ctx.user, req.body);
    await auditWrite(db, req, owner.id, "note.create", note.id, { kind: note.kind });
    return reply.status(201).send(note);
  });

  app.patch(
    "/users/:u/notes/:id",
    { schema: { tags: ["notes"], params: UserIdParams, body: z.object({ acknowledged: z.boolean().optional(), feedback: z.union([z.literal(-1), z.literal(0), z.literal(1)]).nullable().optional() }) } },
    async (req) => {
      const { owner } = await ownerOnly(db, req, req.params.u);
      const set: { acknowledged_at?: Date | null; feedback?: number | null } = {};
      if (req.body.acknowledged !== undefined) set.acknowledged_at = req.body.acknowledged ? new Date() : null;
      if (req.body.feedback !== undefined) set.feedback = req.body.feedback;
      if (Object.keys(set).length) {
        const r = await db.updateTable("note").set(set).where("id", "=", req.params.id).where("user_id", "=", owner.id).executeTakeFirst();
        if (Number(r.numUpdatedRows) === 0) throw notFound("Note");
      }
      const n = await notesQuery(db, owner.id).where("note.id", "=", req.params.id).executeTakeFirst();
      if (!n) throw notFound("Note");
      return n;
    },
  );

  app.delete("/users/:u/notes/:id", { schema: { tags: ["notes"], params: UserIdParams } }, async (req, reply) => {
    const { owner } = await ownerOnly(db, req, req.params.u);
    const r = await db.deleteFrom("note").where("id", "=", req.params.id).where("user_id", "=", owner.id).executeTakeFirst();
    if (Number(r.numDeletedRows) === 0) throw notFound("Note");
    return reply.status(204).send();
  });
};
