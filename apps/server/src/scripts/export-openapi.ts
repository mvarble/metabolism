/**
 * Write the OpenAPI document to packages/api-contract/openapi.json (SPEC §9.1).
 * Needs no database: routes are registered against a dummy connection.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { buildApp } from "../app.js";
import { loadConfig } from "../config.js";
import { createDb } from "../db.js";

const out = process.argv[2] ?? join(dirname(fileURLToPath(import.meta.url)), "../../../../packages/api-contract/openapi.json");
const config = loadConfig({ DATABASE_URL: "postgres://unused@localhost/unused", PUBLIC_URL: "https://metabolism.example" });
const { db, pool } = createDb(config.databaseUrl, 1);
const app = await buildApp({ db, config }, { logger: false });
await app.ready();
const doc = app.swagger() as Record<string, unknown>;
mkdirSync(dirname(out), { recursive: true });
writeFileSync(out, JSON.stringify(doc, null, 2) + "\n");
await app.close();
await pool.end();
console.log(`wrote ${out}`);
