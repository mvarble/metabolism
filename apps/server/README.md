# @metabolism/server

Fastify + Kysely REST API (`/v1`, SPEC §9–11) and an MCP endpoint (`/mcp`, SPEC §12.3).

```sh
export DATABASE_URL='postgres://metabolism:metabolism@localhost:5432/metabolism_dev?sslmode=disable'
pnpm --filter @metabolism/db run up                      # migrations
pnpm datasets import --all                               # FDC + Compendium (see datasets/README.md)

# first user (admin); the password is prompted, or read from METABOLISM_PASSWORD
pnpm --filter @metabolism/server cli bootstrap --handle me --timezone America/Los_Angeles
# the Claude agent: default read grants + notes:write, and a 90-day token (printed once)
pnpm --filter @metabolism/server cli create-agent --owner me

pnpm dev:server                                          # http://localhost:8080
```

| Variable | Default | |
|---|---|---|
| `DATABASE_URL` | required | |
| `PORT` / `HOST` | `8080` / `0.0.0.0` | |
| `PUBLIC_URL` | `http://localhost:8080` | external URL; `https://` turns on Secure cookies |
| `COOKIE_SECURE` | from `PUBLIC_URL` | override |
| `SESSION_TTL_DAYS` | `30` | |
| `ENABLE_LOOKUPS` | `true` | barcode lookups against FDC Branded and Open Food Facts |
| `FDC_API_KEY` | unset | sent as `X-Api-Key` for barcode lookups (never committed) |
| `LOG_LEVEL` | `info` | |

## Layout

* `src/app.ts`: plugins (auth, CSRF, rate limits, idempotency, problem+json errors, sampled agent-read audit).
* `src/auth.ts`: sessions and PATs, and `authorize()`, the single authorization choke point (§5.1).
* `src/routes/*`: one module per area. `mcp.ts` wraps the REST routes in-process, so MCP
  tools get the same authorization, validation and audit.
* `src/services/*`: food math and search, meals, stats (§10), digest (§11), barcode lookup (§8.3).
* `test/`: vitest against a throwaway database (`TEST_DATABASE_URL` needs CREATEDB).
  `authz.test.ts` is the grant matrix.

## Using it from Claude

* **Scheduled task / script** (works today): call `GET /v1/users/@me/digest?format=markdown`
  and `POST /v1/users/@me/notes` with the agent's token, or point an MCP client at
  `https://<host>/mcp` with `Authorization: Bearer <token>`.
* **Custom connector** in Claude apps needs OAuth 2.1 on `/mcp`, which is the next step
  (the 401 already advertises `/.well-known/oauth-protected-resource`).

`pnpm --filter @metabolism/server openapi` regenerates `packages/api-contract/openapi.json`.
