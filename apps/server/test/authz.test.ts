/**
 * The authorization matrix (SPEC §13): every resource × level × principal kind.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { can, RESOURCES, type AuthContext, type Level, type Resource } from "../src/auth.js";
import { setGrants } from "../src/services/users.js";
import { call, setup, type Env } from "./helpers.js";

let env: Env;
beforeAll(async () => {
  env = await setup("mtest_authz");
});
afterAll(async () => env?.close());

function ctx(userId: string, scopes: string[], kind: "human" | "agent" = "human"): AuthContext {
  return {
    user: { id: userId, handle: "x", display_name: "x", kind, timezone: "UTC", is_admin: false },
    via: "token",
    tokenId: null,
    sessionId: null,
    scopes: new Set(scopes),
    csrfToken: null,
  };
}

const LEVELS: Level[] = ["read", "write"];
const all = RESOURCES.flatMap((r) => [`${r}:read`, `${r}:write`]);

describe("authorize()", () => {
  it("owner with full scopes can do everything on own data", async () => {
    for (const r of RESOURCES) for (const l of LEVELS) expect(await can(env.db, ctx(env.users.owner.id, all), env.users.owner.id, r, l)).toBe(true);
  });

  it("owner token without the scope is refused; write scope implies read", async () => {
    const o = env.users.owner.id;
    for (const r of RESOURCES) {
      expect(await can(env.db, ctx(o, []), o, r, "read")).toBe(false);
      expect(await can(env.db, ctx(o, [`${r}:read`]), o, r, "write")).toBe(false);
      expect(await can(env.db, ctx(o, [`${r}:write`]), o, r, "read")).toBe(true);
    }
  });

  it("grantee without grants is refused everything", async () => {
    for (const r of RESOURCES) for (const l of LEVELS) expect(await can(env.db, ctx(env.users.friend.id, all), env.users.owner.id, r, l)).toBe(false);
  });

  it("grants work per resource and level, and need a matching token scope", async () => {
    const o = env.users.owner.id;
    const g = env.users.claude.id;
    await setGrants(env.db, o, g, { meals: "read", notes: "write" }, null, o);
    const cases: [Resource, Level, boolean][] = [
      ["meals", "read", true],
      ["meals", "write", false],
      ["notes", "read", true],
      ["notes", "write", true],
      ["body", "read", false],
      ["goals", "read", false],
    ];
    for (const [r, l, expected] of cases) expect(await can(env.db, ctx(g, all, "agent"), o, r, l), `${r}:${l}`).toBe(expected);
    // A grant isn't enough without the scope on the credential.
    expect(await can(env.db, ctx(g, ["notes:write"], "agent"), o, "meals", "read")).toBe(false);
  });

  it("expired grants are ignored", async () => {
    const o = env.users.owner.id;
    const g = env.users.friend.id;
    await setGrants(env.db, o, g, { goals: "write" }, new Date(Date.now() - 1000), o);
    expect(await can(env.db, ctx(g, all), o, "goals", "read")).toBe(false);
    await setGrants(env.db, o, g, { goals: "write" }, new Date(Date.now() + 3600_000), o);
    expect(await can(env.db, ctx(g, all), o, "goals", "write")).toBe(true);
    await setGrants(env.db, o, g, {}, null, o);
    expect(await can(env.db, ctx(g, all), o, "goals", "read")).toBe(false);
  });
});

describe("HTTP authorization", () => {
  it("401 without credentials, 401 with a bad token", async () => {
    const res = await env.app.inject({ method: "GET", url: "/v1/users/me" });
    expect(res.statusCode).toBe(401);
    expect(res.headers["content-type"]).toContain("application/problem+json");
    expect((await call(env, "mtb_nope", "GET", "/v1/users/me")).status).toBe(401);
  });

  it("403 for another user's data without a grant, 404 for unknown users", async () => {
    expect((await call(env, "friend", "GET", "/v1/users/@owner/meals")).status).toBe(403);
    expect((await call(env, "friend", "GET", "/v1/users/@nobody/meals")).status).toBe(404);
  });

  it("only the owner manages grants; grants show up in accessible", async () => {
    expect((await call(env, "friend", "PUT", `/v1/users/@owner/grants/@friend`, { resources: { meals: "write" } })).status).toBe(403);
    const r = await call(env, "owner", "PUT", `/v1/users/me/grants/@friend`, { resources: { meals: "read", body: "read" } });
    expect(r.status).toBe(200);
    const acc = await call(env, "friend", "GET", "/v1/users/me/accessible");
    expect(acc.json.owners).toEqual([expect.objectContaining({ handle: "owner", resources: { meals: "read", body: "read" } })]);
    expect((await call(env, "friend", "GET", "/v1/users/@owner/meals")).status).toBe(200);
    expect((await call(env, "friend", "POST", "/v1/users/@owner/meals", { occurred_at: "2026-12-01T12:00:00Z", items: [] })).status).toBe(403);
    // grant changes are audited
    const audit = await call(env, "owner", "GET", "/v1/users/me/audit");
    expect(audit.json.events.map((e: any) => e.action)).toContain("grant.set");
    expect((await call(env, "owner", "DELETE", `/v1/users/me/grants/@friend`)).status).toBe(204);
    expect((await call(env, "friend", "GET", "/v1/users/@owner/meals")).status).toBe(403);
  });

  it("a PAT can't mint a token with scopes it lacks", async () => {
    const { secret } = await import("../src/services/users.js").then((m) => m.createToken(env.db, env.users.friend.id, { name: "narrow", scopes: ["meals:read"] }));
    const r = await call(env, secret, "POST", "/v1/tokens", { name: "wider", scopes: ["meals:write"] });
    expect(r.status).toBe(403);
    const ok = await call(env, secret, "POST", "/v1/tokens", { name: "same", scopes: ["meals:read"] });
    expect(ok.status).toBe(201);
    expect(ok.json.secret).toMatch(/^mtb_/);
  });

  it("revoked tokens stop working", async () => {
    const t = await call(env, "owner", "POST", "/v1/tokens", { name: "temp", scopes: ["meals:read"] });
    expect((await call(env, t.json.secret, "GET", "/v1/users/me")).status).toBe(200);
    expect((await call(env, "owner", "DELETE", `/v1/tokens/${t.json.id}`)).status).toBe(204);
    expect((await call(env, t.json.secret, "GET", "/v1/users/me")).status).toBe(401);
  });
});

describe("sessions and CSRF", () => {
  it("logs in with a password, requires X-CSRF-Token for writes, logs out", async () => {
    const bad = await env.app.inject({ method: "POST", url: "/v1/auth/login", payload: { handle: "owner", password: "wrong password!" } });
    expect(bad.statusCode).toBe(401);
    const login = await env.app.inject({ method: "POST", url: "/v1/auth/login", payload: { handle: "@Owner", password: "correct horse battery" } });
    expect(login.statusCode).toBe(200);
    const cookie = login.cookies.find((c) => c.name === "metabolism_session")!;
    expect(cookie.httpOnly).toBe(true);
    expect(cookie.sameSite).toBe("Lax");
    const csrf = login.json().csrf_token as string;
    const headers = { cookie: `metabolism_session=${cookie.value}` };

    const me = await env.app.inject({ method: "GET", url: "/v1/users/me", headers });
    expect(me.json().via).toBe("session");
    expect(me.json().csrf_token).toBe(csrf);

    const noCsrf = await env.app.inject({ method: "PATCH", url: "/v1/users/me", headers, payload: { display_name: "O" } });
    expect(noCsrf.statusCode).toBe(403);
    const withCsrf = await env.app.inject({ method: "PATCH", url: "/v1/users/me", headers: { ...headers, "x-csrf-token": csrf }, payload: { display_name: "O" } });
    expect(withCsrf.statusCode).toBe(200);

    const out = await env.app.inject({ method: "POST", url: "/v1/auth/logout", headers: { ...headers, "x-csrf-token": csrf } });
    expect(out.statusCode).toBe(204);
    expect((await env.app.inject({ method: "GET", url: "/v1/users/me", headers })).statusCode).toBe(401);
  });

  it("agents can't log in with a password", async () => {
    const r = await env.app.inject({ method: "POST", url: "/v1/auth/login", payload: { handle: "claude", password: "whatever-long" } });
    expect(r.statusCode).toBe(401);
  });
});
