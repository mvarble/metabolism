import { buildApp } from "./app.js";
import { loadConfig } from "./config.js";
import { createDb } from "./db.js";
import { purgeIdempotencyKeys } from "./idempotency.js";

const config = loadConfig();
const { db, pool } = createDb(config.databaseUrl);
const app = await buildApp({ db, config });

// Housekeeping: expired idempotency keys and sessions, hourly.
const housekeeping = setInterval(async () => {
  try {
    const keys = await purgeIdempotencyKeys(db);
    const sessions = await db.deleteFrom("user_session").where("expires_at", "<", new Date()).executeTakeFirst();
    app.log.debug({ keys, sessions: Number(sessions.numDeletedRows) }, "housekeeping");
  } catch (err) {
    app.log.warn({ err }, "housekeeping failed");
  }
}, 3_600_000);
housekeeping.unref();

for (const sig of ["SIGINT", "SIGTERM"] as const) {
  process.once(sig, async () => {
    app.log.info({ sig }, "shutting down");
    await app.close();
    await pool.end();
    process.exit(0);
  });
}

await app.listen({ port: config.port, host: config.host });
