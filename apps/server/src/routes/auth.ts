import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { z } from "zod";
import { newSecret, requireAuth, RESOURCES, resolveUser, SESSION_COOKIE, sha256, verifyPassword, type Level, type Resource } from "../auth.js";
import { audit } from "../audit.js";
import { num } from "../db.js";
import { badRequest, forbidden, notFound, unauthorized } from "../errors.js";
import { LocalDate, ownerFor, ownerOnly, TimeZone, UserParams } from "../http.js";
import { createToken, createUser, setGrants, setPassword } from "../services/users.js";

const ResourceEnum = z.enum(RESOURCES);
const LevelEnum = z.enum(["read", "write"]);

export const authRoutes: FastifyPluginAsyncZod = async (app) => {
  const { db, config } = app.deps;

  // ---- sessions ----------------------------------------------------------------
  app.post(
    "/auth/login",
    {
      schema: { tags: ["auth"], body: z.object({ handle: z.string().min(1).max(64), password: z.string().min(1).max(1024) }) },
      config: { rateLimit: { max: 20, timeWindow: "15 minutes", keyGenerator: (req) => `login:${req.ip}` } },
    },
    async (req, reply) => {
      const handle = req.body.handle.replace(/^@/, "").toLowerCase();
      const row = await db
        .selectFrom("app_user")
        .innerJoin("credential_password", "credential_password.user_id", "app_user.id")
        .select(["app_user.id", "credential_password.hash", "app_user.kind"])
        .where("app_user.handle", "=", handle)
        .where("app_user.disabled_at", "is", null)
        .executeTakeFirst();
      // Verify against a dummy hash when the user is missing, to keep timing similar.
      const ok = row ? await verifyPassword(row.hash, req.body.password) : (await verifyPassword(DUMMY_HASH, req.body.password), false);
      if (!row || !ok || row.kind !== "human") throw unauthorized("Wrong handle or password");
      const secret = newSecret();
      const csrf = newSecret();
      const expires = new Date(Date.now() + config.sessionTtlDays * 86400_000);
      await db.insertInto("user_session").values({ user_id: row.id, token_hash: sha256(secret), csrf_token: csrf, expires_at: expires }).execute();
      reply.setCookie(SESSION_COOKIE, secret, {
        httpOnly: true,
        secure: config.cookieSecure,
        sameSite: "lax",
        path: "/",
        expires,
      });
      const user = await db.selectFrom("app_user").select(["id", "handle", "display_name", "kind", "timezone", "is_admin"]).where("id", "=", row.id).executeTakeFirstOrThrow();
      return { user, csrf_token: csrf, expires_at: expires.toISOString() };
    },
  );

  app.post("/auth/logout", { schema: { tags: ["auth"] } }, async (req, reply) => {
    const ctx = requireAuth(req);
    if (ctx.sessionId) await db.deleteFrom("user_session").where("id", "=", ctx.sessionId).execute();
    reply.clearCookie(SESSION_COOKIE, { path: "/" });
    return reply.status(204).send();
  });

  app.put(
    "/auth/password",
    { schema: { tags: ["auth"], body: z.object({ current_password: z.string().max(1024).optional(), new_password: z.string().min(10).max(1024) }) } },
    async (req, reply) => {
      const ctx = requireAuth(req);
      if (ctx.via !== "session") throw forbidden("Change your password from a browser session");
      const cur = await db.selectFrom("credential_password").select("hash").where("user_id", "=", ctx.user.id).executeTakeFirst();
      if (cur && !(await verifyPassword(cur.hash, req.body.current_password ?? ""))) throw unauthorized("Current password is wrong");
      await setPassword(db, ctx.user.id, req.body.new_password);
      await db.deleteFrom("user_session").where("user_id", "=", ctx.user.id).where("id", "!=", ctx.sessionId!).execute();
      return reply.status(204).send();
    },
  );

  // ---- users -------------------------------------------------------------------
  app.get("/users/me", { schema: { tags: ["users"] } }, async (req) => {
    const ctx = requireAuth(req);
    return {
      user: ctx.user,
      via: ctx.via,
      scopes: [...ctx.scopes].sort(),
      csrf_token: ctx.csrfToken,
      accessible: await accessibleOwners(ctx.user.id),
    };
  });

  app.patch(
    "/users/me",
    { schema: { tags: ["users"], body: z.object({ display_name: z.string().min(1).max(100).optional(), timezone: TimeZone.optional() }) } },
    async (req) => {
      const ctx = requireAuth(req);
      if (!ctx.scopes.has("profile:write")) throw forbidden("Requires profile:write");
      const patch = { ...(req.body.display_name ? { display_name: req.body.display_name } : {}), ...(req.body.timezone ? { timezone: req.body.timezone } : {}) };
      if (Object.keys(patch).length === 0) throw badRequest("Nothing to update");
      return db.updateTable("app_user").set(patch).where("id", "=", ctx.user.id).returning(["id", "handle", "display_name", "kind", "timezone", "is_admin"]).executeTakeFirstOrThrow();
    },
  );

  app.post(
    "/users",
    {
      schema: {
        tags: ["users"],
        body: z.object({
          handle: z.string().min(2).max(33),
          display_name: z.string().min(1).max(100).optional(),
          kind: z.enum(["human", "agent"]).default("human"),
          timezone: TimeZone.default("UTC"),
          is_admin: z.boolean().default(false),
          password: z.string().min(10).max(1024).optional(),
        }),
      },
    },
    async (req, reply) => {
      const ctx = requireAuth(req);
      if (!ctx.user.is_admin || ctx.via !== "session") throw forbidden("Admin session required");
      const user = await createUser(db, req.body);
      await audit(db, req, { ownerId: user.id, action: "user.create", target: `@${user.handle}` });
      return reply.status(201).send(user);
    },
  );

  app.get("/users/me/accessible", { schema: { tags: ["users"] } }, async (req) => {
    const ctx = requireAuth(req);
    return { owners: await accessibleOwners(ctx.user.id) };
  });

  async function accessibleOwners(userId: string) {
    const rows = await db
      .selectFrom("access_grant")
      .innerJoin("app_user", "app_user.id", "access_grant.owner_id")
      .select(["app_user.id", "app_user.handle", "app_user.display_name", "access_grant.resource", "access_grant.level", "access_grant.expires_at"])
      .where("access_grant.grantee_id", "=", userId)
      .where((eb) => eb.or([eb("access_grant.expires_at", "is", null), eb("access_grant.expires_at", ">", new Date())]))
      .orderBy("app_user.handle")
      .execute();
    const byOwner = new Map<string, { id: string; handle: string; display_name: string; resources: Record<string, Level> }>();
    for (const r of rows) {
      const o = byOwner.get(r.id) ?? { id: r.id, handle: r.handle, display_name: r.display_name, resources: {} };
      o.resources[r.resource] = r.level;
      byOwner.set(r.id, o);
    }
    return [...byOwner.values()];
  }

  // ---- profile -----------------------------------------------------------------
  const ProfileBody = z.object({
    sex_for_bmr: z.enum(["male", "female"]).nullable().optional(),
    birth_date: LocalDate.nullable().optional(),
    height_cm: z.number().positive().max(300).nullable().optional(),
    activity_level: z.enum(["sedentary", "light", "moderate", "active", "very_active"]).nullable().optional(),
  });

  app.get("/users/:u/profile", { schema: { tags: ["users"], params: UserParams } }, async (req) => {
    const { owner } = await ownerFor(db, req, req.params.u, "profile", "read");
    const p = await db.selectFrom("user_profile").selectAll().where("user_id", "=", owner.id).executeTakeFirst();
    return {
      user: { id: owner.id, handle: owner.handle, display_name: owner.display_name, timezone: owner.timezone },
      sex_for_bmr: p?.sex_for_bmr ?? null,
      birth_date: p?.birth_date ?? null,
      height_cm: num(p?.height_cm),
      activity_level: p?.activity_level ?? null,
      updated_at: p?.updated_at ?? null,
    };
  });

  app.put("/users/:u/profile", { schema: { tags: ["users"], params: UserParams, body: ProfileBody } }, async (req) => {
    const { owner } = await ownerFor(db, req, req.params.u, "profile", "write");
    const v = {
      sex_for_bmr: req.body.sex_for_bmr ?? null,
      birth_date: req.body.birth_date ?? null,
      height_cm: req.body.height_cm == null ? null : String(req.body.height_cm),
      activity_level: req.body.activity_level ?? null,
      updated_at: new Date(),
    };
    await db.insertInto("user_profile").values({ user_id: owner.id, ...v }).onConflict((oc) => oc.column("user_id").doUpdateSet(v)).execute();
    if (owner.id !== req.auth!.user.id) await audit(db, req, { ownerId: owner.id, action: "profile.update" });
    return { ...v, height_cm: req.body.height_cm ?? null };
  });

  // ---- tokens ------------------------------------------------------------------
  app.get("/tokens", { schema: { tags: ["tokens"] } }, async (req) => {
    const ctx = requireAuth(req);
    const rows = await db
      .selectFrom("api_token")
      .select(["id", "name", "scopes", "oauth_client", "expires_at", "last_used_at", "revoked_at", "created_at"])
      .where("user_id", "=", ctx.user.id)
      .orderBy("created_at", "desc")
      .execute();
    return { tokens: rows };
  });

  app.post(
    "/tokens",
    {
      schema: {
        tags: ["tokens"],
        body: z.object({
          name: z.string().min(1).max(100),
          scopes: z.array(z.string()).min(1),
          expires_in_days: z.number().int().min(1).max(365).nullable().default(90),
          user: z.string().optional().describe("admin only: mint a token for an agent user (e.g. @claude)"),
        }),
      },
    },
    async (req, reply) => {
      const ctx = requireAuth(req);
      let userId = ctx.user.id;
      if (req.body.user) {
        const target = await resolveUser(db, ctx, req.body.user);
        if (target.id !== ctx.user.id) {
          if (!ctx.user.is_admin || ctx.via !== "session" || target.kind !== "agent") throw forbidden("Only an admin session can mint tokens for agent users");
          userId = target.id;
        }
      } else {
        // A token can't carry scopes its creator's credential lacks.
        const missing = req.body.scopes.filter((s) => !ctx.scopes.has(s));
        if (missing.length) throw forbidden(`Your credential lacks: ${missing.join(", ")}`);
      }
      const expires = req.body.expires_in_days == null ? null : new Date(Date.now() + req.body.expires_in_days * 86400_000);
      const t = await createToken(db, userId, { name: req.body.name, scopes: req.body.scopes, expires_at: expires });
      await audit(db, req, { ownerId: userId, action: "token.create", target: t.id, detail: { name: t.name, scopes: t.scopes } });
      return reply.status(201).send({ ...t, secret_shown_once: true });
    },
  );

  app.delete("/tokens/:id", { schema: { tags: ["tokens"], params: z.object({ id: z.uuid() }) } }, async (req, reply) => {
    const ctx = requireAuth(req);
    const tok = await db.selectFrom("api_token").innerJoin("app_user", "app_user.id", "api_token.user_id").select(["api_token.id", "api_token.user_id", "app_user.kind"]).where("api_token.id", "=", req.params.id).executeTakeFirst();
    if (!tok) throw notFound("Token");
    const mine = tok.user_id === ctx.user.id;
    if (!mine && !(ctx.user.is_admin && ctx.via === "session" && tok.kind === "agent")) throw notFound("Token");
    await db.updateTable("api_token").set({ revoked_at: new Date() }).where("id", "=", tok.id).where("revoked_at", "is", null).execute();
    await audit(db, req, { ownerId: tok.user_id, action: "token.revoke", target: tok.id });
    return reply.status(204).send();
  });

  // ---- grants ------------------------------------------------------------------
  app.get("/users/:u/grants", { schema: { tags: ["grants"], params: UserParams } }, async (req) => {
    const { owner } = await ownerOnly(db, req, req.params.u);
    const rows = await db
      .selectFrom("access_grant")
      .innerJoin("app_user", "app_user.id", "access_grant.grantee_id")
      .select(["app_user.id as grantee_id", "app_user.handle", "app_user.kind", "access_grant.resource", "access_grant.level", "access_grant.expires_at", "access_grant.created_at"])
      .where("access_grant.owner_id", "=", owner.id)
      .orderBy("app_user.handle")
      .execute();
    const out = new Map<string, { grantee: { id: string; handle: string; kind: string }; resources: Record<string, Level>; expires_at: Date | null }>();
    for (const r of rows) {
      const g = out.get(r.grantee_id) ?? { grantee: { id: r.grantee_id, handle: r.handle, kind: r.kind }, resources: {}, expires_at: r.expires_at };
      g.resources[r.resource] = r.level;
      out.set(r.grantee_id, g);
    }
    return { grants: [...out.values()] };
  });

  app.put(
    "/users/:u/grants/:grantee",
    {
      schema: {
        tags: ["grants"],
        params: UserParams.extend({ grantee: z.string().min(1).max(64) }),
        body: z.object({ resources: z.partialRecord(ResourceEnum, LevelEnum.nullable()), expires_at: z.iso.datetime({ offset: true }).nullable().default(null) }),
      },
    },
    async (req) => {
      const { ctx, owner } = await ownerOnly(db, req, req.params.u);
      if (ctx.via === "token" && !ctx.scopes.has("profile:write")) throw forbidden("Requires profile:write");
      const grantee = await resolveUser(db, ctx, req.params.grantee);
      await setGrants(db, owner.id, grantee.id, req.body.resources as Partial<Record<Resource, Level | null>>, req.body.expires_at ? new Date(req.body.expires_at) : null, ctx.user.id);
      await audit(db, req, { ownerId: owner.id, action: "grant.set", target: `@${grantee.handle}`, detail: req.body });
      return { grantee: { id: grantee.id, handle: grantee.handle }, resources: Object.fromEntries(Object.entries(req.body.resources).filter(([, l]) => l)), expires_at: req.body.expires_at };
    },
  );

  app.delete(
    "/users/:u/grants/:grantee",
    { schema: { tags: ["grants"], params: UserParams.extend({ grantee: z.string().min(1).max(64) }) } },
    async (req, reply) => {
      const { ctx, owner } = await ownerOnly(db, req, req.params.u);
      const grantee = await resolveUser(db, ctx, req.params.grantee);
      await db.deleteFrom("access_grant").where("owner_id", "=", owner.id).where("grantee_id", "=", grantee.id).execute();
      await audit(db, req, { ownerId: owner.id, action: "grant.revoke", target: `@${grantee.handle}` });
      return reply.status(204).send();
    },
  );

  // ---- audit (owner's view of who did what) ---------------------------------------
  app.get(
    "/users/:u/audit",
    { schema: { tags: ["grants"], params: UserParams, querystring: z.object({ limit: z.coerce.number().int().min(1).max(500).default(100), actor: z.string().optional() }) } },
    async (req) => {
      const { ctx, owner } = await ownerOnly(db, req, req.params.u);
      let q = db
        .selectFrom("audit_event")
        .leftJoin("app_user", "app_user.id", "audit_event.actor_id")
        .select(["audit_event.id", "audit_event.at", "app_user.handle as actor", "audit_event.action", "audit_event.target", "audit_event.detail"])
        .where("audit_event.owner_id", "=", owner.id)
        .orderBy("audit_event.at", "desc")
        .limit(req.query.limit);
      if (req.query.actor) q = q.where("audit_event.actor_id", "=", (await resolveUser(db, ctx, req.query.actor)).id);
      return { events: await q.execute() };
    },
  );
};

// argon2id hash of a random string; used to equalize login timing for unknown handles.
const DUMMY_HASH = "$argon2id$v=19$m=19456,t=2,p=1$c29tZXNhbHRzb21lc2FsdA$H0dG2t0Kjq2KLbQ+o8v0Qx7S8xq0JkR5f5mY2yKk7gU";
