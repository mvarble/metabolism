import { round, slopePerDay } from "@metabolism/nutrition";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { z } from "zod";
import { readableResources, type Resource } from "../auth.js";
import { auditWrite } from "../audit.js";
import { forbidden } from "../errors.js";
import { DateRange, LocalDate, ownerFor, rangeOrDefault, UserParams } from "../http.js";
import { buildDigest, digestMarkdown } from "../services/digest.js";
import { nutrientCatalogue } from "../services/foods.js";
import { dailyRows, loadStatsData, meanOf, nutrientKey, summarize, timing, topFoods, trendAt } from "../services/stats.js";
import { addDays, localDate } from "../time.js";

const WINDOWS = { "7d": 7, "28d": 28, "90d": 90 } as const;

export const statsRoutes: FastifyPluginAsyncZod = async (app) => {
  const { db } = app.deps;

  /** stats:read on the owner, then the set of underlying resources the caller can read. */
  async function statsAccess(req: Parameters<typeof ownerFor>[1], ref: string, need?: Resource) {
    const { ctx, owner } = await ownerFor(db, req, ref, "stats", "read");
    const readable = await readableResources(db, ctx, owner.id);
    if (need && !readable.has(need)) throw forbidden(`This statistic needs ${need}:read`);
    const omitted = (["meals", "exercise", "body", "profile"] as const).filter((r) => !readable.has(r));
    return { ctx, owner, readable, omitted, today: localDate(new Date(), owner.timezone) };
  }

  app.get("/users/:u/stats/daily", { schema: { tags: ["stats"], params: UserParams, querystring: DateRange } }, async (req) => {
    const a = await statsAccess(req, req.params.u);
    const { from, to } = rangeOrDefault(req.query, a.today, 14, 366);
    const data = await loadStatsData(db, a.owner, a.readable, from, to);
    return { from, to, omitted: a.omitted, days: await dailyRows(db, data) };
  });

  app.get(
    "/users/:u/stats/summary",
    { schema: { tags: ["stats"], params: UserParams, querystring: z.object({ window: z.enum(["7d", "28d", "90d"]).default("28d"), end: LocalDate.optional() }) } },
    async (req) => {
      const a = await statsAccess(req, req.params.u);
      const n = WINDOWS[req.query.window];
      const end = req.query.end ?? a.today;
      const from = addDays(end, -(n - 1));
      const prevFrom = addDays(from, -n);
      const data = await loadStatsData(db, a.owner, a.readable, prevFrom, end, ["energy", "protein", "fat", "sat_fat", "carb", "fiber", "sugars", "added_sugars", "sodium", "alcohol"]);
      const rows = await dailyRows(db, data);
      const cur = rows.filter((r) => r.date >= from);
      const prev = rows.filter((r) => r.date < from);
      const curItems = data.items.filter((i) => i.local_date >= from);
      const current = summarize({ ...data, from, items: curItems }, cur);
      const previous = summarize({ ...data, to: addDays(from, -1), items: data.items.filter((i) => i.local_date < from) }, prev);
      const delta: Record<string, number | null> = {};
      for (const [k, v] of Object.entries(current.averages_complete_days ?? {})) {
        const pv = previous.averages_complete_days?.[k]?.value;
        delta[k] = v.value != null && pv != null ? round(v.value - pv, 1) : null;
      }
      return {
        window: req.query.window,
        omitted: a.omitted,
        current,
        previous,
        delta_averages: delta,
        ...(a.readable.has("meals") ? { top_foods: { energy: topFoods(curItems, "energy", 5), sodium: topFoods(curItems, "sodium", 5) } } : {}),
      };
    },
  );

  app.get(
    "/users/:u/stats/nutrients",
    { schema: { tags: ["stats"], params: UserParams, querystring: DateRange.extend({ nutrients: z.string().max(1000).optional().describe("comma-separated codes; default all") }) } },
    async (req) => {
      const a = await statsAccess(req, req.params.u, "meals");
      const { from, to } = rangeOrDefault(req.query, a.today, 7, 366);
      const cat = await nutrientCatalogue(db);
      const codes = req.query.nutrients ? req.query.nutrients.split(",").map((s) => s.trim()).filter((c) => cat.byCode.has(c)) : cat.list.map((n) => n.code);
      const data = await loadStatsData(db, a.owner, a.readable, from, to, codes);
      const rows = await dailyRows(db, data, codes);
      const complete = rows.filter((r) => r.complete);
      return {
        from,
        to,
        days_logged: rows.filter((r) => r.logged).length,
        days_complete: complete.length,
        nutrients: codes.map((c) => {
          const n = cat.byCode.get(c)!;
          const k = nutrientKey(n);
          const total = rows.reduce((s, r) => s + (r.intake?.[k]?.value ?? 0), 0);
          const m = meanOf(complete, k);
          return { code: c, name: n.name, unit: n.unit, key: k, total: round(total, 2), mean_complete_days: m.value, median_complete_days: m.median, coverage: m.coverage };
        }),
      };
    },
  );

  app.get(
    "/users/:u/stats/top-foods",
    {
      schema: {
        tags: ["stats"],
        params: UserParams,
        querystring: DateRange.extend({ by: z.enum(["energy", "protein", "sodium", "count"]).default("energy"), limit: z.coerce.number().int().min(1).max(100).default(10) }),
      },
    },
    async (req) => {
      const a = await statsAccess(req, req.params.u, "meals");
      const { from, to } = rangeOrDefault(req.query, a.today, 28, 366);
      const data = await loadStatsData(db, a.owner, a.readable, from, to, ["energy", "protein", "sodium"]);
      return { from, to, by: req.query.by, foods: topFoods(data.items, req.query.by, req.query.limit) };
    },
  );

  app.get("/users/:u/stats/timing", { schema: { tags: ["stats"], params: UserParams, querystring: DateRange } }, async (req) => {
    const a = await statsAccess(req, req.params.u, "meals");
    const { from, to } = rangeOrDefault(req.query, a.today, 28, 366);
    const data = await loadStatsData(db, a.owner, a.readable, from, to, ["energy"]);
    return { from, to, ...timing(data.items, await dailyRows(db, data, ["energy"])) };
  });

  app.get("/users/:u/stats/weight", { schema: { tags: ["stats"], params: UserParams, querystring: DateRange } }, async (req) => {
    const a = await statsAccess(req, req.params.u, "body");
    const { from, to } = rangeOrDefault(req.query, a.today, 90, 3700);
    const data = await loadStatsData(db, a.owner, new Set<Resource>(["body"]), from, to);
    const trend = data.trend.filter((t) => t.date >= from);
    const slope = trend.length >= 2 ? slopePerDay(trend.map((t) => ({ date: t.date, value: t.trend }))) : null;
    return {
      from,
      to,
      alpha: 0.1,
      points: data.weights.map((w) => ({ date: w.date, weight_kg: w.value, trend_kg: round(trendAt(data.trend, w.date), 2) })),
      trend_kg_start: round(trendAt(data.trend, from), 2),
      trend_kg_end: round(trendAt(data.trend, to), 2),
      slope_kg_per_week: round(slope == null ? null : slope * 7, 3),
    };
  });

  app.get("/users/:u/stats/energy-balance", { schema: { tags: ["stats"], params: UserParams, querystring: DateRange } }, async (req) => {
    const a = await statsAccess(req, req.params.u, "meals");
    const { from, to } = rangeOrDefault(req.query, a.today, 28, 366);
    const data = await loadStatsData(db, a.owner, a.readable, from, to, ["energy"]);
    const rows = await dailyRows(db, data, ["energy"]);
    const s = summarize(data, rows);
    return {
      from,
      to,
      omitted: a.omitted,
      summary: s.energy_balance,
      days: rows.map((r) => {
        const intake = r.intake?.energy_kcal?.value ?? null;
        const net = r.exercise?.energy_kcal_net ?? null;
        const expenditure = r.tdee_static_kcal != null ? r.tdee_static_kcal + (net ?? 0) : null;
        return {
          date: r.date,
          complete: r.complete,
          intake_kcal: intake,
          bmr_kcal: r.bmr_kcal ?? null,
          tdee_static_kcal: r.tdee_static_kcal ?? null,
          exercise_net_kcal: net,
          balance_static_kcal: intake != null && expenditure != null && r.logged ? round(intake - expenditure, 0) : null,
          balance_adaptive_kcal: intake != null && s.energy_balance?.tdee_adaptive_kcal != null && r.logged ? round(intake - s.energy_balance.tdee_adaptive_kcal, 0) : null,
        };
      }),
    };
  });

  app.get(
    "/users/:u/digest",
    {
      schema: {
        tags: ["stats"],
        description: "LLM-oriented summary (SPEC §11). Needs stats:read and goals:read.",
        params: UserParams,
        querystring: z.object({ days: z.coerce.number().int().min(1).max(90).default(14), format: z.enum(["json", "markdown"]).default("json"), end: LocalDate.optional() }),
      },
    },
    async (req, reply) => {
      const a = await statsAccess(req, req.params.u, "goals");
      const d = await buildDigest(db, a.ctx, a.owner, a.readable, req.query.days, req.query.end);
      if (req.query.format === "markdown") return reply.type("text/markdown; charset=utf-8").send(digestMarkdown(d));
      return d;
    },
  );

  // Optional "day complete" marker (SPEC §10.1).
  app.put(
    "/users/:u/days/:date",
    { schema: { tags: ["stats"], params: UserParams.extend({ date: LocalDate }), body: z.object({ complete: z.boolean().nullable() }) } },
    async (req) => {
      const { owner } = await ownerFor(db, req, req.params.u, "meals", "write");
      if (req.body.complete == null) {
        await db.deleteFrom("day_status").where("user_id", "=", owner.id).where("local_date", "=", req.params.date).execute();
      } else {
        await db
          .insertInto("day_status")
          .values({ user_id: owner.id, local_date: req.params.date, complete: req.body.complete })
          .onConflict((oc) => oc.columns(["user_id", "local_date"]).doUpdateSet({ complete: req.body.complete!, updated_at: new Date() }))
          .execute();
      }
      await auditWrite(db, req, owner.id, "day.status", req.params.date, req.body);
      return { date: req.params.date, complete: req.body.complete };
    },
  );
};
