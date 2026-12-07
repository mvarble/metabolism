import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { z } from "zod";
import { auditWrite } from "../audit.js";
import { badRequest, conflict, notFound, preconditionRequired } from "../errors.js";
import { ifMatch, ownerFor, setEtag, UserParams } from "../http.js";

export const goalRoutes: FastifyPluginAsyncZod = async (app) => {
  const { db } = app.deps;

  const select = (userId: string) =>
    db
      .selectFrom("goal_version")
      .leftJoin("app_user", "app_user.id", "goal_version.created_by")
      .select(["goal_version.version", "goal_version.body", "goal_version.change_note", "goal_version.created_at", "app_user.handle as created_by"])
      .where("goal_version.user_id", "=", userId);

  app.get("/users/:u/goals", { schema: { tags: ["goals"], params: UserParams } }, async (req, reply) => {
    const { owner } = await ownerFor(db, req, req.params.u, "goals", "read");
    const g = await select(owner.id).orderBy("version", "desc").limit(1).executeTakeFirst();
    setEtag(reply, g?.version ?? 0);
    return g ?? { version: 0, body: null, change_note: null, created_at: null, created_by: null };
  });

  app.get(
    "/users/:u/goals/versions",
    { schema: { tags: ["goals"], params: UserParams, querystring: z.object({ limit: z.coerce.number().int().min(1).max(500).default(50), before: z.coerce.number().int().optional() }) } },
    async (req) => {
      const { owner } = await ownerFor(db, req, req.params.u, "goals", "read");
      let q = select(owner.id).orderBy("version", "desc").limit(req.query.limit);
      if (req.query.before) q = q.where("goal_version.version", "<", req.query.before);
      const versions = await q.execute();
      const last = versions.at(-1);
      return { versions, next_before: versions.length === req.query.limit && last && last.version > 1 ? last.version : null };
    },
  );

  app.get(
    "/users/:u/goals/versions/:n",
    { schema: { tags: ["goals"], params: UserParams.extend({ n: z.coerce.number().int().min(1) }) } },
    async (req, reply) => {
      const { owner } = await ownerFor(db, req, req.params.u, "goals", "read");
      const g = await select(owner.id).where("goal_version.version", "=", req.params.n).executeTakeFirst();
      if (!g) throw notFound("Goal version");
      setEtag(reply, g.version);
      return g;
    },
  );

  app.put(
    "/users/:u/goals",
    {
      schema: {
        tags: ["goals"],
        description: 'Append a new goal version. Requires `If-Match: "<current version>"` (`"0"` for the first), or `base_version` in the body.',
        params: UserParams,
        body: z.object({
          body: z.string().min(1).max(20000),
          change_note: z.string().max(500).optional(),
          base_version: z.number().int().min(0).optional(),
        }),
      },
    },
    async (req, reply) => {
      const { ctx, owner } = await ownerFor(db, req, req.params.u, "goals", "write");
      const header = ifMatch(req);
      const base = header != null ? Number(header) : req.body.base_version;
      if (base == null) throw preconditionRequired('Send If-Match: "<current version>" (use "0" for the first version)');
      if (!Number.isInteger(base) || base < 0) throw badRequest("If-Match must be a version number");

      const created = await db.transaction().execute(async (trx) => {
        // Serialize writers for this user.
        await trx.selectFrom("app_user").select("id").where("id", "=", owner.id).forUpdate().execute();
        const cur = await trx.selectFrom("goal_version").select((eb) => eb.fn.max("version").as("v")).where("user_id", "=", owner.id).executeTakeFirst();
        const current = cur?.v ?? 0;
        if (current !== base) throw conflict("version_conflict", `Goals are at version ${current}, not ${base}`, { current_version: current });
        return trx
          .insertInto("goal_version")
          .values({ user_id: owner.id, version: current + 1, body: req.body.body, change_note: req.body.change_note ?? null, created_by: ctx.user.id })
          .returning(["version", "body", "change_note", "created_at"])
          .executeTakeFirstOrThrow();
      });
      await auditWrite(db, req, owner.id, "goals.update", `v${created.version}`);
      setEtag(reply, created.version);
      return reply.status(201).send({ ...created, created_by: ctx.user.handle });
    },
  );
};
