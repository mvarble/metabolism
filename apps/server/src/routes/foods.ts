import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { z } from "zod";
import { requireAuth } from "../auth.js";
import { auditWrite } from "../audit.js";
import { num } from "../db.js";
import { badRequest, notFound } from "../errors.js";
import { decodeCursor, encodeCursor, ownerFor, UserIdParams, UserParams } from "../http.js";
import { lookupBarcode } from "../services/barcode.js";
import {
  canSeeFood,
  insertCustomFood,
  insertRecipe,
  loadFood,
  nutrientCatalogue,
  presentFood,
  scaledProfile,
  searchFoods,
} from "../services/foods.js";

const ItemSchema = z
  .object({
    food_id: z.uuid(),
    amount: z.number().positive().max(100_000),
    unit: z.string().min(1).max(32).optional(),
    portion_id: z.uuid().optional(),
  })
  .refine((i) => i.unit || i.portion_id, { message: "give unit or portion_id" });

const PortionSchema = z.object({
  label: z.string().min(1).max(100),
  amount: z.number().positive().default(1),
  unit: z.string().max(32).nullable().optional(),
  gram_weight: z.number().positive().nullable().optional(),
  volume_ml: z.number().positive().nullable().optional(),
});

const CustomFoodSchema = z.object({
  name: z.string().min(1).max(500),
  brand: z.string().max(200).nullable().optional(),
  category: z.string().max(200).nullable().optional(),
  basis: z.enum(["mass", "volume"]).default("mass").describe("the basis the label reports nutrients on"),
  per: z.enum(["100g", "100ml", "serving"]).default("100g"),
  serving: z.object({ amount: z.number().positive(), unit: z.string().min(1).max(32), label: z.string().max(100).nullable().optional() }).nullable().optional(),
  density_g_per_ml: z.number().positive().max(25).nullable().optional(),
  nutrients: z.record(z.string(), z.number().min(0).nullable()).describe("nutrient code → amount (see GET /v1/nutrients)"),
  portions: z.array(PortionSchema).max(50).optional(),
});

