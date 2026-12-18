# metabolism

A self-hosted service for logging meals, exercise and body measurements, with
honest statistics (every average says how much of it is actually known) and a
REST + MCP API, so an AI coach (Claude) can read your data and versioned goals
and leave tips.

* **Foods** from USDA FoodData Central (Foundation, SR Legacy, FNDDS; ~13.6k
  foods), your own foods from a nutrition label, recipes, and barcode lookups
  (USDA Branded via the FDC API, then Open Food Facts). Mass vs volume is
  handled explicitly: a food measured per 100 mL can't be logged in grams
  without a density.
* **Logging**: meals by slot with free-text amounts ("170 g", "¾ cup",
  "2 slices"), exercise from the 2024 Compendium of Physical Activities (MET ×
  your weight), weight and other body metrics.
* **Stats**: daily rows, 7/28/90-day summaries vs the previous window, weight
  trend (EWMA), static and adaptive TDEE, meal timing, top foods; coverage on
  every value.
* **Coach**: an MCP server at `/mcp` (OAuth 2.1) and a compact digest for
  LLMs. The `@claude` agent account can read and leave notes, but not change
  your logs unless you allow it. Every agent read and write is audited.

Design and rationale: [`docs/SPEC.md`](docs/SPEC.md),
[`docs/adr/0001-v1-decisions.md`](docs/adr/0001-v1-decisions.md), and the
research notes in [`docs/research/`](docs/research/).

## Layout

```
apps/server        Fastify REST API (/v1), MCP (/mcp), OAuth 2.1, serves the web build
apps/web           React web client (mobile-first)
packages/db        SQL migrations, migration runner, nutrient seed, Kysely types
packages/nutrition Pure math shared by server and web: units, quantities, coverage, recipes, BMR/TDEE
packages/api-contract  Generated OpenAPI 3.1 document
datasets/          Pinned manifests, nutrient mapping, the `datasets` import CLI
deploy/            Docker image, compose, nginx site, systemd unit, install script, backups
```

## Running it (production, this host)

```sh
sudo ./deploy/install.sh
```

This builds the `metabolism-server:local` image from the checkout, writes
`/opt/metabolism` (compose file and `.env`), installs the nginx site for
`https://metabolism.ratlab.rodent.club` and `metabolism.service` (runs
`docker compose up -d` at boot), and starts everything. On first start the
server creates the admin from `BOOTSTRAP_HANDLE`/`BOOTSTRAP_PASSWORD` (printed by
the script) plus the `@claude` agent, and imports the USDA datasets and the
Compendium in the background (about a minute). Re-run the script after pulling
changes.

* **Settings**: `/opt/metabolism/.env`. Set `FDC_API_KEY` to enable USDA
  Branded barcode lookups.
* **Backups**: the live database is in `/yotta/metabolism/postgres` and isn't
  backed up directly. A nightly `pg_dump -Fc` goes to
  `/yotta/storage/metabolism/backups`, which restic picks up.
  Restore: `docker exec -i metabolism_postgres pg_restore -U metabolism -d metabolism --clean < file.dump`.
* **Datasets**: `docker compose -f /opt/metabolism/compose.yaml run --rm datasets import --all`
  (re-running a pinned release is a no-op), `… datasets check-upstream`.
* **Connect Claude**: add a custom connector with the URL
  `https://metabolism.ratlab.rodent.club/mcp`, sign in, and choose `@claude`.
  Or create a 90-day `@claude` token under Settings → AI coach for a
  scheduled task. The `weekly_review` MCP prompt runs a review and writes at
  most three tips.

## Development

```sh
pnpm install
docker compose -f deploy/compose.dev.yaml up -d          # Postgres on 127.0.0.1:55432
export DATABASE_URL=postgres://metabolism:dev@127.0.0.1:55432/metabolism
pnpm datasets import --all                               # downloads into .cache/datasets
PORT=3998 BOOTSTRAP_HANDLE=me BOOTSTRAP_PASSWORD=devpassword123 pnpm dev
pnpm --filter @metabolism/web dev                        # http://localhost:5173
```

Tests: `pnpm -r test`. The server tests start Postgres 18 with
testcontainers (needs Node ≥ 24); on Node 22 point them at an existing
server with `TEST_DATABASE_URL=postgres://metabolism:dev@127.0.0.1:55432/postgres`.
`pnpm openapi` regenerates `packages/api-contract/openapi.json` (CI checks for
drift). The OpenAPI document is also served at `/v1/openapi.json`.

## Data sources and licences

Food composition data: U.S. Department of Agriculture, Agricultural Research
Service. FoodData Central, 2026. fdc.nal.usda.gov (CC0). Barcode data may come
from Open Food Facts (ODbL); it's fetched on demand and never committed here.
Exercise METs: Herrmann SD, et al. 2024 Adult Compendium of Physical
Activities. J Sport Health Sci. 2024;13(1):6-12. Fetched at import time and
stored unaltered; not redistributed in this repository.
