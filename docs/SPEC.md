# Metabolism: product and technical specification

| | |
|---|---|
| Status | **v0.1 implemented** (2026-12-18): phases 0–2 and most of 3; open questions settled in [`adr/0001-v1-decisions.md`](adr/0001-v1-decisions.md) |
| Scope | Monorepo: REST server, PostgreSQL schema, dataset tooling, Docker deployment, web client, (later) iOS client |
| Companion docs | [`research/usda-fdc.md`](research/usda-fdc.md), [`research/nutrition-databases.md`](research/nutrition-databases.md) |

Keywords **MUST**, **SHOULD** and **MAY** are used in the RFC 2119 sense.
Sections marked **[Decision]** record a choice and why it was made. Sections
marked **[Open]** need the owner's input; they're collected in §19.

---

## 1. Purpose

A self-hosted service for **logging meals, exercise and body measurements**
and **computing statistics** on them. It has to work well for two kinds of
client:

1. **Humans**, through a web form client (and later iOS) for fast logging and
   dashboards.
2. **An AI coach.** Claude (Claude Duet or a scheduled Claude task) regularly
   reads the owner's data, compares it with the owner's **goals** (a versioned
   free-text field), and writes back tips.

### 1.1 Goals

* G1. Log a meal in a few seconds from search, recent foods, barcode or a
  saved recipe, in grams, millilitres or household portions.
* G2. Nutrient data seeded from **USDA FoodData Central** (FDC), with full
  provenance, and extensible to other sources.
* G3. Correct handling of **per-mass vs per-volume** nutrient densities. A
  food's nutrient columns are empty when the source doesn't provide them,
  never zero-filled.
* G4. Multi-user with **delegated access**. User A can grant user B (human or
  agent) scoped read or write access to A's data.
* G5. Statistics that are honest about missing data, through a compact
  "digest" designed for LLM consumption.
* G6. Reproducible dataset ingestion: pinned, checksummed releases, with Git
  LFS mirrors where upstream links aren't durable.
* G7. Easy to run: `docker compose up` on a small VPS or home server.

### 1.2 Non-goals (v1)

* Social features, public profiles, feeds.
* Medical advice or clinical decision support. The coach gives lifestyle
  tips only.
* Real-time device streaming. Device data (Apple Health etc.) is imported in
  batches.
* Recipe *scraping* from websites.
* Micronutrient recommendations (DRI targets) beyond a static reference table
  (v2).

---

## 2. Actors and use cases

| Actor | Kind | Typical permissions |
|---|---|---|
| **Owner** (Matthew) | human | Everything on own data. Admin of the instance. |
| **Claude** | agent user | `read` on owner's meals, exercise, body, goals, profile. `write` on `notes` only. |
| Partner / dietitian | human | `read` on selected resources, optionally `write` on meals (e.g. a partner logs a shared dinner). |
| **Importer** | system | Writes the global food catalogue. No access to personal data. |

### Key use cases

* **UC1. Quick log.** Owner opens the web app, types "greek yog", picks
  "Yogurt, Greek, plain, whole milk" from recents, enters "170 g" or
  "¾ cup", and saves. The entry gets the current time and the user's time
  zone.
* **UC2. Barcode.** Owner scans or types a GTIN. The server looks in its local
  catalogue, then the FDC API, then Open Food Facts, and caches the result as
  a food with provenance.
* **UC3. Recipe.** Owner defines "Overnight oats" from ingredients and logs
  "1 serving" or "320 g".
* **UC4. Exercise.** Owner logs "Running, 10 km/h, 42 min" (a Compendium
  activity). The server computes kcal from the MET value and the owner's
  latest body mass. Alternatively an Apple Health workout is imported with
  device kcal.
