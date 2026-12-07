import { createTestDatabase, type TestDatabase } from "@metabolism/db/testing";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import { createDb, type Database } from "../src/db.js";
import { ALL_SCOPES } from "../src/auth.js";
import { createToken, createUser } from "../src/services/users.js";

export interface Env {
  tdb: TestDatabase;
  db: Database;
  app: FastifyInstance;
  close(): Promise<void>;
  users: Record<"owner" | "friend" | "claude", { id: string; handle: string; token: string }>;
  foods: Record<"yogurt" | "milk" | "cola" | "oil" | "chicken", string>;
  portions: { colaCan: string };
  nutrientId: (code: string) => number;
}

export async function setup(prefix: string): Promise<Env> {
  const tdb = await createTestDatabase(prefix);
  const config = loadConfig({ DATABASE_URL: tdb.url, PUBLIC_URL: "http://localhost:8080", ENABLE_LOOKUPS: "false", LOG_LEVEL: "silent" });
  const { db, pool } = createDb(config.databaseUrl, 5);
  const app = await buildApp({ db, config }, { logger: false });
  await app.ready();

  const owner = await createUser(db, { handle: "owner", display_name: "Owner", timezone: "America/Los_Angeles", is_admin: true, password: "correct horse battery" });
  const friend = await createUser(db, { handle: "friend", timezone: "Europe/Berlin", password: "another good password" });
  const claude = await createUser(db, { handle: "claude", kind: "agent" });
  const tok = async (id: string, scopes = ALL_SCOPES) => (await createToken(db, id, { name: "test", scopes })).secret;
  const users = {
    owner: { id: owner.id, handle: owner.handle, token: await tok(owner.id) },
    friend: { id: friend.id, handle: friend.handle, token: await tok(friend.id) },
    claude: { id: claude.id, handle: claude.handle, token: await tok(claude.id) },
  };

  const nutrients = await db.selectFrom("nutrient").select(["id", "code"]).execute();
  const nid = (code: string) => nutrients.find((n) => n.code === code)!.id;
  const mkFood = async (
    name: string,
    basis: "mass" | "volume",
    density: number | null,
    values: Record<string, number>,
    portions: { label: string; gram_weight?: number; volume_ml?: number }[] = [],
  ) => {
    const f = await db
      .insertInto("food")
      .values({
        kind: basis === "volume" ? "branded" : "generic",
        name,
        source_id: "fdc",
        source_quality: basis === "volume" ? 4 : 1,
        reported_basis: basis,
        density_g_per_ml: density == null ? null : String(density),
        energy_kcal_per_100g: basis === "mass" ? String(values.energy) : null,
        energy_kcal_per_100ml: basis === "volume" ? String(values.energy) : null,
        energy_method: "reported",
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    const col = basis === "mass" ? "per_100g" : "per_100ml";
    await db
      .insertInto("food_nutrient")
      .values(Object.entries(values).map(([c, v]) => ({ food_id: f.id, nutrient_id: nid(c), [col]: String(v) })))
      .execute();
    const ids: string[] = [];
    for (const p of portions) {
      const r = await db
        .insertInto("food_portion")
        .values({ food_id: f.id, label: p.label, gram_weight: p.gram_weight == null ? null : String(p.gram_weight), volume_ml: p.volume_ml == null ? null : String(p.volume_ml) })
        .returning("id")
        .executeTakeFirstOrThrow();
      ids.push(r.id);
    }
    return { id: f.id, portions: ids };
  };
  const yogurt = await mkFood("Yogurt, Greek, plain, whole milk", "mass", null, { energy: 97, protein: 9, fat: 5, carb: 3.98, sodium: 35 });
  const milk = await mkFood("Milk, whole", "mass", 1.03, { energy: 61, protein: 3.15, fat: 3.25, carb: 4.8, fiber: 0, sodium: 43 });
  const cola = await mkFood("Cola, original", "volume", null, { energy: 42, carb: 10.6, sugars: 10.6, sodium: 4 }, [{ label: "1 can", volume_ml: 355 }]);
  const oil = await mkFood("Oil, olive, extra virgin", "mass", 0.91, { energy: 884, fat: 100, protein: 0, carb: 0 });
  const chicken = await mkFood("Chicken breast, roasted", "mass", null, { energy: 165, protein: 31, fat: 3.6, carb: 0, sodium: 74, fiber: 0 });

  return {
    tdb,
    db,
    app,
    users,
    foods: { yogurt: yogurt.id, milk: milk.id, cola: cola.id, oil: oil.id, chicken: chicken.id },
    portions: { colaCan: cola.portions[0]! },
    nutrientId: nid,
    async close() {
      await app.close();
      await pool.end();
      await tdb.drop();
    },
  };
}

/** app.inject with a bearer token and JSON body. */
export async function call(env: Env, who: keyof Env["users"] | string, method: string, url: string, body?: unknown, headers: Record<string, string> = {}) {
  const token = who in env.users ? env.users[who as keyof Env["users"]].token : who;
  const res = await env.app.inject({
    method: method as "GET",
    url,
    headers: { authorization: `Bearer ${token}`, ...headers },
    ...(body !== undefined ? { payload: body as object } : {}),
  });
  let json: any = null;
  try {
    json = res.json();
  } catch {
    json = null;
  }
  return { status: res.statusCode, json, body: res.body, headers: res.headers };
}
