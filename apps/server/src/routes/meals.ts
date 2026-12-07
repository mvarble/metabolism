import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { z } from "zod";
import { auditWrite } from "../audit.js";
import { badRequest, conflict, notFound } from "../errors.js";
import { DateRange, entrySource, ifMatch, ownerFor, rangeOrDefault, setEtag, Timestamp, TimeZone, UserIdParams, UserParams } from "../http.js";
import { computeItems, insertItems, loadMeal, loadMeals, slotFor } from "../services/meals.js";
import { localDate } from "../time.js";
import { ItemSchema } from "./foods.js";

const Slot = z.enum(["breakfast", "lunch", "dinner", "snack", "other"]);
const Source = z.enum(["web", "ios", "api", "healthkit", "import"]).optional();

export const mealRoutes: FastifyPluginAsyncZod = async (app) => {
  const { db } = app.deps;

  app.get("/users/:u/meals", { schema: { tags: ["meals"], params: UserParams, querystring: DateRange } }, async (req) => {
    const { owner } = await ownerFor(db, req, req.params.u, "meals", "read");
    const { from, to } = rangeOrDefault(req.query, localDate(new Date(), owner.timezone), 7, 400);
    return { from, to, meals: await loadMeals(db, owner.id, { from, to }) };
  });

  app.post(
    "/users/:u/meals",
    {
      schema: {
        tags: ["meals"],
        params: UserParams,
        body: z.object({
          occurred_at: Timestamp,
          tz: TimeZone.optional(),
          slot: Slot.optional(),
          note: z.string().max(2000).nullable().optional(),
          source: Source,
          items: z.array(ItemSchema).max(100).default([]),
        }),
      },
    },
    async (req, reply) => {
      const { ctx, owner } = await ownerFor(db, req, req.params.u, "meals", "write");
      const at = new Date(req.body.occurred_at);
      const tz = req.body.tz ?? owner.timezone;
      const items = await computeItems(db, owner.id, req.body.items);
      const id = await db.transaction().execute(async (trx) => {
        const m = await trx
          .insertInto("meal")
          .values({
            user_id: owner.id,
            occurred_at: at,
            local_date: localDate(at, tz),
            tz,
            slot: req.body.slot ?? slotFor(at, tz),
            note: req.body.note ?? null,
            source: entrySource(ctx, req.body.source),
            created_by: ctx.user.id,
          })
          .returning("id")
          .executeTakeFirstOrThrow();
        await insertItems(trx, m.id, items, 0);
        return m.id;
      });
      await auditWrite(db, req, owner.id, "meal.create", id);
      const meal = await loadMeal(db, owner.id, id);
      setEtag(reply, meal.updated_at.getTime());
      return reply.status(201).send(meal);
    },
  );

  app.post(
    "/users/:u/meals::quick",
    {
      schema: {
        tags: ["meals"],
        description: "Log one food now (or at `occurred_at`); the slot is inferred from local time.",
        params: UserParams,
        body: z.object({
          food_id: z.uuid(),
          amount: z.number().positive(),
          unit: z.string().min(1).max(32).optional(),
          portion_id: z.uuid().optional(),
          occurred_at: Timestamp.optional(),
          tz: TimeZone.optional(),
          slot: Slot.optional(),
        }),
      },
    },
    async (req, reply) => {
      const { ctx, owner } = await ownerFor(db, req, req.params.u, "meals", "write");
      if (!req.body.unit && !req.body.portion_id) throw badRequest("Give unit or portion_id");
      const at = req.body.occurred_at ? new Date(req.body.occurred_at) : new Date();
      const tz = req.body.tz ?? owner.timezone;
      const items = await computeItems(db, owner.id, [req.body]);
      const id = await db.transaction().execute(async (trx) => {
        const m = await trx
          .insertInto("meal")
          .values({ user_id: owner.id, occurred_at: at, local_date: localDate(at, tz), tz, slot: req.body.slot ?? slotFor(at, tz), source: entrySource(ctx), created_by: ctx.user.id })
          .returning("id")
          .executeTakeFirstOrThrow();
        await insertItems(trx, m.id, items, 0);
        return m.id;
      });
      await auditWrite(db, req, owner.id, "meal.create", id, { quick: true });
      return reply.status(201).send(await loadMeal(db, owner.id, id));
    },
  );

  app.get("/users/:u/meals/:id", { schema: { tags: ["meals"], params: UserIdParams } }, async (req, reply) => {
    const { owner } = await ownerFor(db, req, req.params.u, "meals", "read");
    const meal = await loadMeal(db, owner.id, req.params.id);
    setEtag(reply, meal.updated_at.getTime());
    return meal;
  });

  app.patch(
    "/users/:u/meals/:id",
    {
      schema: {
        tags: ["meals"],
        description: "Update meal fields; `items`, when given, replaces all items. Honours If-Match.",
        params: UserIdParams,
        body: z.object({
          occurred_at: Timestamp.optional(),
          tz: TimeZone.optional(),
          slot: Slot.optional(),
          note: z.string().max(2000).nullable().optional(),
          items: z.array(ItemSchema).max(100).optional(),
        }),
      },
    },
    async (req, reply) => {
      const { owner } = await ownerFor(db, req, req.params.u, "meals", "write");
      const cur = await db.selectFrom("meal").selectAll().where("id", "=", req.params.id).where("user_id", "=", owner.id).where("deleted_at", "is", null).executeTakeFirst();
      if (!cur) throw notFound("Meal");
      const etag = ifMatch(req);
      if (etag != null && etag !== String(cur.updated_at.getTime())) throw conflict("version_conflict", "The meal changed since you read it", { etag: `"${cur.updated_at.getTime()}"` });
      const items = req.body.items ? await computeItems(db, owner.id, req.body.items) : null;
      const at = req.body.occurred_at ? new Date(req.body.occurred_at) : cur.occurred_at;
      const tz = req.body.tz ?? cur.tz;
      await db.transaction().execute(async (trx) => {
        await trx
          .updateTable("meal")
          .set({
            occurred_at: at,
            tz,
            local_date: localDate(at, tz),
            ...(req.body.slot ? { slot: req.body.slot } : {}),
            ...(req.body.note !== undefined ? { note: req.body.note } : {}),
            updated_at: new Date(),
          })
          .where("id", "=", cur.id)
          .execute();
        if (items) {
          await trx.deleteFrom("meal_item").where("meal_id", "=", cur.id).execute();
          await insertItems(trx, cur.id, items, 0);
        }
      });
      await auditWrite(db, req, owner.id, "meal.update", cur.id);
      const meal = await loadMeal(db, owner.id, cur.id);
      setEtag(reply, meal.updated_at.getTime());
      return meal;
    },
  );

  app.delete("/users/:u/meals/:id", { schema: { tags: ["meals"], params: UserIdParams } }, async (req, reply) => {
    const { owner } = await ownerFor(db, req, req.params.u, "meals", "write");
    const r = await db
      .updateTable("meal")
      .set({ deleted_at: new Date(), updated_at: new Date() })
      .where("id", "=", req.params.id)
      .where("user_id", "=", owner.id)
      .where("deleted_at", "is", null)
      .executeTakeFirst();
    if (Number(r.numUpdatedRows) === 0) throw notFound("Meal");
    await auditWrite(db, req, owner.id, "meal.delete", req.params.id);
    return reply.status(204).send();
  });

  app.post(
    "/users/:u/meals/:id/items",
    { schema: { tags: ["meals"], params: UserIdParams, body: z.object({ items: z.array(ItemSchema).min(1).max(100) }) } },
    async (req, reply) => {
      const { owner } = await ownerFor(db, req, req.params.u, "meals", "write");
      const cur = await db.selectFrom("meal").select("id").where("id", "=", req.params.id).where("user_id", "=", owner.id).where("deleted_at", "is", null).executeTakeFirst();
      if (!cur) throw notFound("Meal");
      await db.transaction().execute(async (trx) => {
        await trx.selectFrom("meal").select("id").where("id", "=", cur.id).forUpdate().execute();
        const max = await trx.selectFrom("meal_item").select((eb) => eb.fn.max("position").as("p")).where("meal_id", "=", cur.id).executeTakeFirst();
        const start = (max?.p ?? -1) + 1;
        const items = await computeItems(db, owner.id, req.body.items, start);
        await insertItems(trx, cur.id, items, start);
        await trx.updateTable("meal").set({ updated_at: new Date() }).where("id", "=", cur.id).execute();
      });
      await auditWrite(db, req, owner.id, "meal.items.add", cur.id);
      return reply.status(201).send(await loadMeal(db, owner.id, cur.id));
    },
  );

  app.delete(
    "/users/:u/meals/:id/items/:itemId",
    { schema: { tags: ["meals"], params: UserIdParams.extend({ itemId: z.uuid() }) } },
    async (req) => {
      const { owner } = await ownerFor(db, req, req.params.u, "meals", "write");
      const cur = await db.selectFrom("meal").select("id").where("id", "=", req.params.id).where("user_id", "=", owner.id).where("deleted_at", "is", null).executeTakeFirst();
      if (!cur) throw notFound("Meal");
      const r = await db.deleteFrom("meal_item").where("id", "=", req.params.itemId).where("meal_id", "=", cur.id).executeTakeFirst();
      if (Number(r.numDeletedRows) === 0) throw notFound("Meal item");
      await db.updateTable("meal").set({ updated_at: new Date() }).where("id", "=", cur.id).execute();
      await auditWrite(db, req, owner.id, "meal.items.delete", cur.id);
      return loadMeal(db, owner.id, cur.id);
    },
  );
};