* **UC5. Goals.** Owner edits their goals text ("Lose 4 kg by March without
  dropping protein below 140 g/day; fewer late-night snacks"). Each save
  creates a new version, and old versions stay readable.
* **UC6. Coach check-in.** On a schedule, Claude calls the digest
  (`GET /v1/users/{owner}/digest?days=14`) and the current goals, then
  writes a note (`POST /v1/users/{owner}/notes`) with 1–3 concrete tips that
  reference the goal version they were based on. Owner sees the notes in the
  web app (and in Duet, if Duet is the caller).
* **UC7. Stats.** Owner views daily and weekly energy in/out, macro split,
  protein per kg, fiber, sodium, meal timing, weight trend, and estimated
  energy balance.

---

## 3. Conventions

### 3.1 Units **[Decision]**

| Quantity | Storage unit | Type |
|---|---|---|
| Mass | gram (g) | `numeric(12,4)` |
| Volume | millilitre (mL) | `numeric(12,4)` |
| Energy | kilocalorie (kcal). kJ is computed for display (× 4.184) | `numeric(10,3)` |
| Nutrient amounts | the nutrient's canonical unit (g, mg, µg, IU) | `numeric(14,6)` |
| Nutrient density | **per 100 g** and/or **per 100 mL** | `numeric(14,6)` |
| Density | g/mL | `numeric(8,5)` |
| Duration | seconds | `integer` |
| Body mass | kg | `numeric(6,3)` |

Per-100 basis was chosen to match every upstream source (FDC, OFF, national
tables) and to avoid very small decimals. The API accepts and returns other
units through explicit conversion (§7.4).

### 3.2 Time

* Every event stores `occurred_at timestamptz` **and** `local_date date` +
  `tz text` (IANA) captured when it's written. Day-level statistics group on
  `local_date`, so a meal eaten at 23:30 in Tokyo stays on that Tokyo day
  after you fly home.
* The API takes and returns RFC 3339 timestamps with an offset. A bare date
  means a local date.
* Each user has a default `timezone`. Clients SHOULD send the device's time
  zone with each write.

### 3.3 Identifiers

* Primary keys are UUIDv7 (`uuid`), which sort by time and are safe to expose.
* External identifiers (FDC `fdc_id`, GTIN, OFF code, Compendium code) live in
  alias tables, never as primary keys.
* Users can be addressed as `me`, by UUID, or by `@handle` in paths.

### 3.4 Missing data

`NULL` means unknown. Aggregations MUST NOT treat `NULL` as 0. Every
aggregate nutrient value comes with a **coverage** figure (§10.2).

---

## 4. Architecture

```
                 ┌──────────────┐     ┌──────────────┐
  Browser ──────▶│  web (SPA)   │     │ iOS (later)  │
                 └──────┬───────┘     └──────┬───────┘
                        │ HTTPS (JSON, OpenAPI 3.1)
                        ▼                    ▼
               ┌─────────────────────────────────────┐
  Claude ─MCP─▶│  server: REST /v1  +  MCP /mcp      │◀── OAuth 2.1 / PATs
  (Duet,       │  ├─ auth & grants                    │
   scheduled   │  ├─ food catalogue & search          │
   tasks)      │  ├─ logging (meals, exercise, body)  │
               │  ├─ stats & digest                   │
               │  └─ lookup adapters (FDC API, OFF)   │
               └───────────────┬─────────────────────┘
                               │ SQL
                       ┌───────▼────────┐        ┌───────────────────────┐
                       │ PostgreSQL 18  │◀───────│ datasets CLI (one-shot│
                       │ (pg_trgm,      │  COPY  │ job): fetch → verify →│
                       │  unaccent)     │        │ stage → transform →   │
                       └────────────────┘        │ publish               │
                                                 └───────────┬───────────┘
                                                             │ HTTPS / Git LFS
                                                   FDC, OFF, Compendium, …
```

### 4.1 Monorepo layout

```
metabolism/
├── apps/
│   ├── server/              # REST + MCP server
│   ├── web/                 # web client (forms + dashboards)
│   └── ios/                 # later: SwiftUI client (Xcode project, not in the JS workspace)
├── packages/
│   ├── db/                  # SQL migrations (dbmate), seed data, generated DB types
│   ├── api-contract/        # OpenAPI 3.1 document (generated from server), generated TS client
│   ├── nutrition/           # pure functions: unit conversion, basis resolution, energy, recipe math
│   └── config/              # shared tsconfig / eslint / prettier
├── datasets/
│   ├── manifests/           # one JSON manifest per pinned upstream release (url, sha256, licence…)
│   ├── archives/            # Git LFS: mirrored upstream archives (only redistributable, stable ones)
│   ├── mappings/            # hand-curated CSVs: canonical nutrients, FAO density matches, unit aliases
│   └── cli/                 # `datasets` CLI: fetch, verify, stage, transform, publish
├── deploy/
│   ├── compose.yaml         # postgres, server, web, caddy, backup
│   ├── compose.dev.yaml
│   ├── docker/              # Dockerfiles
│   └── caddy/Caddyfile
├── scripts/
│   └── research/            # one-off analysis scripts (Python), e.g. FDC profiling
├── docs/
│   ├── SPEC.md
│   ├── research/
│   └── adr/                 # architecture decision records, one per [Decision] that changes
├── .gitattributes           # LFS rules for datasets/archives/**
├── package.json, pnpm-workspace.yaml
└── README.md
```

### 4.2 Technology stack **[Decision, Open: confirm]**

| Concern | Choice | Rationale / alternatives |
|---|---|---|
| Language | **TypeScript** (Node 24 LTS) on the server, web and dataset CLI | One language for server, web and shared nutrition math. Request/response types are shared with the web client. *Alternative:* Python 3.13 + FastAPI + SQLAlchemy, which is also good. Pick one before the first code lands. |
| Workspace | **pnpm workspaces** | Simple and fast. Turborepo only if build times call for it. |
| HTTP | **Fastify 5** + `@fastify/swagger` + Zod type provider | Schema-first. OpenAPI 3.1 is generated from route schemas. |
| SQL | **Kysely** (typed query builder) + types generated from the DB | Hand-written SQL for stats. No heavy ORM. |
| Migrations | **dbmate** (plain `.sql` up/down) | Language-agnostic and readable. The DB schema belongs to the repo, not the ORM. |
| DB | **PostgreSQL 18** with `pg_trgm`, `unaccent`, `btree_gist` | Relational, as the owner requires. Full-text and trigram search for foods. |
| MCP | `@modelcontextprotocol/sdk`, Streamable HTTP transport at `/mcp` | Same service layer as REST (§12). |
| Web | **React + Vite + TanStack Query + React Hook Form**, generated API client | Forms first. Charts with a small library (e.g. Observable Plot / visx). |
| iOS | SwiftUI + `swift-openapi-generator` client, HealthKit | Later phase. |
| Tests | Vitest, Testcontainers (Postgres), Playwright (web) | |
| Containers | Docker, Compose v2 | §15. |

---

## 5. Data model

The schema is split into **catalogue** (global, shared foods and exercises),
**personal** (owned by a user), and **access** (users, credentials, grants).
DDL below is normative in intent. Exact names may change in migrations, but
the semantics must not.

### 5.1 Users, credentials, access

```sql
CREATE TYPE user_kind AS ENUM ('human', 'agent', 'system');

CREATE TABLE app_user (
  id            uuid PRIMARY KEY,
  handle        citext UNIQUE NOT NULL,          -- '@matthew', '@claude'
  display_name  text NOT NULL,
  kind          user_kind NOT NULL DEFAULT 'human',
  timezone      text NOT NULL DEFAULT 'UTC',      -- IANA
  is_admin      boolean NOT NULL DEFAULT false,
  created_at    timestamptz NOT NULL DEFAULT now(),
  disabled_at   timestamptz
);

-- Physiological profile used for BMR / MET math. Personal, versionless (history lives in body_measurement).
CREATE TABLE user_profile (
  user_id        uuid PRIMARY KEY REFERENCES app_user(id) ON DELETE CASCADE,
  sex_for_bmr    text CHECK (sex_for_bmr IN ('male','female')),  -- nullable; only used by BMR equations
  birth_date     date,
  height_cm      numeric(5,1),
  activity_level text CHECK (activity_level IN ('sedentary','light','moderate','active','very_active')),
  updated_at     timestamptz NOT NULL DEFAULT now()
);

-- Human login. Passkeys preferred, password optional.
CREATE TABLE credential_password (
  user_id    uuid PRIMARY KEY REFERENCES app_user(id) ON DELETE CASCADE,
  hash       text NOT NULL,            -- argon2id
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE credential_passkey (
  id            uuid PRIMARY KEY,
  user_id       uuid NOT NULL REFERENCES app_user(id) ON DELETE CASCADE,
  credential_id bytea UNIQUE NOT NULL,
  public_key    bytea NOT NULL,
  sign_count    bigint NOT NULL DEFAULT 0,
  created_at    timestamptz NOT NULL DEFAULT now()
);

-- Personal access tokens (agents, scripts) and OAuth-issued tokens share this table.
CREATE TABLE api_token (
  id           uuid PRIMARY KEY,
  user_id      uuid NOT NULL REFERENCES app_user(id) ON DELETE CASCADE,  -- the *acting* user
  name         text NOT NULL,
  token_hash   bytea UNIQUE NOT NULL,            -- sha256 of the secret; secret shown once
  scopes       text[] NOT NULL,                  -- e.g. {'meals:read','notes:write'}
  oauth_client text,                             -- non-null when issued via OAuth
  expires_at   timestamptz,
  last_used_at timestamptz,
  revoked_at   timestamptz,
  created_at   timestamptz NOT NULL DEFAULT now()
);

CREATE TYPE resource AS ENUM ('profile','goals','meals','exercise','body','notes','foods','stats');
CREATE TYPE access_level AS ENUM ('read','write');   -- write implies read

-- "grantee may act on owner's <resource> at <level>"
CREATE TABLE access_grant (
  owner_id    uuid NOT NULL REFERENCES app_user(id) ON DELETE CASCADE,
  grantee_id  uuid NOT NULL REFERENCES app_user(id) ON DELETE CASCADE,
  resource    resource NOT NULL,
  level       access_level NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  created_by  uuid NOT NULL REFERENCES app_user(id),
  expires_at  timestamptz,
  PRIMARY KEY (owner_id, grantee_id, resource),
  CHECK (owner_id <> grantee_id)
);
```

**Authorization rule.** A request by acting user **U** with token scopes
**S** on owner **O**'s resource **R** at level **L** is allowed iff

1. the scope `R:L` (or `R:write` when L = read) is in **S** (session cookies
   carry all scopes), **and**
2. `U = O`, **or** there is an unexpired `access_grant(O, U, R, level ≥ L)`.

`stats` is a derived resource: reading stats requires `stats:read`, and the
stats exclude any resource the caller can't read. For example, a grantee with
`meals` but not `body` gets energy intake but no weight trend.

The authorization check lives in one service-layer function, `authorize(ctx,
owner, resource, level)`, which every route and MCP tool calls. Postgres
row-level security MAY be added later as defence in depth. It is **not** the
primary mechanism, so that grant logic stays in one testable place.

### 5.2 Goals (versioned text) **[Decision]**

```sql
CREATE TABLE goal_version (
  user_id     uuid NOT NULL REFERENCES app_user(id) ON DELETE CASCADE,
  version     integer NOT NULL CHECK (version >= 1),
  body        text NOT NULL,                     -- markdown, free text
  change_note text,                              -- optional "why I changed it"
  created_at  timestamptz NOT NULL DEFAULT now(),
  created_by  uuid NOT NULL REFERENCES app_user(id),
  PRIMARY KEY (user_id, version)
);
```

* Append-only: no UPDATE or DELETE through the API. The current goal is
  `max(version)`.
* Writes use **optimistic concurrency**. `PUT /goals` requires
  `If-Match: "<current version>"` (or `base_version` in the body) and returns
  `409` if someone else saved first. This stops two clients, such as the web
  app and an agent, from silently overwriting each other.
* Agents normally get `goals:read` only. Notes that reference goals record
  `goal_version` so a tip can be read in the context it was written for.
* *(v2, optional)* `goal_target` rows (nutrient code, min/max, period) parsed
  from or alongside the text, for adherence charts. The text stays the source
  of truth.

### 5.3 Data provenance

```sql
CREATE TABLE data_source (
  id          text PRIMARY KEY,                   -- 'fdc', 'off', 'compendium', 'fao_density', 'user'
  name        text NOT NULL,
  licence     text NOT NULL,                      -- 'CC0-1.0', 'ODbL-1.0', ...
  attribution text,
  homepage    text
);

CREATE TABLE dataset_release (
  id            uuid PRIMARY KEY,
  source_id     text NOT NULL REFERENCES data_source(id),
  name          text NOT NULL,                    -- 'foundation_food_csv_2026-10-29'
  released_on   date,
  manifest      jsonb NOT NULL,                   -- copy of datasets/manifests/<name>.json
  sha256        text NOT NULL,
  imported_at   timestamptz NOT NULL DEFAULT now(),
  importer_git  text NOT NULL,                    -- git sha of the importer
  stats         jsonb NOT NULL                    -- row counts, coverage report
);
```

### 5.4 Nutrient catalogue

```sql
CREATE TABLE nutrient (
  id          smallint PRIMARY KEY,
  code        text UNIQUE NOT NULL,      -- 'energy', 'protein', 'fat', 'sat_fat', 'fiber', 'sodium', ...
  name        text NOT NULL,
  unit        text NOT NULL CHECK (unit IN ('kcal','g','mg','ug','IU')),
  category    text NOT NULL,             -- 'energy','macro','lipid','carb','mineral','vitamin','other'
  sort_order  smallint NOT NULL,
  is_core     boolean NOT NULL DEFAULT false   -- shown by default, included in digest
);

-- How each upstream nutrient maps onto a canonical one, in priority order.
CREATE TABLE nutrient_source_map (
  nutrient_id    smallint NOT NULL REFERENCES nutrient(id),
  source_id      text NOT NULL REFERENCES data_source(id),
  source_key     text NOT NULL,          -- FDC nutrient.id (e.g. '2048'), FDC nutrient_nbr for FNDDS, OFF key ('proteins')
  key_kind       text NOT NULL,          -- 'fdc_id' | 'fdc_nbr' | 'off_key'
  priority       smallint NOT NULL,      -- lower wins
  factor         numeric NOT NULL DEFAULT 1,  -- unit conversion into nutrient.unit
  PRIMARY KEY (source_id, key_kind, source_key)
);
```

The seed lives in `datasets/mappings/nutrients.csv`; Appendix A lists the
core set. Energy priority for FDC: `2048` (Atwater specific) → `1008` →
`2047` (Atwater general) → computed (§7.2).

### 5.5 Foods **[Decision: immutable, versioned rows]**

```sql
CREATE TYPE food_kind  AS ENUM ('generic','branded','survey','recipe','custom');
CREATE TYPE food_basis AS ENUM ('mass','volume');   -- the basis the source reported nutrients on

CREATE TABLE food (
  id                 uuid PRIMARY KEY,
  kind               food_kind NOT NULL,
  name               text NOT NULL,
  brand              text,
  category           text,
  owner_id           uuid REFERENCES app_user(id),    -- NULL = global catalogue; set for custom foods & recipes
  release_id         uuid REFERENCES dataset_release(id),
  source_id          text NOT NULL REFERENCES data_source(id),
  source_quality     smallint NOT NULL,               -- ranking: foundation 1, sr 2, fndds 3, branded 4, off 5, custom 6
  reported_basis     food_basis NOT NULL DEFAULT 'mass',

  -- Densities: each one is NULL if the source doesn't provide it or it can't be derived.
  density_g_per_ml   numeric(8,5),                    -- physical density; enables mass↔volume conversion
  density_source     text,                            -- 'fdc_portion', 'fdc_specific_gravity', 'fao_infoods', 'user', 'label'

  -- Denormalised energy density (copy of food_nutrient 'energy'), kept in step by the importer/service.
  energy_kcal_per_100g  numeric(10,3),
  energy_kcal_per_100ml numeric(10,3),
  energy_method      text CHECK (energy_method IN
                       ('reported','atwater_specific','atwater_general','computed_4_9_4','recipe_sum','user')),

  default_serving_g  numeric(12,4),
  default_serving_ml numeric(12,4),
  serving_label      text,                            -- "1 bar (40 g)"

  supersedes_id      uuid REFERENCES food(id),        -- previous version of the same food
  is_current         boolean NOT NULL DEFAULT true,   -- false once superseded or withdrawn
  search_tsv         tsvector GENERATED ALWAYS AS
                       (to_tsvector('simple', unaccent_immutable(coalesce(brand,'') || ' ' || name))) STORED,
  created_at         timestamptz NOT NULL DEFAULT now(),
  CHECK (owner_id IS NOT NULL OR kind NOT IN ('custom','recipe'))
);
CREATE INDEX food_search_tsv ON food USING gin (search_tsv) WHERE is_current;
CREATE INDEX food_name_trgm  ON food USING gin (name gin_trgm_ops) WHERE is_current;

-- Nutrient densities. Each basis gets its own column, NULL when not provided.
CREATE TABLE food_nutrient (
  food_id      uuid NOT NULL REFERENCES food(id) ON DELETE CASCADE,
  nutrient_id  smallint NOT NULL REFERENCES nutrient(id),
  per_100g     numeric(14,6),          -- amount per 100 g of food, NULL if not provided
  per_100ml    numeric(14,6),          -- amount per 100 mL of food, NULL if not provided
  source_key   text,                   -- which upstream nutrient supplied it (e.g. FDC '2048')
  derivation   text,                   -- FDC derivation code / 'label_rounded' / 'computed'
  data_points  integer,
  PRIMARY KEY (food_id, nutrient_id),
  CHECK (per_100g IS NOT NULL OR per_100ml IS NOT NULL)
);

-- External identifiers, including every superseded FDC id that resolves to this row.
CREATE TABLE food_alias (
  food_id    uuid NOT NULL REFERENCES food(id) ON DELETE CASCADE,
  kind       text NOT NULL CHECK (kind IN ('fdc_id','gtin14','off_code','ndb_number','fndds_code','cnf_code')),
  value      text NOT NULL,
  is_primary boolean NOT NULL DEFAULT false,
  PRIMARY KEY (kind, value, food_id)
);
CREATE INDEX food_alias_lookup ON food_alias (kind, value);

-- Household measures. Each portion may know its mass, its volume, or both.
CREATE TABLE food_portion (
  id          uuid PRIMARY KEY,
  food_id     uuid NOT NULL REFERENCES food(id) ON DELETE CASCADE,
  label       text NOT NULL,          -- "cup, chopped", "1 large egg", "1 slice"
  amount      numeric(10,4) NOT NULL DEFAULT 1,
  unit        text,                   -- normalised: 'cup','tbsp','tsp','fl_oz','ml','l','piece','slice',..., NULL if unknown
  gram_weight numeric(12,4),          -- NULL allowed (e.g. FNDDS "Quantity not specified" 0 g → NULL)
  volume_ml   numeric(12,4),          -- set when unit is volumetric
  sort_order  smallint NOT NULL DEFAULT 0,
  source_key  text
);

-- Recipes are foods (kind = 'recipe') with components.
CREATE TABLE recipe_component (
  recipe_id     uuid NOT NULL REFERENCES food(id) ON DELETE CASCADE,
  position      smallint NOT NULL,
  component_id  uuid NOT NULL REFERENCES food(id),
  quantity_g    numeric(12,4),        -- resolved mass
  quantity_ml   numeric(12,4),        -- resolved volume (if component is volume-basis and no density)
  entered       jsonb NOT NULL,       -- what the user typed: {"amount":0.75,"unit":"cup","portion_id":...}
  PRIMARY KEY (recipe_id, position)
);
-- recipe yield: food.default_serving_g = serving size; total cooked mass in recipe_yield_g (column on food, nullable)
```

**Semantics of the density columns (the owner's requirement).**

* `food_nutrient.per_100g` and `food_nutrient.per_100ml` are the **mass
  density** and **volume density** of each nutrient, energy included. The
  importer fills **only what the source provides**:
  * FDC Foundation, SR and FNDDS report per 100 g, so only `per_100g` is set.
  * FDC Branded and OFF with a volumetric serving unit (`ml`, `MLT`) report
    per 100 mL, so only `per_100ml` is set.
  * A user-defined food stores whichever basis the user entered (the label).
* The *other* column is **not** filled in at import. When
  `food.density_g_per_ml` is known, the service computes it at read time
  (`per_100ml = per_100g × density`) and marks it `derived: true` in API
  responses. A view `food_nutrient_resolved` does this in SQL. That way a
  density correction never leaves stale stored values behind.
* `food.density_g_per_ml` comes, in priority order, from the user, FDC
  specific gravity (nutrient 1024), the median g/mL of the food's volumetric
  portions, a reviewed FAO/INFOODS match, or nothing (NULL).
* `energy_kcal_per_100g` and `energy_kcal_per_100ml` on `food` are
  denormalized copies for fast search and listing, with the same NULL rules.

**Immutability.** A `food` row that a log entry references is never
changed. Editing a custom food or recipe creates a new row with
`supersedes_id` and sets `is_current = false` on the old one. A new FDC
release does the same for changed foods. So historical logs never shift when
upstream data changes; see research §3.6.

### 5.6 Exercise catalogue

```sql
CREATE TABLE exercise_type (
  id               uuid PRIMARY KEY,
  source_id        text NOT NULL REFERENCES data_source(id),   -- 'compendium' or 'user'
  code             text,                    -- Compendium 5-digit code
  major_heading    text,                    -- 'Running', 'Conditioning Exercise', ...
  name             text NOT NULL,           -- 'running, 6 mph (10 min/mile)'
  met              numeric(5,2),            -- unaltered Compendium value
  owner_id         uuid REFERENCES app_user(id),
  is_current       boolean NOT NULL DEFAULT true,
  search_tsv       tsvector GENERATED ALWAYS AS (to_tsvector('english', coalesce(major_heading,'') || ' ' || name)) STORED
);
```

### 5.7 Personal logs

```sql
CREATE TYPE meal_slot AS ENUM ('breakfast','lunch','dinner','snack','other');
CREATE TYPE entry_source AS ENUM ('web','ios','api','agent','healthkit','import');

CREATE TABLE meal (
  id           uuid PRIMARY KEY,
  user_id      uuid NOT NULL REFERENCES app_user(id) ON DELETE CASCADE,
  occurred_at  timestamptz NOT NULL,
  local_date   date NOT NULL,
  tz           text NOT NULL,
  slot         meal_slot NOT NULL DEFAULT 'other',
  note         text,
  source       entry_source NOT NULL,
  created_by   uuid NOT NULL REFERENCES app_user(id),   -- may differ from user_id (grantee wrote it)
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now(),
  deleted_at   timestamptz                               -- soft delete; stats ignore
);
CREATE INDEX meal_user_date ON meal (user_id, local_date) WHERE deleted_at IS NULL;

CREATE TABLE meal_item (
  id           uuid PRIMARY KEY,
  meal_id      uuid NOT NULL REFERENCES meal(id) ON DELETE CASCADE,
  position     smallint NOT NULL,
  food_id      uuid NOT NULL REFERENCES food(id),        -- immutable food version
  -- what the user entered
  entered_amount numeric(12,4) NOT NULL,
  entered_unit   text NOT NULL,                          -- 'g','ml','oz','cup',... or 'portion'
  portion_id     uuid REFERENCES food_portion(id),
  -- resolved quantity (at least one non-null; both when density known)
  mass_g       numeric(12,4),
  volume_ml    numeric(12,4),
  -- denormalised totals for fast stats (recomputable from food_nutrient)
  energy_kcal  numeric(10,3),
  protein_g    numeric(10,3),
  fat_g        numeric(10,3),
  carb_g       numeric(10,3),
  fiber_g      numeric(10,3),
  alcohol_g    numeric(10,3),
  CHECK (mass_g IS NOT NULL OR volume_ml IS NOT NULL)
);
```

`meal_item` nutrient totals: core macros are denormalized for speed. Full
nutrient totals are computed from `food_nutrient` × resolved quantity in the
stats queries, or kept in a materialized `meal_item_nutrient` table if
profiling shows it's needed.

```sql
CREATE TYPE energy_out_method AS ENUM ('met_gross','met_net','device','user');

CREATE TABLE exercise_log (
  id                uuid PRIMARY KEY,
  user_id           uuid NOT NULL REFERENCES app_user(id) ON DELETE CASCADE,
  started_at        timestamptz NOT NULL,
  local_date        date NOT NULL,
  tz                text NOT NULL,
  duration_s        integer NOT NULL CHECK (duration_s > 0),
  exercise_type_id  uuid REFERENCES exercise_type(id),
  label             text,                         -- free text when no type ("Climbing gym")
  met_used          numeric(5,2),
  body_mass_kg_used numeric(6,3),
  energy_kcal       numeric(8,2),
  energy_method     energy_out_method NOT NULL,
  distance_m        numeric(10,2),
  avg_hr_bpm        smallint,
  details           jsonb,                        -- sets/reps/loads, splits, device payload subset
  source            entry_source NOT NULL,
  external_id       text,                         -- e.g. HealthKit workout UUID, for idempotent import
  created_by        uuid NOT NULL REFERENCES app_user(id),
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now(),
  deleted_at        timestamptz,
  UNIQUE (user_id, source, external_id)
);

CREATE TYPE body_metric AS ENUM ('weight_kg','body_fat_pct','waist_cm','resting_hr_bpm','sleep_h','steps');

CREATE TABLE body_measurement (
  id           uuid PRIMARY KEY,
  user_id      uuid NOT NULL REFERENCES app_user(id) ON DELETE CASCADE,
  measured_at  timestamptz NOT NULL,
  local_date   date NOT NULL,
  tz           text NOT NULL,
  metric       body_metric NOT NULL,
  value        numeric(10,3) NOT NULL,
  source       entry_source NOT NULL,
  external_id  text,
  created_by   uuid NOT NULL REFERENCES app_user(id),
  deleted_at   timestamptz,
  UNIQUE (user_id, metric, source, external_id)
);
```

### 5.8 Notes (coach output and personal notes)

```sql
CREATE TYPE note_kind AS ENUM ('tip','observation','question','journal');

CREATE TABLE note (
  id            uuid PRIMARY KEY,
  user_id       uuid NOT NULL REFERENCES app_user(id) ON DELETE CASCADE,  -- whose data it's about
  author_id     uuid NOT NULL REFERENCES app_user(id),
  kind          note_kind NOT NULL,
  title         text,
  body          text NOT NULL,                  -- markdown, ≤ 8 KB
  goal_version  integer,                        -- the goal version the note was written against
  period_start  date,
  period_end    date,
  refs          jsonb,                          -- {"meal_ids":[...], "metrics":["protein_g"]}
  created_at    timestamptz NOT NULL DEFAULT now(),
  acknowledged_at timestamptz,                  -- owner marked as read/helpful
  feedback      smallint CHECK (feedback IN (-1,0,1)),
  FOREIGN KEY (user_id, goal_version) REFERENCES goal_version(user_id, version)
);
```

The owner's feedback on tips (👍/👎) is part of the digest, so the coach
learns what lands.

### 5.9 Audit

```sql
CREATE TABLE audit_event (
  id          bigserial PRIMARY KEY,
  at          timestamptz NOT NULL DEFAULT now(),
  actor_id    uuid REFERENCES app_user(id),
  token_id    uuid REFERENCES api_token(id),
  owner_id    uuid REFERENCES app_user(id),
  action      text NOT NULL,          -- 'meal.create', 'grant.create', 'goal.write', 'token.create', ...
  target      text,
  ip          inet,
  detail      jsonb
);
```

Every write by a non-owner and every grant or token change MUST be audited.
Reads by agents SHOULD be audited, sampled to one row per token per endpoint
per hour.

---

## 6. Dataset ingestion (`datasets/`)

### 6.1 Principles

1. **Pinned and checksummed.** Each upstream release we use has a manifest in
   `datasets/manifests/` with its URL(s), expected SHA-256, size, the HTTP
   `ETag`/`Last-Modified` seen when it was pinned, licence, citation, and the
   member files the archive must contain. Fetching MUST verify all of these.
   This matters because FDC has replaced an archive in place under the same
   URL (research §2.1).
2. **Git LFS mirror** for archives that are (a) stable, (b) redistributable
   under their licence, and (c) at risk of disappearing or changing in place.
   Fetch order: local cache, then the LFS object (if `lfs_path` is set), then
   the upstream URL. Initial LFS candidates: FDC SR Legacy 2018-04 CSV (6 MB,
   frozen, CC0), the pinned FDC Foundation and FNDDS CSVs (CC0, small), and the
   FAO/INFOODS density workbook *if its licence allows*. **Not** in LFS:
   FDC Branded (452 MB, re-fetchable), Open Food Facts (ODbL share-alike;
   the repository is public), NEVO/AFCD (licence agreements).
3. **Idempotent, staged import.** Steps: `fetch` → `verify` → `stage` (raw CSV
   `COPY`'d into a per-release `staging_<release>` schema, untyped `text`
   columns) → `transform` (SQL into catalogue tables) → `publish` (one
   transaction that switches `is_current`, writes `dataset_release` with
   stats). A failed transform leaves the live catalogue untouched.
4. **Re-runnable.** Re-importing the same release is a no-op. Importing a newer
   release supersedes changed foods. Foods that a log references are never
   deleted.

### 6.2 Manifest format

```json
{
  "name": "fdc_foundation_food_csv_2026-10-29",
  "source": "fdc",
  "kind": "foundation",
  "released_on": "2026-10-29",
  "url": "https://fdc.nal.usda.gov/fdc-datasets/FoodData_Central_foundation_food_csv_2026-10-29.zip",
  "lfs_path": "datasets/archives/fdc/FoodData_Central_foundation_food_csv_2026-10-29.zip",
  "sha256": "<pinned>",
  "bytes": 4209875,
  "http": { "etag": "\"6aff073c-403cd3\"", "last_modified": "Thu, 19 Nov 2026 14:27:08 GMT" },
  "required_members": ["food.csv", "food_nutrient.csv", "nutrient.csv", "food_portion.csv",
                       "measure_unit.csv", "foundation_food.csv", "food_calorie_conversion_factor.csv",
                       "food_nutrient_conversion_factor.csv"],
  "licence": "CC0-1.0",
  "citation": "U.S. Department of Agriculture, Agricultural Research Service. FoodData Central, 2026. fdc.nal.usda.gov.",
  "notes": "v2 archive; v1 (pre 2026-11-19) lacked food.csv/food_nutrient.csv/food_portion.csv"
}
```

### 6.3 CLI

```
pnpm datasets list                       # manifests + local/LFS/remote availability
pnpm datasets fetch <name>|--all         # download/verify into .cache/datasets (gitignored)
pnpm datasets pin <url> --name … --kind  # create a manifest from a live URL (computes sha256, records ETag)
pnpm datasets import <name> [--dry-run]  # stage → transform → publish; prints coverage report
pnpm datasets check-upstream             # HEAD every manifest URL; warn if ETag/size changed (CI weekly)
pnpm datasets profile <name>             # coverage/density report (port of scripts/research/*.py)
```

The CLI ships in the server image and runs as a one-shot Compose service
(`docker compose run --rm datasets import --all`).

### 6.4 FDC transform rules

These follow from the research, so the numbers point to
`research/usda-fdc.md`.

| Rule | Detail |
|---|---|
| Filter rows | Foundation: `data_type = 'foundation_food'` only (§3.5). |
| Nutrient join | Foundation/SR/Branded join `food_nutrient.nutrient_id = nutrient.id`. **FNDDS joins on `nutrient.nutrient_nbr`** (§3.1). The importer asserts that more than 95% of rows match, or aborts. |
| Canonicalization | Use `nutrient_source_map` priorities (energy `2048 → 1008 → 2047 → computed`, fat `1004 → 1085`, carb `1005 → 1050`, sugars `2000 → 1063`, fiber `1079 → 2033`). Record `source_key`. |
| Energy fallback | If no energy is present but protein, fat and carbohydrate are: use `food_calorie_conversion_factor` when present (`atwater_specific`), otherwise 4/9/4 (+7 × alcohol) (`computed_4_9_4`). |
| Zeros | Keep explicit zeros. Absent rows stay absent. Blank amounts are skipped. |
| Basis | Foundation/SR/FNDDS: `mass`, so `per_100g` only. Branded: unit ∈ {`g`,`GRM`,`GM`} gives mass and `per_100g`; {`ml`,`MLT`} gives volume and `per_100ml`; {`MG`,`IU`,`MC`, blank} gives `mass` with a `suspect_unit` flag (don't fill serving). |
| Portions | Normalize units: `measure_unit` name, or for `9999 undetermined` parse `modifier` (SR) / `portion_description` (FNDDS) with a unit-alias table (`datasets/mappings/units.csv`). `gram_weight = 0` becomes NULL. Blank `amount` becomes 1. |
| Density | Specific gravity (1024) first, then the median of volumetric portions with ≥1 entry (store `density_source='fdc_portion'`). Keep per-portion volume so the user can pick "packed". |
| Versions | Foundation/SR: group by `NDB_number` (versions of a food share it, research §3.6), falling back to the exact description. The newest `publication_date` wins and older `fdc_id`s become aliases. Branded: group by normalized GTIN-14, the latest `available_date`/`modified_date`/`fdc_id` wins, and older `fdc_id`s become `food_alias`. |
| GTIN | Strip non-digits, left-pad to 14, validate the check digit. Store invalid ones as aliases of kind `gtin_raw` (not looked up). |
| Branded scope | **Not imported in phase 1.** Barcodes resolve lazily (§8.3). Phase 3: optional import of the deduped latest-per-GTIN set. |

### 6.5 Other sources

* **Compendium of Physical Activities (2024 adult)** becomes `exercise_type`.
  METs are stored unaltered, as the Compendium's terms require. If no
  machine-readable copy exists, the hand-transcribed CSV is kept in
  `datasets/mappings/compendium_2024.csv` with a citation, licence permitting
  (**[Open]**).
* **FAO/INFOODS density** becomes `datasets/mappings/fao_density_matches.csv`
  (food id ↔ FAO entry, reviewed by a human). It's applied after FDC.
* **Open Food Facts**: API only in phase 2 (§8.3). Bulk JSONL import is
  deferred.

---

## 7. Nutrition and energy math (`packages/nutrition`)

Pure, deterministic, unit-tested functions. The server and web client share
them.

### 7.1 Quantity resolution

Input: `(food, amount, unit | portion_id)`. Output: `{ mass_g?, volume_ml? }`.

1. A portion multiplies its `gram_weight` and/or `volume_ml`.
2. A mass unit (`g`, `kg`, `oz`, `lb`) gives `mass_g`.
3. A volume unit (`ml`, `l`, `tsp`, `tbsp`, `cup` (US, 236.588 mL), `fl_oz`
   (29.5735 mL)) gives `volume_ml`.
4. If `density_g_per_ml` is known, fill in the other one.
5. Entering a mass for a volume-basis food (or the reverse) without a density
   is **rejected** with `422 needs_density`. The client then asks for a density
   or offers the food's portions.

### 7.2 Nutrient amount for an item

```
amount(n) =
  if per_100g(n) is not NULL and mass_g is not NULL:  per_100g(n)  × mass_g / 100
  elif per_100ml(n) is not NULL and volume_ml is not NULL: per_100ml(n) × volume_ml / 100
  elif density known: convert and retry
  else NULL   -- unknown, contributes to coverage gap
```

Energy uses the same rule with the canonical `energy` nutrient. kJ = kcal ×
4.184.

### 7.3 Recipes

* Each component resolves to mass (and/or volume) and nutrient amounts.
  Recipe totals are the sum of components.
* A recipe's `per_100g` = total ÷ `recipe_yield_g` × 100, where the yield
  defaults to the sum of component masses. If the user weighs the cooked
  dish, the yield accounts for water loss. Nutrient-specific retention
  factors (FDC `retention_factor`) are **v2**.
* A component with unknown nutrient *n* makes the recipe's *n* partially
  known. The recipe stores the value with `derivation = 'partial'` and the
  covered mass fraction, and the API shows it as partial.

### 7.4 Unit table

A single table, `packages/nutrition/units.ts`, with US customary volumes by
default. **[Open]** Should metric cup (250 mL) and UK fl oz be selectable per
user?

### 7.5 Exercise energy

* `met_gross` (default): `kcal = MET × mass_kg × hours`.
* `met_net`: `kcal = (MET − 1) × mass_kg × hours`, which avoids counting
  resting energy twice when comparing against TDEE.
* `mass_kg` = the latest `weight_kg` on or before `started_at`, otherwise the
  profile default, otherwise the request is rejected (`422 needs_body_mass`).
* `device` / `user` values are stored as given.
* Stats always compare intake against **net** active energy (gross minus 1
  MET for the duration) to avoid double counting BMR (§10.3).

### 7.6 BMR / TDEE

* BMR: Mifflin–St Jeor (needs sex_for_bmr, age, height, weight). It returns
  NULL if any input is missing.
* Static TDEE = BMR × activity factor (1.2 / 1.375 / 1.55 / 1.725 / 1.9).
* **Adaptive TDEE (preferred once there are ≥ 14 days of data):**
  `TDEE ≈ mean_intake − (Δweight_trend_kg × 7700 / days)`, using the EWMA
  weight trend (α = 0.1/day) and only days with ≥ 80% intake coverage. It's
  reported with a confidence label based on the number of days and the log
  completeness.

---

## 8. Food search and lookup

### 8.1 Search

`GET /v1/foods?q=greek yogurt&limit=20` ranks by:

1. the caller's own custom foods and recipes, and foods the caller logged
   recently (log frequency over 90 days);
2. text relevance (`ts_rank` on `search_tsv`) blended with trigram similarity
   on `name` (handles typos);
3. `source_quality` (Foundation > SR > FNDDS > Branded > OFF), then name
   length.

Only `is_current` rows are returned. Filters: `kind`, `source`, `brand`,
`has_density`, `basis`.

### 8.2 Recents and favourites

`GET /v1/users/{u}/foods/recent` lists distinct foods from the last N meal
items, each with the last-used quantity and unit so the client can offer
one-tap re-logging.

### 8.3 Barcode lookup (phase 2)

`GET /v1/foods/barcode/{gtin}`:

1. Normalize to GTIN-14 and look up `food_alias(kind='gtin14')`.
2. If there's no hit: FDC API `foods/search` with `dataType=Branded` and the
   GTIN as the query (returns only the latest version, which is often newer
   than our last bulk release), with a server-side API key. A token-bucket
   limit is set below the `x-ratelimit-limit` header (1,000–3,600/h observed).
3. If there's still no hit: Open Food Facts `GET /api/v2/product/{code}` with a
   descriptive User-Agent.
4. Map the result into `food` (`source_id = 'fdc' | 'off'`, release NULL,
   `kind='branded'`) and cache it permanently. Basis follows the rule in §6.4
   and research §OFF.
5. Return `404` with `{"suggest": "create_custom"}` so the client can offer
   "create from label".

Responses carry `source`, `licence`, and an attribution string (required for
OFF).

---

## 9. REST API

### 9.1 General

* Base path `/v1`. JSON only (`application/json; charset=utf-8`).
* **OpenAPI 3.1** generated from route schemas, served at `/v1/openapi.json`,
  and committed to `packages/api-contract` (CI fails on uncommitted drift).
* Auth: `Authorization: Bearer <token>` (PAT or OAuth access token), or a
  session cookie (`HttpOnly; Secure; SameSite=Lax`) plus a CSRF header for the
  web client.
* Errors: **RFC 9457** `application/problem+json`, with a stable `type` slug
  (e.g. `https://metabolism/errors/needs_density`), `title`, `detail`, and
  `errors[]` for field validation.
* Pagination: cursor-based, `?limit=` (default 50, max 500) and `?cursor=`;
  the response includes `next_cursor`.
* Writes accept an `Idempotency-Key` header. Replays within 24 h return the
  original response. This matters for mobile retries and agents.
* Concurrency: resources return `ETag`. `PATCH`/`PUT` honour `If-Match`
  (required for goals).
* Rate limits: per token, `429` with `Retry-After`. Defaults are generous
  for humans and 600 req/h for agent tokens.
* Time: see §3.2. A `tz` query or body parameter overrides the user's default
  for date-bucketed endpoints.

### 9.2 Endpoint catalogue

`{u}` = `me` | user UUID | `@handle`. The scope needed is in brackets.

**Auth and accounts**

| Method & path | Purpose |
|---|---|
| `POST /v1/auth/login` | password → session (passkey ceremony at `/v1/auth/passkey/*`) |
| `POST /v1/auth/logout` | |
| `GET /v1/users/me` | current user, scopes, accessible owners |
| `PATCH /v1/users/me` | display name, timezone |
| `POST /v1/users` | *admin*: create a user (human or agent) |
| `GET/PUT /v1/users/{u}/profile` | [profile:read/write] physiological profile |
| `GET /v1/tokens`, `POST /v1/tokens`, `DELETE /v1/tokens/{id}` | manage own PATs (the secret is returned once) |
| `GET /v1/users/{u}/grants` | [owner only] grants given out by `u` |
| `PUT /v1/users/{u}/grants/{grantee}` | [owner only] body `{ "resources": {"meals":"read","notes":"write"}, "expires_at": null }` |
| `DELETE /v1/users/{u}/grants/{grantee}` | revoke all grants to that grantee |
| `GET /v1/users/me/accessible` | owners whose data I can access, and at what level |

**Goals**

| Method & path | Purpose |
|---|---|
| `GET /v1/users/{u}/goals` | [goals:read] current version |
| `GET /v1/users/{u}/goals/versions?limit=` | [goals:read] history (newest first) |
| `GET /v1/users/{u}/goals/versions/{n}` | [goals:read] |
| `PUT /v1/users/{u}/goals` | [goals:write] new version. `If-Match: "<n>"` required (use `"0"` for the first). Body `{ "body": "...", "change_note": "..." }`. Returns `201` with `version: n+1`. |

**Foods**

| Method & path | Purpose |
|---|---|
| `GET /v1/foods?q=&kind=&source=&limit=&cursor=` | search (§8.1) |
| `GET /v1/foods/{id}` | food with nutrients (`per_100g`, `per_100ml`, each `{value, derived}` or null), portions, aliases, provenance, and `superseded_by` if not current |
| `GET /v1/foods/{id}/nutrients?basis=100g\|100ml\|portion:{pid}\|amount:{n}{unit}` | nutrient profile scaled to a quantity |
| `GET /v1/foods/barcode/{gtin}` | §8.3 |
| `GET /v1/foods/by-alias/{kind}/{value}` | e.g. `fdc_id/747447` (superseded ids resolve to the current row, with a `superseded` flag) |
| `POST /v1/users/{u}/foods` | [foods:write] create a custom food. Body declares `basis` and nutrients per 100 g **or** per 100 mL (or per serving with the serving size, normalized server-side), plus optional density and portions. |
| `PATCH /v1/users/{u}/foods/{id}` | [foods:write] creates a new version (§5.5), returns the new id |
| `POST /v1/users/{u}/recipes` | [foods:write] body: name, components `[{food_id, amount, unit\|portion_id}]`, `yield_g?`, `servings?` |
| `GET /v1/users/{u}/foods/recent` | [meals:read] |
| `GET /v1/nutrients` | nutrient catalogue |
| `GET /v1/sources`, `GET /v1/sources/releases` | provenance and imported releases |

**Meals**

| Method & path | Purpose |
|---|---|
| `GET /v1/users/{u}/meals?from=&to=` | [meals:read] by local date, items expanded |
| `POST /v1/users/{u}/meals` | [meals:write] `{ occurred_at, tz?, slot, note?, items: [{food_id, amount, unit \| portion_id}] }`. The server resolves quantities and denormalizes totals. `422` on `needs_density`. |
| `GET/PATCH/DELETE /v1/users/{u}/meals/{id}` | [meals:read/write] PATCH can replace items. DELETE is soft. |
| `POST /v1/users/{u}/meals/{id}/items` | [meals:write] append an item |
| `POST /v1/users/{u}/meals:quick` | [meals:write] one-shot "log food X now": `{ food_id, amount, unit }`. The slot is inferred from local time. |

**Exercise and body**

| Method & path | Purpose |
|---|---|
| `GET /v1/exercise-types?q=` | Compendium search |
| `POST /v1/users/{u}/exercise-types` | [exercise:write] custom type with optional MET |
| `GET/POST /v1/users/{u}/exercise` | [exercise:read/write] log list / create. POST computes kcal unless `energy_kcal` and `energy_method` are given. |
| `GET/PATCH/DELETE /v1/users/{u}/exercise/{id}` | |
| `POST /v1/users/{u}/exercise:batch` | [exercise:write] idempotent import keyed by `(source, external_id)` (HealthKit) |
| `GET/POST /v1/users/{u}/body` | [body:read/write] measurements. `?metric=weight_kg&from=&to=` |
| `POST /v1/users/{u}/body:batch` | [body:write] idempotent import |

**Notes**

| Method & path | Purpose |
|---|---|
| `GET /v1/users/{u}/notes?kind=&author=&since=` | [notes:read] |
| `POST /v1/users/{u}/notes` | [notes:write] `{ kind, title?, body, goal_version, period_start?, period_end?, refs? }`. `goal_version` is required for `tip`. |
| `PATCH /v1/users/{u}/notes/{id}` | owner only: `acknowledged`, `feedback` |

**Stats** (§10)

| Method & path | Purpose |
|---|---|
| `GET /v1/users/{u}/stats/daily?from=&to=` | per-day rows |
| `GET /v1/users/{u}/stats/summary?window=7d\|28d\|90d&end=` | window averages, trends, adherence |
| `GET /v1/users/{u}/stats/nutrients?from=&to=&nutrients=` | full nutrient totals and averages with coverage |
| `GET /v1/users/{u}/stats/top-foods?from=&to=&by=energy\|protein\|sodium\|count` | biggest contributors |
| `GET /v1/users/{u}/stats/timing?from=&to=` | intake by hour of local day, first and last meal times, eating window |
| `GET /v1/users/{u}/stats/weight?from=&to=` | raw weights + EWMA trend + slope |
| `GET /v1/users/{u}/stats/energy-balance?from=&to=` | intake, BMR, net exercise, static and adaptive TDEE, balance |
| `GET /v1/users/{u}/digest?days=14&format=json\|markdown` | the LLM-oriented bundle (§11) |

**Operations**

| Method & path | Purpose |
|---|---|
| `GET /healthz`, `GET /readyz` | liveness / DB readiness |
| `GET /v1/openapi.json` | contract |
| `GET /v1/export?format=json\|csv` | owner's full data export (all personal tables) |

### 9.3 Representative payloads

`POST /v1/users/me/meals`

```json
{
  "occurred_at": "2026-12-04T12:41:00-08:00",
  "tz": "America/Los_Angeles",
  "slot": "lunch",
  "items": [
    { "food_id": "01938c1e-…", "amount": 170, "unit": "g" },
    { "food_id": "01938c1f-…", "portion_id": "01938c20-…", "amount": 1 },
    { "food_id": "01938c21-…", "amount": 330, "unit": "ml" }
  ]
}
```

Response `201`:

```json
{
  "id": "01938c22-…",
  "local_date": "2026-12-04",
  "items": [
    { "id": "…", "food": { "id": "01938c1e-…", "name": "Yogurt, Greek, plain, whole milk", "source": "fdc" },
      "entered": { "amount": 170, "unit": "g" },
      "mass_g": 170, "volume_ml": null,
      "energy_kcal": 164.9, "protein_g": 15.5, "fat_g": 8.6, "carb_g": 6.7, "fiber_g": 0 },
    { "...": "..." }
  ],
  "totals": { "energy_kcal": 612.3, "protein_g": 41.0, "coverage": { "fiber_g": 0.81 } }
}
```

`GET /v1/foods/{id}` (excerpt, a volume-basis branded drink with unknown
density):

```json
{
  "id": "…", "name": "Cola, original", "kind": "branded", "reported_basis": "volume",
  "density_g_per_ml": null,
  "nutrients": [
    { "code": "energy", "unit": "kcal",
      "per_100g": null,
      "per_100ml": { "value": 44, "derived": false },
      "source_key": "1008", "derivation": "LCCS" }
  ],
  "portions": [ { "id": "…", "label": "1 can", "volume_ml": 330, "gram_weight": null } ],
  "provenance": { "source": "fdc", "release": "branded_food_csv_2026-10-29", "fdc_id": "…", "licence": "CC0-1.0" }
}
```

---

## 10. Statistics

### 10.1 Definitions

* **Day** = a `local_date` for the user. A day is **logged** if it has ≥ 1
  non-deleted meal. It's **complete** if the user marked it complete (`PUT
  /v1/users/{u}/days/{date} {complete:true}`, *optional feature*) or, by
  heuristic, has ≥ 2 meals and ≥ 60% of the static TDEE. Averages default to
  **complete days** and report how many days they used.
* **Intake** of nutrient *n* on a day = Σ item amounts (§7.2) over the day's
  items.
* **Net exercise energy** = Σ (energy − 1 MET × mass × hours) over exercise
  logs. Device kcal is assumed to be *active* energy (HealthKit's
  `activeEnergyBurned`), so it's taken as is.

### 10.2 Coverage (required on every aggregate)

For nutrient *n* over a set of items:
`coverage(n) = Σ energy of items where n is known ÷ Σ energy of all items`
(energy-weighted, falling back to mass-weighted when energy is unknown).
Values are returned as `{ "value": 23.4, "coverage": 0.82 }`. Clients SHOULD
grey out values with coverage below 0.8. The digest states coverage
explicitly.

### 10.3 Daily row

```json
{
  "date": "2026-12-03", "complete": true, "meals": 4,
  "intake": { "energy_kcal": {"value": 2190, "coverage": 1.0},
              "protein_g": {"value": 151, "coverage": 1.0},
              "fat_g": {...}, "carb_g": {...}, "fiber_g": {"value": 24, "coverage": 0.86},
              "sugars_g": {...}, "added_sugars_g": {"value": 12, "coverage": 0.31},
              "sodium_mg": {...}, "alcohol_g": {...} },
  "macro_split_pct": { "protein": 27.6, "fat": 31.0, "carb": 39.1, "alcohol": 2.3 },
  "protein_g_per_kg": 1.83,
  "exercise": { "sessions": 1, "minutes": 42, "energy_kcal_gross": 512, "energy_kcal_net": 455 },
  "weight_kg": 82.4, "weight_trend_kg": 82.71,
  "bmr_kcal": 1790, "tdee_static_kcal": 2470,
  "first_meal_local": "07:45", "last_meal_local": "21:10", "eating_window_h": 13.4
}
```

### 10.4 Summary (window)

For `7d`, `28d` and `90d`: means and medians over complete days for the core
nutrients; days logged vs complete; weekday vs weekend means; weight trend
slope (kg/week); adaptive TDEE with a confidence label; mean energy balance;
streaks; and the five top foods by energy and by sodium. The previous window
is included for comparison (Δ).

### 10.5 Implementation

* SQL views and functions in `packages/db`:
  `v_meal_item_nutrients(user_id, local_date, meal_id, nutrient_id, amount)`,
  `f_daily_stats(user_id, from, to)`.
* Per-day caching: a `daily_stats_cache(user_id, local_date, payload jsonb,
  computed_at)` table, invalidated by triggers on writes to meals, exercise or
  body for that date. It's only built if profiling shows the need (single
  user, ≤ 10 years ≈ 3,650 days, so it's probably unnecessary).

---

## 11. Digest (the LLM-oriented summary)

`GET /v1/users/{u}/digest?days=14&format=json|markdown`. Needs `stats:read`
and `goals:read`. Sections the caller can't read are omitted, and the
response says so.

Design rules:

* **Small and self-describing.** Target under 2,500 tokens for 14 days. Units
  in key names (`protein_g`), and explicit coverage and day counts.
* **Contains the current goal text and its version**, plus the last 5 notes
  the agent wrote, with the owner's feedback, so the coach doesn't repeat
  itself.
* **Pre-computed comparisons**, so the model doesn't have to do arithmetic:
  window vs previous window, weekday vs weekend, days above or below simple
  thresholds derived from the profile.
* **Free text from users and crowd-sourced data is fenced.** Food names,
  notes and goal text sit in clearly delimited fields
  (`"untrusted_text": true` in JSON, fenced blocks in markdown), so
  instructions embedded in data can't pass for system instructions (§13).

Skeleton (JSON):

```json
{
  "user": { "handle": "@matthew", "timezone": "America/Los_Angeles" },
  "generated_at": "2026-12-04T15:00:00Z",
  "period": { "from": "2026-11-21", "to": "2026-12-04", "days": 14, "logged": 13, "complete": 11 },
  "goal": { "version": 7, "updated_at": "2026-11-30T18:02:00Z", "body": "…", "untrusted_text": true },
  "averages_complete_days": {
    "energy_kcal": { "value": 2240, "prev": 2390, "coverage": 1.0 },
    "protein_g":   { "value": 139,  "prev": 128,  "coverage": 1.0 },
    "fiber_g":     { "value": 22,   "prev": 21,   "coverage": 0.84 }
  },
  "weight": { "trend_kg_start": 83.1, "trend_kg_end": 82.6, "slope_kg_per_week": -0.25 },
  "energy_balance": { "tdee_adaptive_kcal": 2560, "confidence": "medium", "mean_balance_kcal": -320 },
  "exercise": { "sessions": 6, "minutes": 251, "by_type": [ { "name": "running", "sessions": 3 } ] },
  "patterns": [
    { "id": "late_eating", "fact": "4 of 11 complete days had intake after 21:30 (mean 410 kcal)" },
    { "id": "weekend_gap", "fact": "Weekend energy +520 kcal vs weekdays; protein −31 g" }
  ],
  "top_foods_energy": [ { "name": "…", "kcal": 3120, "share": 0.10 } ],
  "days": [ { "date": "2026-12-03", "energy_kcal": 2190, "protein_g": 151, "...": "..." } ],
  "recent_notes": [ { "created_at": "…", "title": "…", "feedback": 1 } ],
  "data_gaps": [ "2026-11-27 not logged", "added sugars known for only 31% of energy" ]
}
```

`patterns` are deterministic, rule-based detectors (late eating, weekend gap,
low-fiber streak, protein below goal-implied target, missed logging days,
sodium spikes). They give the coach facts to reason from. They aren't advice
themselves.

---

## 12. Claude integration

### 12.1 What we know about Claude Duet (as of 2026-12-04)

Anthropic announced Claude Duet on 2026-10-21 as a research preview: a
standalone, proactive agent that runs on its own VM, sends a morning brief,
checks *connected apps* every few hours, and asks for approval before
sensitive actions. The announcement describes integrations as **connectors
and plugins from the Claude Marketplace**. It does **not** mention custom
connectors or MCP, so **[Open]**: confirm whether Duet can use a
user-added custom (remote MCP) connector. Our design keeps every path open:

| Path | How | Status |
|---|---|---|
| **A. Remote MCP connector** (preferred) | Our server exposes MCP at `/mcp` (Streamable HTTP) with OAuth 2.1. The owner adds it as a custom connector in their Claude account, and Duet / Claude apps use it if supported. | Build in phase 2 |
| B. Scheduled Claude task | A scheduled task (Claude Code / claude.ai) with the MCP connector or a PAT calls the digest and writes a note on a cron (e.g. 07:30 daily, Sunday weekly review). | Works independently of Duet |
| C. Marketplace listing | Publish as a public connector. | Out of scope (single-tenant self-hosted) |

### 12.2 The Claude user

* Created at bootstrap: `@claude`, `kind = 'agent'`.
* Owner grants: `profile:read, goals:read, meals:read, exercise:read,
  body:read, stats:read, notes:write`. **No** write access to logs or goals
  by default. The owner can widen that later (e.g. `meals:write` so they can
  dictate meals through Claude).
* Credentials: OAuth tokens (path A) or a PAT with exactly those scopes and an
  expiry (≤ 90 days; rotation reminder in the web UI).

### 12.3 MCP surface

Tools are thin wrappers over the same service functions as REST, with the same
authorization, auditing and rate limits.

| Tool | Read/Write | Maps to |
|---|---|---|
| `whoami` | R | `GET /v1/users/me` + accessible owners |
| `get_goals` | R | current goal + version |
| `get_goal_history` | R | versions (bodies truncated) |
| `get_digest` | R | §11, `days` param (default 14, max 90) |
| `get_daily_stats` | R | §10.3 for a range |
| `get_nutrient_stats` | R | §9.2 nutrients |
| `list_meals` | R | meals in a date range (compact) |
| `list_exercise` | R | |
| `get_weight_trend` | R | |
| `search_foods` | R | §8.1 (for suggesting swaps with real numbers) |
| `list_notes` | R | own previous notes + feedback |
| `write_note` | **W** | `POST notes` (tips/observations). Required: `goal_version`, `period`. |
| `log_meal` | **W** | only if `meals:write` was granted. Annotated as destructive=false, idempotent via key. |

MCP **resources**: `metabolism://users/{u}/goals/current`, and
`metabolism://users/{u}/digest/14d` (markdown).
MCP **prompt**: `weekly_review`, a template that tells the model to read the
digest, compare it with the goal, check `recent_notes` to avoid repeating
itself, and write at most 3 specific, measurable tips with their evidence.

### 12.4 Coaching guardrails (server-side)

* `write_note` caps: body ≤ 8 KB, ≤ 10 notes/day per agent.
* Notes from agents are shown with a clear "AI coach" badge in clients.
* The server never sends the agent's notes back as *instructions*. In the
  digest they're quoted data.
* No medical claims: the default `weekly_review` prompt says so explicitly.
  The server doesn't police content beyond the size and rate caps.

---

## 13. Security and privacy

* **Data sensitivity.** Diet, weight and exercise are personal health data.
  Defaults: self-hosted, TLS only (Caddy with ACME), no third-party analytics,
  no outbound calls except FDC/OFF lookups (whose request contains only a
  barcode or search string, never user identifiers).
* **Secrets.** FDC API key, session secret and DB password come from Docker
  secrets or env files that aren't committed. PATs are stored as SHA-256
  hashes. Passwords use argon2id. Passkeys are preferred.
* **Authorization.** There's one choke point (§5.1). Tests cover the grant
  matrix: every resource × level × (owner, grantee with/without grant,
  expired grant, token without scope).
* **Prompt-injection hygiene.** Text from OFF (crowd-sourced), branded
  ingredient lists, notes and goals can contain anything. The digest and MCP
  outputs mark such fields as untrusted data. Agent tokens are least-privilege
  (notes-only writes by default), so an injected instruction can't delete or
  alter logs.
* **Auditing.** §5.9, with a UI listing "what Claude read and wrote this
  week".
* **Export and delete.** `GET /v1/export` gives everything the user owns.
  Account deletion cascades personal rows and keeps catalogue rows.
* **Backups.** Nightly `pg_dump -Fc` to a mounted volume plus an off-site copy
  (restic to S3-compatible storage), with 30 daily and 12 monthly copies. A
  restore test is a documented runbook step.

---

## 14. Web client (`apps/web`)

Mobile-first, works one-handed on a phone browser. Pages:

1. **Today**: running totals vs goal-implied targets (when targets exist),
   meals by slot, quick-add bar (search box with recents shown first), and
   exercise and weight quick entries.
2. **Log food** (modal or sheet): search results show kcal per 100 g / 100 mL
   with the basis visible. The quantity input takes "170 g", "3/4 cup",
   "1 portion" and parses free text through `packages/nutrition`. A live
   preview shows kcal and macros. The `needs_density` flow offers the food's
   portions or a density input.
3. **Food detail / create custom food**: label-style form with a per 100 g /
   per 100 mL / per serving toggle. Density is optional. Barcode input (camera
   scanning with the `BarcodeDetector` API where available).
4. **Recipes**: builder with ingredient rows, yield and servings, and
   nutrient preview.
5. **Exercise**: Compendium search, duration, and computed kcal preview
   (shows the body mass it used).
6. **Body**: weight entry and trend chart.
7. **Stats**: daily table, 7/28/90-day summary cards, macro split, weight
   trend vs intake, timing heatmap, top foods. Each value shows coverage.
8. **Goals**: markdown editor, version history with diffs between versions,
   and a "why I changed it" note.
9. **Coach**: notes timeline (badge, linked goal version, 👍/👎), plus
   audit of agent access.
10. **Settings**: profile, timezone, tokens, grants (a matrix of grantee ×
    resource), export.

The client is offline-tolerant: queued writes with idempotency keys, replayed
when back online (v2).

## 15. iOS client (later, `apps/ios`)

* SwiftUI, with a client generated from `packages/api-contract/openapi.json`.
* Barcode scanning (VisionKit `DataScannerViewController`).
* **HealthKit import**: workouts (`HKWorkout` with activeEnergyBurned and
  duration) go to `exercise:batch` with `external_id = HKWorkout UUID`. Body
  mass goes to `body:batch`. Optionally, dietary energy is *exported* to
  HealthKit.
* Widgets: today's energy and protein, plus a quick-log intent (App Intents /
  Siri: "log my usual breakfast").

## 16. Deployment (`deploy/`)

`compose.yaml` (production):

| Service | Image | Notes |
|---|---|---|
| `postgres` | `postgres:18` | Volume `pgdata`. `shared_preload_libraries` default. Tuned for 1–2 GB RAM. Health check. |
| `server` | `ghcr.io/<owner>/metabolism-server` | Node 24 alpine/distroless, runs `dbmate up` on start (or a separate `migrate` job). Env: `DATABASE_URL`, `FDC_API_KEY`, `PUBLIC_URL`, `SESSION_SECRET`. |
| `web` | static build served by Caddy | |
| `caddy` | `caddy:2` | TLS, `/v1` and `/mcp` go to the server, `/` to the web. Security headers. |
| `datasets` | same image as server, `profiles: [tools]` | `docker compose run --rm datasets import --all` |
| `backup` | `postgres:18` + restic, `profiles: [ops]` | cron-like loop or host cron |

* `compose.dev.yaml`: Postgres on 5432, server with watch mode, web with the
  Vite dev server, and a seeded `@claude` user and demo data.
* Images are built in CI (GitHub Actions), multi-arch (amd64/arm64, so a
  Raspberry Pi 5 works).
* Config follows 12-factor (env vars). `PUBLIC_URL` is needed for OAuth
  redirect URIs and the MCP resource metadata.
* Ops: `/healthz`, structured JSON logs (pino), optional OpenTelemetry
  exporter.

## 17. Testing and CI

* **Unit:** `packages/nutrition`, covering quantity resolution, basis
  conversion, energy fallbacks, recipe math, and MET math, with
  property-based tests (fast-check) for round-tripping conversions.
* **Importer:** small fixture archives (a few foods per FDC data type,
  including the FNDDS nutrient-number quirk, SR `9999` portions, a Branded
  `MLT` drink, duplicate GTINs, and a superseded Foundation food) checked
  into `datasets/fixtures/`, plus golden-file assertions on the resulting
  rows.
* **API:** Testcontainers Postgres. Each route gets happy-path, authz-matrix
  and validation tests. OpenAPI drift check.
* **Stats:** a seeded synthetic month with known answers (coverage,
  weekday/weekend, adaptive TDEE within tolerance).
* **E2E:** Playwright on the web app for log-a-meal, create-recipe and
  edit-goal-with-conflict.
* **CI (GitHub Actions):** lint, typecheck, tests, build images, plus a weekly
  `datasets check-upstream` that opens an issue when an upstream ETag changes
  or a new FDC release appears.

## 18. Milestones

| Phase | Deliverables |
|---|---|
| **0. Repo skeleton** | pnpm workspace, `packages/db` with migrations for §5, dbmate, compose.dev, CI, `.gitattributes` for LFS, ADRs for §4.2 |
| **1. Core logging (MVP)** | Datasets CLI + FDC Foundation/SR/FNDDS import + Compendium. Auth (password + PAT), grants, goals, foods search/custom/recipes, meals, exercise, body, daily stats + summary, minimal web UI (Today, Log, Goals, Stats). |
| **2. Coach** | Digest, notes, MCP server + OAuth 2.1, `@claude` bootstrap, scheduled weekly review, barcode lookup (FDC API → OFF), FAO density mapping, Coach page, audit UI. |
| **3. Polish** | Passkeys, adaptive TDEE, timing/pattern detectors, offline queue, optional Branded bulk import, export, backups runbook. |
| **4. iOS** | SwiftUI app, HealthKit import, barcode scanner, widgets. |

## 19. Open questions

1. **Language/stack**: TypeScript (recommended here) or Python/FastAPI?
2. **Duet**: does it support user-added custom MCP connectors? If not, is a
   scheduled Claude task (path B) acceptable for now?
3. **Agent write scope**: should Claude ever be able to log meals (e.g. via
   voice in Claude) or edit goals? The default is no.
4. **Structured targets**: keep goals as pure text, or also add optional
   `goal_target` rows for adherence charts (§5.2)?
5. **Cup/fl-oz conventions**: US only, or per-user metric/UK options?
6. **Branded data**: lazy barcode lookups only, or the full deduped import
   (~467k products, a few GB in Postgres)?
7. **Compendium licensing**: is a transcribed CSV of MET values acceptable to
   commit, or should it be fetched or transcribed locally at import time?
8. **Hosting target**: VPS vs home server (affects TLS, backups, arm64).
9. **Units for display**: kcal or kJ default, and kg or lb for body mass?

---

## Appendix A: Core canonical nutrients and FDC mapping

FDC ids checked against `nutrient.csv` in the Oct 2026 release. For FNDDS,
use the "nbr" column.

| code | unit | FDC `nutrient.id` (priority order) | FDC nbr | OFF key |
|---|---|---|---|---|
| energy | kcal | 2048, 1008, 2047 (else computed) | 958, 208, 957 | `energy-kcal` |
| protein | g | 1003 | 203 | `proteins` |
| fat | g | 1004, 1085 | 204, 298 | `fat` |
| sat_fat | g | 1258 | 606 | `saturated-fat` |
| mufa | g | 1292 | 645 | `monounsaturated-fat` |
| pufa | g | 1293 | 646 | `polyunsaturated-fat` |
| trans_fat | g | 1257 | 605 | `trans-fat` |
| cholesterol | mg | 1253 | 601 | `cholesterol` (g in OFF → ×1000) |
| carb | g | 1005, 1050 | 205, 205.2 | `carbohydrates` |
| fiber | g | 1079, 2033 | 291, 293 | `fiber` |
| sugars | g | 2000, 1063 | 269, 269.3 | `sugars` |
| added_sugars | g | 1235 | 539 | `added-sugars` |
| alcohol | g | 1018 | 221 | `alcohol` (% vol in OFF, needs conversion; skip v1) |
| water | g | 1051 | 255 | – |
| caffeine | mg | 1057 | 262 | `caffeine` (g → ×1000) |
| sodium | mg | 1093 | 307 | `sodium` (g → ×1000) |
| potassium | mg | 1092 | 306 | `potassium` (g → ×1000) |
| calcium | mg | 1087 | 301 | `calcium` (g → ×1000) |
| iron | mg | 1089 | 303 | `iron` (g → ×1000) |
| magnesium | mg | 1090 | 304 | `magnesium` |
| phosphorus | mg | 1091 | 305 | `phosphorus` |
| zinc | mg | 1095 | 309 | `zinc` |
| vit_a_rae | µg | 1106 | 320 | `vitamin-a` (g → ×1e6) |
| vit_c | mg | 1162 | 401 | `vitamin-c` |
| vit_d | µg | 1114 | 328 | `vitamin-d` |
| vit_e | mg | 1109 | 323 | `vitamin-e` |
| vit_k | µg | 1185 | 430 | `vitamin-k` |
| vit_b12 | µg | 1178 | 418 | `vitamin-b12` |
| folate_dfe | µg | 1190 | 435 | `folates` |

`is_core` = energy, protein, fat, sat_fat, carb, fiber, sugars, added_sugars,
sodium, alcohol.

OFF stores most nutrients in **grams** in `_100g` fields, whatever the label
unit. Conversion factors live in `nutrient_source_map.factor`. **[Verify]**
each OFF unit against `data-fields.txt` before implementing.

## Appendix B: Glossary

* **Basis**: whether a nutrient value is per 100 g (mass) or per 100 mL
  (volume).
* **Coverage**: the fraction of logged energy for which a nutrient is known.
* **Foundation / SR Legacy / FNDDS / Branded**: FDC data types; see
  `research/usda-fdc.md` §1.
* **GTIN-14**: the 14-digit normalized barcode (UPC-A/EAN-13 left-padded).
* **MET**: metabolic equivalent of task. 1 MET ≈ resting energy expenditure.
* **PAT**: personal access token.