export const foodRoutes: FastifyPluginAsyncZod = async (app) => {
  const { db, config } = app.deps;

  app.get(
    "/foods",
    {
      schema: {
        tags: ["foods"],
        querystring: z.object({
          q: z.string().min(1).max(200),
          kind: z.enum(["generic", "branded", "survey", "recipe", "custom"]).optional(),
          source: z.string().max(32).optional(),
          basis: z.enum(["mass", "volume"]).optional(),
          has_density: z.enum(["true", "false"]).transform((v) => v === "true").optional(),
          for: z.string().max(64).optional().describe("rank and include custom foods of this user (default me)"),
          limit: z.coerce.number().int().min(1).max(100).default(20),
          cursor: z.string().max(100).optional(),
        }),
      },
    },
    async (req) => {
      const ctx = requireAuth(req);
      const owners = [ctx.user.id];
      if (req.query.for && req.query.for !== "me") {
        const { owner } = await ownerFor(db, req, req.query.for, "foods", "read");
        owners.push(owner.id);
      }
      const offset = decodeCursor<{ o: number }>(req.query.cursor)?.o ?? 0;
      const r = await searchFoods(db, ctx, owners, { ...req.query, limit: req.query.limit, offset });
      return { items: r.items, next_cursor: r.has_more ? encodeCursor({ o: offset + req.query.limit }) : null };
    },
  );

  app.get("/foods/:id", { schema: { tags: ["foods"], params: z.object({ id: z.uuid() }), querystring: z.object({ nutrients: z.enum(["core", "all"]).default("all") }) } }, async (req) => {
    const ctx = requireAuth(req);
    const f = await loadFood(db, req.params.id);
    if (!(await canSeeFood(db, ctx, f))) throw notFound("Food");
    return presentFood(db, f, { full: req.query.nutrients === "all" });
  });

  app.get(
    "/foods/:id/nutrients",
    { schema: { tags: ["foods"], params: z.object({ id: z.uuid() }), querystring: z.object({ basis: z.string().max(64).default("100g") }) } },
    async (req) => {
      const ctx = requireAuth(req);
      const f = await loadFood(db, req.params.id);
      if (!(await canSeeFood(db, ctx, f))) throw notFound("Food");
      return scaledProfile(db, f, req.query.basis);
    },
  );

  app.get(
    "/foods/by-alias/:kind/:value",
    { schema: { tags: ["foods"], params: z.object({ kind: z.enum(["fdc_id", "gtin14", "gtin_raw", "off_code", "ndb_number", "fndds_code", "cnf_code"]), value: z.string().min(1).max(64) }) } },
    async (req) => {
      const ctx = requireAuth(req);
      const rows = await db
        .selectFrom("food_alias")
        .innerJoin("food", "food.id", "food_alias.food_id")
        .select(["food.id", "food.is_current", "food_alias.is_primary"])
        .where("food_alias.kind", "=", req.params.kind)
        .where("food_alias.value", "=", req.params.value)
        .where("food.owner_id", "is", null)
        .orderBy("food.is_current", "desc")
        .orderBy("food.created_at", "desc")
        .execute();
      const hit = rows[0];
      if (!hit) throw notFound("Food");
      const f = await loadFood(db, hit.id);
      if (!(await canSeeFood(db, ctx, f))) throw notFound("Food");
      // An old FDC id that is a secondary alias resolves to the current row.
      return { ...(await presentFood(db, f)), superseded: !hit.is_primary };
    },
  );

  app.get("/foods/barcode/:gtin", { schema: { tags: ["foods"], params: z.object({ gtin: z.string().regex(/^\d{6,14}$/) }) } }, async (req) => {
    requireAuth(req);
    const r = await lookupBarcode(db, config, req.params.gtin, req.log);
    const f = await loadFood(db, r.food_id);
    return { ...(await presentFood(db, f)), lookup: { source: r.source, cached: r.cached } };
  });

  app.get("/nutrients", { schema: { tags: ["foods"] } }, async () => {
    const { list } = await nutrientCatalogue(db);
    return { nutrients: list };
  });

  app.get("/sources", { schema: { tags: ["foods"] } }, async () => ({ sources: await db.selectFrom("data_source").selectAll().orderBy("id").execute() }));

  app.get("/sources/releases", { schema: { tags: ["foods"] } }, async () => ({
    releases: await db.selectFrom("dataset_release").select(["id", "source_id", "name", "released_on", "sha256", "imported_at", "importer_git", "stats"]).orderBy("imported_at", "desc").execute(),
  }));

  // ---- custom foods & recipes ----------------------------------------------------------

  app.get(
    "/users/:u/foods",
    { schema: { tags: ["foods"], params: UserParams, querystring: z.object({ kind: z.enum(["custom", "recipe"]).optional(), include_old: z.enum(["true", "false"]).default("false") }) } },
    async (req) => {
      const { owner } = await ownerFor(db, req, req.params.u, "foods", "read");
      let q = db
        .selectFrom("food")
        .select(["id", "kind", "name", "brand", "reported_basis", "density_g_per_ml", "energy_kcal_per_100g", "energy_kcal_per_100ml", "is_current", "supersedes_id", "created_at"])
        .where("owner_id", "=", owner.id)
        .orderBy("name");
      if (req.query.kind) q = q.where("kind", "=", req.query.kind);
      if (req.query.include_old !== "true") q = q.where("is_current", "=", true);
      const rows = await q.execute();
      return {
        foods: rows.map((r) => ({ ...r, density_g_per_ml: num(r.density_g_per_ml), energy_kcal_per_100g: num(r.energy_kcal_per_100g), energy_kcal_per_100ml: num(r.energy_kcal_per_100ml) })),
      };
    },
  );

  app.post("/users/:u/foods", { schema: { tags: ["foods"], params: UserParams, body: CustomFoodSchema } }, async (req, reply) => {
    const { owner } = await ownerFor(db, req, req.params.u, "foods", "write");
    const id = await insertCustomFood(db, owner.id, req.body);
    await auditWrite(db, req, owner.id, "food.create", id);
    return reply.status(201).send(await presentFood(db, await loadFood(db, id)));
  });

  app.patch(
    "/users/:u/foods/:id",
    {
      schema: {
        tags: ["foods"],
        description: "Foods are immutable: this creates a new version (the old row stays for historical logs) and returns it.",
        params: UserIdParams,
        body: CustomFoodSchema.partial(),
      },
    },
    async (req, reply) => {
      const { owner } = await ownerFor(db, req, req.params.u, "foods", "write");
      const old = await loadFood(db, req.params.id);
      if (old.owner_id !== owner.id) throw notFound("Food");
      if (!old.is_current) throw badRequest("Edit the current version of this food");
      if (old.kind === "recipe") throw badRequest("Use PUT /users/{u}/recipes/{id} for recipes");
      const merged = {
        name: req.body.name ?? old.name,
        brand: req.body.brand !== undefined ? req.body.brand : old.brand,
        category: req.body.category !== undefined ? req.body.category : old.category,
        basis: req.body.basis ?? old.reported_basis,
        density_g_per_ml: req.body.density_g_per_ml !== undefined ? req.body.density_g_per_ml : old.density_g_per_ml,
        per: req.body.per ?? (req.body.nutrients ? "100g" : old.reported_basis === "mass" ? ("100g" as const) : ("100ml" as const)),
        serving: req.body.serving !== undefined ? req.body.serving : null,
        nutrients:
          req.body.nutrients ??
          Object.fromEntries([...old.nutrients].map(([code, d]) => [code, old.reported_basis === "mass" ? d.per_100g : d.per_100ml])),
        portions: req.body.portions ?? old.portions.map((p) => ({ label: p.label, amount: p.amount, unit: p.unit, gram_weight: p.gram_weight, volume_ml: p.volume_ml })),
      };
      if (!req.body.per && req.body.nutrients) merged.per = merged.basis === "mass" ? "100g" : "100ml";
      const id = await insertCustomFood(db, owner.id, merged, old);
      await auditWrite(db, req, owner.id, "food.update", id, { supersedes: old.id });
      return reply.status(201).send(await presentFood(db, await loadFood(db, id)));
    },
  );

  const RecipeSchema = z.object({
    name: z.string().min(1).max(500),
    components: z.array(ItemSchema).min(1).max(200),
    yield_g: z.number().positive().nullable().optional().describe("cooked weight; defaults to the sum of components"),
    servings: z.number().positive().max(1000).nullable().optional(),
  });

  app.post("/users/:u/recipes", { schema: { tags: ["foods"], params: UserParams, body: RecipeSchema } }, async (req, reply) => {
    const { owner } = await ownerFor(db, req, req.params.u, "foods", "write");
    const r = await insertRecipe(db, owner.id, req.body);
    await auditWrite(db, req, owner.id, "recipe.create", r.id);
    return reply.status(201).send({ ...(await presentFood(db, await loadFood(db, r.id))), total_mass_g: r.total_mass_g });
  });

  app.put("/users/:u/recipes/:id", { schema: { tags: ["foods"], params: UserIdParams, body: RecipeSchema } }, async (req, reply) => {
    const { owner } = await ownerFor(db, req, req.params.u, "foods", "write");
    const old = await loadFood(db, req.params.id);
    if (old.owner_id !== owner.id || old.kind !== "recipe") throw notFound("Recipe");
    if (!old.is_current) throw badRequest("Edit the current version of this recipe");
    const r = await insertRecipe(db, owner.id, req.body, old);
    await auditWrite(db, req, owner.id, "recipe.update", r.id, { supersedes: old.id });
    return reply.status(201).send({ ...(await presentFood(db, await loadFood(db, r.id))), total_mass_g: r.total_mass_g });
  });

  app.get("/users/:u/recipes/:id/components", { schema: { tags: ["foods"], params: UserIdParams } }, async (req) => {
    const { owner } = await ownerFor(db, req, req.params.u, "foods", "read");
    const f = await loadFood(db, req.params.id);
    if (f.owner_id !== owner.id || f.kind !== "recipe") throw notFound("Recipe");
    const rows = await db
      .selectFrom("recipe_component")
      .innerJoin("food", "food.id", "recipe_component.component_id")
      .select(["recipe_component.position", "food.id as food_id", "food.name", "recipe_component.quantity_g", "recipe_component.quantity_ml", "recipe_component.entered"])
      .where("recipe_id", "=", f.id)
      .orderBy("position")
      .execute();
    return { components: rows.map((r) => ({ ...r, quantity_g: num(r.quantity_g), quantity_ml: num(r.quantity_ml) })) };
  });

  app.get(
    "/users/:u/foods/recent",
    { schema: { tags: ["foods"], params: UserParams, querystring: z.object({ limit: z.coerce.number().int().min(1).max(100).default(30) }) } },
    async (req) => {
      const { owner } = await ownerFor(db, req, req.params.u, "meals", "read");
      const rows = await db
        .selectFrom("meal_item")
        .innerJoin("meal", "meal.id", "meal_item.meal_id")
        .innerJoin("food", "food.id", "meal_item.food_id")
        .select([
          "food.id",
          "food.name",
          "food.brand",
          "food.kind",
          "food.is_current",
          "meal_item.entered_amount",
          "meal_item.entered_unit",
          "meal_item.portion_id",
          "meal.occurred_at",
          "meal.slot",
        ])
        .distinctOn("food.id")
        .where("meal.user_id", "=", owner.id)
        .where("meal.deleted_at", "is", null)
        .orderBy("food.id")
        .orderBy("meal.occurred_at", "desc")
        .execute();
      const counts = await db
        .selectFrom("meal_item")
        .innerJoin("meal", "meal.id", "meal_item.meal_id")
        .select(["meal_item.food_id", (eb) => eb.fn.countAll<string>().as("n")])
        .where("meal.user_id", "=", owner.id)
        .where("meal.deleted_at", "is", null)
        .where("meal.occurred_at", ">", new Date(Date.now() - 90 * 86400_000))
        .groupBy("meal_item.food_id")
        .execute();
      const n = new Map(counts.map((c) => [c.food_id, Number(c.n)]));
      return {
        foods: rows
          .sort((a, b) => b.occurred_at.getTime() - a.occurred_at.getTime())
          .slice(0, req.query.limit)
          .map((r) => ({
            food: { id: r.id, name: r.name, brand: r.brand, kind: r.kind, is_current: r.is_current },
            last: { amount: num(r.entered_amount), unit: r.entered_unit.startsWith("portion:") ? null : r.entered_unit, portion_id: r.portion_id, at: r.occurred_at, slot: r.slot },
            uses_90d: n.get(r.id) ?? 0,
          })),
      };
    },
  );

};

export { ItemSchema };
