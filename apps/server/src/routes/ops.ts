import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { z } from "zod";
import { requireAuth } from "../auth.js";
import { sql } from "../db.js";
import { forbidden } from "../errors.js";

export const opsRoutes: FastifyPluginAsyncZod = async (app) => {
  const { db } = app.deps;

  app.get("/healthz", { schema: { hide: true } }, async () => ({ ok: true }));

  app.get("/readyz", { schema: { hide: true } }, async (_req, reply) => {
    try {
      await sql`SELECT 1`.execute(db);
      const r = await sql<{ n: number }>`SELECT count(*)::int AS n FROM dataset_release`.execute(db);
      return { ok: true, dataset_releases: r.rows[0]?.n ?? 0 };
    } catch (err) {
      return reply.status(503).send({ ok: false, error: (err as Error).message });
    }
  });

  /**
   * Full export of everything the caller owns (SPEC §13). Owner only, from a session
   * or a token holding every read scope.
   */
  app.get(
    "/v1/export",
    { schema: { tags: ["ops"], querystring: z.object({ format: z.enum(["json", "csv"]).default("json") }) } },
    async (req, reply) => {
      const ctx = requireAuth(req);
      const needed = ["profile", "goals", "meals", "exercise", "body", "notes", "foods"].map((r) => `${r}:read`);
      if (ctx.via === "token" && !needed.every((s) => ctx.scopes.has(s) || ctx.scopes.has(s.replace(":read", ":write")))) {
        throw forbidden("Export needs a session or a token with read scope on every resource");
      }
      const uid = ctx.user.id;
      const stamp = new Date().toISOString().slice(0, 10);
      if (req.query.format === "csv") {
        const rows = await sql<Record<string, unknown>>`
          SELECT m.local_date, to_char(m.occurred_at AT TIME ZONE m.tz, 'HH24:MI') AS local_time, m.tz, m.slot, f.name AS food, f.brand,
                 mi.entered_amount, mi.entered_unit, mi.mass_g, mi.volume_ml, mi.energy_kcal, mi.protein_g, mi.fat_g, mi.carb_g, mi.fiber_g, mi.alcohol_g,
                 m.note, m.id AS meal_id, f.id AS food_id
          FROM meal m JOIN meal_item mi ON mi.meal_id = m.id JOIN food f ON f.id = mi.food_id
          WHERE m.user_id = ${uid} AND m.deleted_at IS NULL
          ORDER BY m.occurred_at, mi.position`.execute(db);
        const cols = rows.rows[0] ? Object.keys(rows.rows[0]) : ["local_date"];
        const esc = (v: unknown) => {
          const s = v == null ? "" : v instanceof Date ? v.toISOString() : String(v);
          return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
        };
        const csv = [cols.join(","), ...rows.rows.map((r) => cols.map((c) => esc(r[c])).join(","))].join("\n") + "\n";
        return reply
          .type("text/csv; charset=utf-8")
          .header("content-disposition", `attachment; filename="metabolism-meal-items-${stamp}.csv"`)
          .send(csv);
      }
      const [user, profile, goals, meals, items, exercise, body, notes, foods, grants, tokens, days] = await Promise.all([
        db.selectFrom("app_user").select(["id", "handle", "display_name", "kind", "timezone", "created_at"]).where("id", "=", uid).executeTakeFirst(),
        db.selectFrom("user_profile").selectAll().where("user_id", "=", uid).executeTakeFirst(),
        db.selectFrom("goal_version").selectAll().where("user_id", "=", uid).orderBy("version").execute(),
        db.selectFrom("meal").selectAll().where("user_id", "=", uid).orderBy("occurred_at").execute(),
        db.selectFrom("meal_item").innerJoin("meal", "meal.id", "meal_item.meal_id").selectAll("meal_item").where("meal.user_id", "=", uid).execute(),
        db.selectFrom("exercise_log").selectAll().where("user_id", "=", uid).orderBy("started_at").execute(),
        db.selectFrom("body_measurement").selectAll().where("user_id", "=", uid).orderBy("measured_at").execute(),
        db.selectFrom("note").selectAll().where("user_id", "=", uid).orderBy("created_at").execute(),
        db.selectFrom("food").select(["id", "kind", "name", "brand", "reported_basis", "density_g_per_ml", "supersedes_id", "is_current", "created_at"]).where("owner_id", "=", uid).execute(),
        db.selectFrom("access_grant").selectAll().where("owner_id", "=", uid).execute(),
        db.selectFrom("api_token").select(["id", "name", "scopes", "expires_at", "revoked_at", "created_at"]).where("user_id", "=", uid).execute(),
        db.selectFrom("day_status").selectAll().where("user_id", "=", uid).execute(),
      ]);
      const ownFoodIds = foods.map((f) => f.id);
      const [foodNutrients, foodPortions, recipeComponents] = ownFoodIds.length
        ? await Promise.all([
            db.selectFrom("food_nutrient").selectAll().where("food_id", "in", ownFoodIds).execute(),
            db.selectFrom("food_portion").selectAll().where("food_id", "in", ownFoodIds).execute(),
            db.selectFrom("recipe_component").selectAll().where("recipe_id", "in", ownFoodIds).execute(),
          ])
        : [[], [], []];
      reply.header("content-disposition", `attachment; filename="metabolism-export-${stamp}.json"`);
      return {
        exported_at: new Date().toISOString(),
        format: "metabolism-export/1",
        user,
        profile: profile ?? null,
        goals,
        meals,
        meal_items: items,
        exercise,
        body_measurements: body,
        notes,
        day_status: days,
        foods,
        food_nutrients: foodNutrients,
        food_portions: foodPortions,
        recipe_components: recipeComponents,
        grants,
        tokens,
      };
    },
  );
};
