import cookie from "@fastify/cookie";
import rateLimit from "@fastify/rate-limit";
import swagger from "@fastify/swagger";
import Fastify, { type FastifyInstance, type FastifyServerOptions } from "fastify";
import {
  hasZodFastifySchemaValidationErrors,
  jsonSchemaTransform,
  serializerCompiler,
  validatorCompiler,
  type ZodTypeProvider,
} from "fastify-type-provider-zod";
import { authenticate, safeEqual } from "./auth.js";
import { auditAgentRead } from "./audit.js";
import type { Config } from "./config.js";
import type { Database } from "./db.js";
import { forbidden, Problem } from "./errors.js";
import { registerIdempotency } from "./idempotency.js";
import { authRoutes } from "./routes/auth.js";
import { exerciseRoutes } from "./routes/exercise.js";
import { foodRoutes } from "./routes/foods.js";
import { goalRoutes } from "./routes/goals.js";
import { mealRoutes } from "./routes/meals.js";
import { INTERNAL_HEADER, INTERNAL_SECRET, mcpRoutes } from "./routes/mcp.js";
import { noteRoutes } from "./routes/notes.js";
import { opsRoutes } from "./routes/ops.js";
import { statsRoutes } from "./routes/stats.js";

export interface AppDeps {
  db: Database;
  config: Config;
}

declare module "fastify" {
  interface FastifyInstance {
    deps: AppDeps;
  }
  interface FastifyRequest {
    /** owner whose data this request touched (for audit) */
    ownerId?: string;
  }
}

const UNSAFE = new Set(["POST", "PUT", "PATCH", "DELETE"]);

export async function buildApp(deps: AppDeps, opts: FastifyServerOptions = {}): Promise<FastifyInstance> {
  const app = Fastify({
    logger: opts.logger ?? { level: deps.config.logLevel, redact: ["req.headers.authorization", "req.headers.cookie"] },
    trustProxy: true,
    bodyLimit: 2 * 1024 * 1024,
    ...opts,
  }).withTypeProvider<ZodTypeProvider>();

  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);
  app.decorate("deps", deps);
  app.decorateRequest("auth", null);

  await app.register(swagger, {
    openapi: {
      openapi: "3.1.0",
      info: { title: "metabolism API", version: "1.0.0", description: "Meal, exercise and body logging with statistics (see docs/SPEC.md §9)." },
      components: {
        securitySchemes: {
          bearer: { type: "http", scheme: "bearer" },
          session: { type: "apiKey", in: "cookie", name: "metabolism_session" },
        },
      },
      security: [{ bearer: [] }, { session: [] }],
    },
    transform: jsonSchemaTransform,
  });
  await app.register(cookie);

  // Authentication on every request; CSRF for cookie sessions on unsafe methods.
  app.addHook("onRequest", async (req) => {
    req.auth = await authenticate(deps.db, req);
    if (req.auth?.via === "session" && UNSAFE.has(req.method)) {
      const sent = req.headers["x-csrf-token"];
      if (typeof sent !== "string" || !req.auth.csrfToken || !safeEqual(sent, req.auth.csrfToken)) {
        throw forbidden("Missing or invalid X-CSRF-Token header");
      }
    }
  });

  await app.register(rateLimit, {
    hook: "preHandler",
    allowList: (req) => req.headers[INTERNAL_HEADER] === INTERNAL_SECRET,
    timeWindow: "1 hour",
    keyGenerator: (req) => (req.auth?.tokenId ? `t:${req.auth.tokenId}` : req.auth ? `u:${req.auth.user.id}` : `ip:${req.ip}`),
    max: (req) => (req.auth?.user.kind === "agent" ? 600 : req.auth ? 20_000 : 300),
    errorResponseBuilder: (_req, ctx) =>
      new Problem(429, "rate_limited", "Too many requests", `Rate limit exceeded; retry after ${Math.ceil(ctx.ttl / 1000)} s`),
  });

  registerIdempotency(app, deps.db);

  app.addHook("onResponse", async (req, reply) => {
    if (req.auth?.user.kind === "agent" && req.method === "GET" && reply.statusCode < 400 && req.ownerId) {
      await auditAgentRead(deps.db, req).catch((err) => req.log.warn({ err }, "audit failed"));
    }
  });

  app.setErrorHandler((err, req, reply) => {
    let problem: Problem;
    if (err instanceof Problem) problem = err;
    else if (hasZodFastifySchemaValidationErrors(err)) {
      problem = new Problem(400, "validation", "Invalid request", "The request did not match the schema", {
        errors: err.validation.map((v) => ({
          path: [err.validationContext, ...(v.instancePath ? v.instancePath.split("/").filter(Boolean) : [])].join("."),
          message: v.message,
        })),
      });
    } else if ((err as { code?: string }).code === "FST_ERR_CTP_INVALID_JSON_BODY" || (err as { code?: string }).code === "FST_ERR_CTP_EMPTY_JSON_BODY") {
      problem = new Problem(400, "invalid_json", "Invalid JSON", (err as Error).message);
    } else if ((err as { code?: string }).code === "FST_ERR_CTP_INVALID_MEDIA_TYPE") {
      problem = new Problem(415, "unsupported_media_type", "Unsupported media type", "Send application/json");
    } else if ((err as { statusCode?: number }).statusCode === 429 || err instanceof Problem) {
      problem = err as Problem;
    } else if ((err as { code?: string }).code === "23505") {
      problem = new Problem(409, "duplicate", "Conflict", "A record with these identifiers already exists");
    } else {
      req.log.error({ err }, "unhandled error");
      problem = new Problem(500, "internal", "Internal server error");
    }
    const body = problem.body();
    if (problem.status === 429) reply.header("retry-after", reply.getHeader("retry-after") ?? "60");
    reply.status(problem.status).type("application/problem+json; charset=utf-8").send(body);
  });

  app.setNotFoundHandler((req, reply) => {
    reply.status(404).type("application/problem+json; charset=utf-8").send(new Problem(404, "not_found", "Not found", `No route ${req.method} ${req.url.split("?")[0]}`).body());
  });

  await app.register(opsRoutes);
  await app.register(authRoutes, { prefix: "/v1" });
  await app.register(goalRoutes, { prefix: "/v1" });
  await app.register(foodRoutes, { prefix: "/v1" });
  await app.register(mealRoutes, { prefix: "/v1" });
  await app.register(exerciseRoutes, { prefix: "/v1" });
  await app.register(noteRoutes, { prefix: "/v1" });
  await app.register(statsRoutes, { prefix: "/v1" });
  await app.register(mcpRoutes);

  app.get("/v1/openapi.json", { schema: { hide: true } }, async () => app.swagger());

  return app;
}
