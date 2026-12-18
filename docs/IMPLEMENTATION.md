# Implementation log

Working notes for building SPEC.md. Decisions that resolve SPEC §19 open
questions are recorded in `docs/adr/`.

## Decisions taken (owner said "don't ask, assume")

* Stack: TypeScript, Node 24 (image) / Node ≥22 (dev), pnpm workspace,
  Fastify 5 + Zod, Kysely + pg, React + Vite. (SPEC §4.2, §19.1)
* Migrations: dbmate-format `.sql` files in `packages/db/migrations`, applied
  by a small built-in runner (`schema_migrations` table, dbmate-compatible) so
  the image doesn't need the dbmate binary.
* TLS/proxy: host nginx (not Caddy). The server image also serves the built
  web client, so one container covers `server` + `web`.
* Compendium (§19.7): not committed. The datasets CLI fetches the per-heading
  HTML tables from pacompendium.com at import time and caches them in
  `.cache/datasets`.
* Agent write scope (§19.3): default grants per §12.2 (notes:write only).
* Goals (§19.4): pure text in v1.
* Units (§19.5): US customary. Display (§19.9): kcal and kg.
* Branded (§19.6): lazy barcode lookups only.
* Duet (§19.2): MCP + OAuth 2.1 built (path A); PATs work for path B.
* Passkeys: deferred (phase 3); password + PAT + OAuth.
* iOS: out of scope here.

## Progress

- [x] Workspace skeleton, ADR (docs/adr/0001-v1-decisions.md)
- [x] packages/nutrition (+ tests)
- [x] packages/db migrations + runner (dev DB: docker `metabolism_dev_pg` on 127.0.0.1:55432, `packages/db/reset-dev.sh`)
- [x] datasets CLI: manifests, fetch/verify, FDC import, Compendium import
- [x] server: auth, grants, users, tokens, audit
- [x] server: foods, recipes, barcode lookup
- [x] server: meals, exercise, body, notes, goals
- [x] server: stats, digest, export
- [x] server: MCP + OAuth 2.1
- [x] web client
- [x] Docker image, deploy update, bootstrap
- [x] tests green (92); deployment = owner runs `sudo deploy/install.sh`

## Testing

`TEST_DATABASE_URL=postgres://metabolism:dev@127.0.0.1:55432/postgres pnpm -r test` (Node 22 locally; without TEST_DATABASE_URL the server tests start a testcontainers Postgres, which needs Node ≥ 24).
