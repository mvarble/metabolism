/**
 * Admin CLI: bootstrap users, tokens and the @claude agent.
 *
 *   pnpm --filter @metabolism/server cli bootstrap --handle me --timezone America/Los_Angeles
 *   pnpm --filter @metabolism/server cli create-agent --owner me [--handle claude] [--days 90]
 *   pnpm --filter @metabolism/server cli token --user me --name script --scopes meals:read,stats:read
 *   pnpm --filter @metabolism/server cli password --user me
 *
 * Passwords are read from METABOLISM_PASSWORD or prompted on the terminal (never argv).
 */
import { createInterface } from "node:readline/promises";
import { parseArgs } from "node:util";
import { loadConfig } from "./config.js";
import { createDb, type Database } from "./db.js";
import { CLAUDE_GRANTS, CLAUDE_SCOPES, createToken, createUser, setGrants, setPassword } from "./services/users.js";

const [command, ...rest] = process.argv.slice(2);
const { values } = parseArgs({
  args: rest,
  options: {
    handle: { type: "string" },
    name: { type: "string" },
    owner: { type: "string" },
    user: { type: "string" },
    timezone: { type: "string" },
    scopes: { type: "string" },
    days: { type: "string" },
    "no-password": { type: "boolean" },
  },
  strict: true,
});

async function readPassword(prompt: string): Promise<string> {
  if (process.env.METABOLISM_PASSWORD) return process.env.METABOLISM_PASSWORD;
  if (!process.stdin.isTTY) throw new Error("Set METABOLISM_PASSWORD or run in a terminal");
  const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: true });
  // Mute echo while typing.
  const out = rl as unknown as { _writeToOutput?: (s: string) => void };
  const p = rl.question(prompt);
  out._writeToOutput = () => {};
  const pw = await p;
  rl.close();
  process.stdout.write("\n");
  return pw;
}

async function userId(db: Database, handle: string): Promise<{ id: string; handle: string }> {
  const u = await db.selectFrom("app_user").select(["id", "handle"]).where("handle", "=", handle.replace(/^@/, "").toLowerCase()).executeTakeFirst();
  if (!u) throw new Error(`No user @${handle}`);
  return u;
}

async function main() {
  const config = loadConfig();
  const { db, pool } = createDb(config.databaseUrl, 2);
  try {
    switch (command) {
      case "bootstrap": {
        if (!values.handle) throw new Error("--handle is required");
        const password = values["no-password"] ? null : await readPassword("Password (min 10 chars): ");
        if (password != null && password.length < 10) throw new Error("Password must be at least 10 characters");
        const u = await createUser(db, { handle: values.handle, display_name: values.name ?? values.handle, timezone: values.timezone ?? "UTC", is_admin: true, password });
        console.log(`Created admin @${u.handle} (${u.id}).`);
        break;
      }
      case "create-agent": {
        if (!values.owner) throw new Error("--owner is required");
        const owner = await userId(db, values.owner);
        const handle = values.handle ?? "claude";
        const existing = await db.selectFrom("app_user").select(["id", "handle"]).where("handle", "=", handle).executeTakeFirst();
        const agent = existing ?? (await createUser(db, { handle, display_name: "Claude", kind: "agent" }));
        await setGrants(db, owner.id, agent.id, CLAUDE_GRANTS, null, owner.id);
        const days = Number(values.days ?? 90);
        const t = await createToken(db, agent.id, { name: `${handle} for @${owner.handle}`, scopes: CLAUDE_SCOPES, expires_at: new Date(Date.now() + days * 86400_000) });
        console.log(`Agent @${agent.handle} can read @${owner.handle}'s ${Object.keys(CLAUDE_GRANTS).filter((r) => r !== "notes").join(", ")} and write notes.`);
        console.log(`Token (shown once, expires in ${days} days):\n\n  ${t.secret}\n`);
        break;
      }
      case "token": {
        if (!values.user || !values.scopes) throw new Error("--user and --scopes are required");
        const u = await userId(db, values.user);
        const days = values.days ? Number(values.days) : 90;
        const t = await createToken(db, u.id, { name: values.name ?? "cli", scopes: values.scopes.split(","), expires_at: new Date(Date.now() + days * 86400_000) });
        console.log(`Token for @${u.handle} [${t.scopes.join(" ")}] (shown once):\n\n  ${t.secret}\n`);
        break;
      }
      case "password": {
        if (!values.user) throw new Error("--user is required");
        const u = await userId(db, values.user);
        await setPassword(db, u.id, await readPassword("New password: "));
        await db.deleteFrom("user_session").where("user_id", "=", u.id).execute();
        console.log(`Password updated for @${u.handle}; sessions signed out.`);
        break;
      }
      default:
        console.log("commands: bootstrap | create-agent | token | password");
        process.exitCode = command ? 1 : 0;
    }
  } finally {
    await pool.end();
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
