# metabolism

A self-hosted service for logging meals, exercise and body measurements, with
statistics and a REST + MCP API. An AI coach (Claude) can routinely read your
data and versioned goals, then leave tips.

**Status:** Phase 1 and most of Phase 2 from SPEC §18 are implemented:

* the server (REST + MCP);
* the dataset importer (FDC Foundation, SR Legacy and FNDDS, plus the Compendium);
* the web client;
* Docker deployment and CI.

OAuth 2.1 on `/mcp`, passkeys and the iOS app come next.

## Quick start (development)

```sh
pnpm install
docker compose -f deploy/compose.dev.yaml up -d        # Postgres on :5432
export DATABASE_URL='postgres://metabolism:metabolism@localhost:5432/metabolism_dev?sslmode=disable'
export TEST_DATABASE_URL=$DATABASE_URL
pnpm db:up                                              # migrations
pnpm datasets import --all                              # FDC (from LFS) + Compendium
pnpm --filter @metabolism/server cli bootstrap --handle me --timezone America/Los_Angeles
pnpm dev:server & pnpm dev:web                          # http://localhost:5173
pnpm --filter @metabolism/server cli create-agent --owner me   # @claude + an MCP token
pnpm typecheck && pnpm test
```

For production, see [`deploy/README.md`](deploy/README.md).

| Path | What |
|---|---|
| [`apps/server`](apps/server/README.md) | Fastify REST API (`/v1`, OpenAPI at `/v1/openapi.json`) and the MCP endpoint (`/mcp`) |
| [`apps/web`](apps/web/README.md) | Mobile-first React client |
| `packages/db` | dbmate migrations and generated Kysely types |
| `packages/nutrition` | Shared unit, quantity, energy, recipe and MET maths |
| `packages/api-contract` | Generated OpenAPI document (CI checks for drift) |
| [`datasets/`](datasets/README.md) | Pinned manifests, LFS-mirrored FDC archives, the fetch/verify/import CLI |
| [`deploy/`](deploy/README.md) | Dockerfile, Compose stack, Caddy, backups |

## Documents

* [`docs/SPEC.md`](docs/SPEC.md): product and technical specification (data
  model, API, stats, Claude integration, deployment, milestones, open
  questions).
* [`docs/research/usda-fdc.md`](docs/research/usda-fdc.md): deep dive into
  USDA FoodData Central: formats, missing data, schema traps, densities, API
  behaviour.
* [`docs/research/nutrition-databases.md`](docs/research/nutrition-databases.md):
  survey of other free nutrition and exercise databases and their licences.
* [`scripts/research/`](scripts/research/): the profiling scripts behind the
  FDC numbers. Run them with `python3 -I` on extracted FDC CSV releases.

Food composition data: U.S. Department of Agriculture, Agricultural Research
Service. FoodData Central, 2026. fdc.nal.usda.gov (CC0).
