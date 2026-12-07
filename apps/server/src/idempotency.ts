/**
 * Idempotency-Key support for writes (SPEC §9.1): a replay within 24 h returns the
 * original status and body; the same key with a different request is a 422.
 */
import { createHash } from "node:crypto";
import type { FastifyInstance } from "fastify";
import type { Database } from "./db.js";
import { badRequest, unprocessable } from "./errors.js";

const TTL_MS = 24 * 3600 * 1000;
const UNSAFE = new Set(["POST", "PUT", "PATCH", "DELETE"]);

declare module "fastify" {
  interface FastifyRequest {
    idempotency?: { principal: string; key: string; hash: string };
  }
}

export function registerIdempotency(app: FastifyInstance, db: Database) {
  app.addHook("preHandler", async (req, reply) => {
    const key = req.headers["idempotency-key"];
    if (!UNSAFE.has(req.method) || typeof key !== "string" || !req.auth) return;
    if (key.length < 8 || key.length > 200) throw badRequest("Idempotency-Key must be 8–200 characters");
    const principal = req.auth.tokenId ? `token:${req.auth.tokenId}` : `user:${req.auth.user.id}`;
    const path = req.url;
    const hash = createHash("sha256")
      .update(req.method + " " + path + "\n" + JSON.stringify(req.body ?? null) + "\n" + (req.headers["if-match"] ?? ""))
      .digest("hex");
    const prior = await db
      .selectFrom("idempotency_key")
      .selectAll()
      .where("principal", "=", principal)
      .where("key", "=", key)
      .executeTakeFirst();
    if (prior && Date.now() - prior.created_at.getTime() < TTL_MS) {
      if (prior.request_hash !== hash) {
        throw unprocessable("idempotency_key_reused", "This Idempotency-Key was used for a different request");
      }
      reply.header("idempotent-replayed", "true");
      const isProblem = prior.response_status >= 400;
      return reply
        .status(prior.response_status)
        .type(isProblem ? "application/problem+json; charset=utf-8" : "application/json; charset=utf-8")
        .send(prior.response_body == null ? undefined : JSON.stringify(prior.response_body));
    }
    if (prior) await db.deleteFrom("idempotency_key").where("principal", "=", principal).where("key", "=", key).execute();
    req.idempotency = { principal, key, hash };
  });

  app.addHook("onSend", async (req, reply, payload) => {
    const idem = req.idempotency;
    if (!idem || reply.statusCode >= 500 || reply.getHeader("idempotent-replayed")) return payload;
    let body: unknown = null;
    if (typeof payload === "string" && payload.length > 0) {
      try {
        body = JSON.parse(payload);
      } catch {
        body = null;
      }
    }
    await db
      .insertInto("idempotency_key")
      .values({
        principal: idem.principal,
        key: idem.key,
        method: req.method,
        path: req.url,
        request_hash: idem.hash,
        response_status: reply.statusCode,
        response_body: body === null ? null : JSON.stringify(body),
      })
      .onConflict((oc) => oc.columns(["principal", "key"]).doNothing())
      .execute();
    return payload;
  });
}

export async function purgeIdempotencyKeys(db: Database): Promise<number> {
  const r = await db.deleteFrom("idempotency_key").where("created_at", "<", new Date(Date.now() - TTL_MS)).executeTakeFirst();
  return Number(r.numDeletedRows);
}
