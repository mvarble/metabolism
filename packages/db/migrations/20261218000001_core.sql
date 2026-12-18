-- migrate:up
-- SPEC §5. Primary keys use Postgres 18's built-in uuidv7().

CREATE EXTENSION IF NOT EXISTS citext;
CREATE EXTENSION IF NOT EXISTS pg_trgm;
CREATE EXTENSION IF NOT EXISTS unaccent;
CREATE EXTENSION IF NOT EXISTS btree_gist;

CREATE FUNCTION unaccent_immutable(text) RETURNS text
  LANGUAGE sql IMMUTABLE PARALLEL SAFE STRICT
  AS $$ SELECT public.unaccent('public.unaccent'::regdictionary, $1) $$;

-- §5.1 users, credentials, access ------------------------------------------

CREATE TYPE user_kind AS ENUM ('human', 'agent', 'system');

CREATE TABLE app_user (
  id            uuid PRIMARY KEY DEFAULT uuidv7(),
  handle        citext UNIQUE NOT NULL CHECK (handle ~ '^[a-z0-9_][a-z0-9_.-]{0,62}$'),
  display_name  text NOT NULL,
  kind          user_kind NOT NULL DEFAULT 'human',
  timezone      text NOT NULL DEFAULT 'UTC',
  is_admin      boolean NOT NULL DEFAULT false,
  created_at    timestamptz NOT NULL DEFAULT now(),
  disabled_at   timestamptz
);

CREATE TABLE user_profile (
  user_id        uuid PRIMARY KEY REFERENCES app_user(id) ON DELETE CASCADE,
  sex_for_bmr    text CHECK (sex_for_bmr IN ('male','female')),
  birth_date     date,
  height_cm      numeric(5,1),
  activity_level text CHECK (activity_level IN ('sedentary','light','moderate','active','very_active')),
  default_weight_kg numeric(6,3),
  updated_at     timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE credential_password (
  user_id    uuid PRIMARY KEY REFERENCES app_user(id) ON DELETE CASCADE,
  hash       text NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE credential_passkey (
  id            uuid PRIMARY KEY DEFAULT uuidv7(),
  user_id       uuid NOT NULL REFERENCES app_user(id) ON DELETE CASCADE,
  credential_id bytea UNIQUE NOT NULL,
  public_key    bytea NOT NULL,
  sign_count    bigint NOT NULL DEFAULT 0,
  created_at    timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE api_token (
  id           uuid PRIMARY KEY DEFAULT uuidv7(),
  user_id      uuid NOT NULL REFERENCES app_user(id) ON DELETE CASCADE,
  name         text NOT NULL,
  token_hash   bytea UNIQUE NOT NULL,
  scopes       text[] NOT NULL,
  oauth_client text,
  expires_at   timestamptz,
  last_used_at timestamptz,
  revoked_at   timestamptz,
  created_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX api_token_user ON api_token (user_id);

-- Browser sessions (cookie holds the secret; we store its sha256).
CREATE TABLE session (
  id_hash     bytea PRIMARY KEY,
  user_id     uuid NOT NULL REFERENCES app_user(id) ON DELETE CASCADE,
  csrf_token  text NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  expires_at  timestamptz NOT NULL,
  last_seen_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX session_by_user ON session (user_id);

CREATE TYPE resource AS ENUM ('profile','goals','meals','exercise','body','notes','foods','stats');
CREATE TYPE access_level AS ENUM ('read','write');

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
CREATE INDEX access_grant_grantee ON access_grant (grantee_id);

-- OAuth 2.1 (MCP connector, SPEC §12.1 path A) ------------------------------

CREATE TABLE oauth_client (
  id             text PRIMARY KEY,
  name           text NOT NULL,
  redirect_uris  text[] NOT NULL,
  created_at     timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE oauth_code (
  code_hash       bytea PRIMARY KEY,
  client_id       text NOT NULL REFERENCES oauth_client(id) ON DELETE CASCADE,
  user_id         uuid NOT NULL REFERENCES app_user(id) ON DELETE CASCADE,
  redirect_uri    text NOT NULL,
  code_challenge  text NOT NULL,
  scopes          text[] NOT NULL,
  resource        text,
  expires_at      timestamptz NOT NULL,
  used_at         timestamptz
);

CREATE TABLE oauth_refresh (
  token_hash   bytea PRIMARY KEY,
  client_id    text NOT NULL REFERENCES oauth_client(id) ON DELETE CASCADE,
  user_id      uuid NOT NULL REFERENCES app_user(id) ON DELETE CASCADE,
  scopes       text[] NOT NULL,
  family       uuid NOT NULL,
  expires_at   timestamptz NOT NULL,
  used_at      timestamptz,
  revoked_at   timestamptz,
  created_at   timestamptz NOT NULL DEFAULT now()
);

-- Idempotency-Key replay store (SPEC §9.1).
CREATE TABLE idempotency_key (
  user_id     uuid NOT NULL REFERENCES app_user(id) ON DELETE CASCADE,
  key         text NOT NULL,
  method      text NOT NULL,
  path        text NOT NULL,
  status      integer NOT NULL,
  body        jsonb,
  created_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, key)
);

-- §5.2 goals ------------------------------------------------------------------

CREATE TABLE goal_version (
  user_id     uuid NOT NULL REFERENCES app_user(id) ON DELETE CASCADE,
  version     integer NOT NULL CHECK (version >= 1),
  body        text NOT NULL,
  change_note text,
  created_at  timestamptz NOT NULL DEFAULT now(),
  created_by  uuid NOT NULL REFERENCES app_user(id),
  PRIMARY KEY (user_id, version)
);

-- §5.3 provenance -------------------------------------------------------------

CREATE TABLE data_source (
  id          text PRIMARY KEY,
  name        text NOT NULL,
  licence     text NOT NULL,
  attribution text,
  homepage    text
);

INSERT INTO data_source (id, name, licence, attribution, homepage) VALUES
  ('fdc', 'USDA FoodData Central', 'CC0-1.0',
   'U.S. Department of Agriculture, Agricultural Research Service. FoodData Central. fdc.nal.usda.gov.', 'https://fdc.nal.usda.gov'),
  ('off', 'Open Food Facts', 'ODbL-1.0',
   'Data from Open Food Facts (openfoodfacts.org), available under the Open Database License.', 'https://world.openfoodfacts.org'),
  ('compendium', '2024 Adult Compendium of Physical Activities', 'cite; MET values unaltered',
   'Herrmann SD, et al. 2024 Adult Compendium of Physical Activities. J Sport Health Sci. 2024;13(1):6-12. pacompendium.com', 'https://pacompendium.com'),
  ('fao_density', 'FAO/INFOODS Density Database', 'see source', 'FAO/INFOODS Density Database Version 2.0 (2012).', 'https://www.fao.org/infoods'),
  ('user', 'User entered', 'private', NULL, NULL);

CREATE TABLE dataset_release (
  id            uuid PRIMARY KEY DEFAULT uuidv7(),
  source_id     text NOT NULL REFERENCES data_source(id),
  name          text UNIQUE NOT NULL,
  released_on   date,
  manifest      jsonb NOT NULL,
  sha256        text NOT NULL,
  imported_at   timestamptz NOT NULL DEFAULT now(),
  importer_git  text NOT NULL,
  stats         jsonb NOT NULL
);

-- §5.4 nutrients --------------------------------------------------------------

CREATE TABLE nutrient (
  id          smallint PRIMARY KEY,
  code        text UNIQUE NOT NULL,
  name        text NOT NULL,
  unit        text NOT NULL CHECK (unit IN ('kcal','g','mg','ug','IU')),
  category    text NOT NULL,
  sort_order  smallint NOT NULL,
  is_core     boolean NOT NULL DEFAULT false
);

CREATE TABLE nutrient_source_map (
  nutrient_id    smallint NOT NULL REFERENCES nutrient(id),
  source_id      text NOT NULL REFERENCES data_source(id),
  source_key     text NOT NULL,
  key_kind       text NOT NULL CHECK (key_kind IN ('fdc_id','fdc_nbr','off_key')),
  priority       smallint NOT NULL,
  factor         numeric NOT NULL DEFAULT 1,
  PRIMARY KEY (source_id, key_kind, source_key)
);

-- §5.5 foods ------------------------------------------------------------------

CREATE TYPE food_kind  AS ENUM ('generic','branded','survey','recipe','custom');
CREATE TYPE food_basis AS ENUM ('mass','volume');

CREATE TABLE food (
  id                 uuid PRIMARY KEY DEFAULT uuidv7(),
  kind               food_kind NOT NULL,
  name               text NOT NULL,
  brand              text,
  category           text,
  owner_id           uuid REFERENCES app_user(id) ON DELETE CASCADE,
  release_id         uuid REFERENCES dataset_release(id),
  source_id          text NOT NULL REFERENCES data_source(id),
  source_quality     smallint NOT NULL,
  reported_basis     food_basis NOT NULL DEFAULT 'mass',
  density_g_per_ml   numeric(8,5) CHECK (density_g_per_ml > 0),
  density_source     text,
  energy_kcal_per_100g  numeric(10,3),
  energy_kcal_per_100ml numeric(10,3),
  energy_method      text CHECK (energy_method IN
                       ('reported','atwater_specific','atwater_general','computed_4_9_4','recipe_sum','user')),
  default_serving_g  numeric(12,4),
  default_serving_ml numeric(12,4),
  serving_label      text,
  recipe_yield_g     numeric(12,4),
  recipe_servings    numeric(8,3),
  flags              text[] NOT NULL DEFAULT '{}',
  -- Importer bookkeeping: versions of one upstream food share group_key;
  -- content_hash makes re-imports of unchanged foods a no-op.
  group_key          text,
  content_hash       text,
  supersedes_id      uuid REFERENCES food(id),
  is_current         boolean NOT NULL DEFAULT true,
  search_tsv         tsvector GENERATED ALWAYS AS
                       (to_tsvector('simple', unaccent_immutable(coalesce(brand,'') || ' ' || name))) STORED,
  created_at         timestamptz NOT NULL DEFAULT now(),
  CHECK (owner_id IS NOT NULL OR kind NOT IN ('custom','recipe'))
);
CREATE INDEX food_search_tsv ON food USING gin (search_tsv) WHERE is_current;
CREATE INDEX food_name_trgm  ON food USING gin (name gin_trgm_ops) WHERE is_current;
CREATE INDEX food_owner ON food (owner_id) WHERE owner_id IS NOT NULL;
CREATE INDEX food_supersedes ON food (supersedes_id);
CREATE INDEX food_group_key ON food (group_key) WHERE is_current;

CREATE TABLE food_nutrient (
  food_id      uuid NOT NULL REFERENCES food(id) ON DELETE CASCADE,
  nutrient_id  smallint NOT NULL REFERENCES nutrient(id),
  per_100g     numeric(14,6),
  per_100ml    numeric(14,6),
  source_key   text,
  derivation   text,
  data_points  integer,
  covered_fraction numeric(4,3),
  PRIMARY KEY (food_id, nutrient_id),
  CHECK (per_100g IS NOT NULL OR per_100ml IS NOT NULL)
);

CREATE TABLE food_alias (
  food_id    uuid NOT NULL REFERENCES food(id) ON DELETE CASCADE,
  kind       text NOT NULL CHECK (kind IN ('fdc_id','gtin14','gtin_raw','off_code','ndb_number','fndds_code','cnf_code')),
  value      text NOT NULL,
  is_primary boolean NOT NULL DEFAULT false,
  PRIMARY KEY (kind, value, food_id)
);
CREATE INDEX food_alias_lookup ON food_alias (kind, value);
CREATE INDEX food_alias_food ON food_alias (food_id);

CREATE TABLE food_portion (
  id          uuid PRIMARY KEY DEFAULT uuidv7(),
  food_id     uuid NOT NULL REFERENCES food(id) ON DELETE CASCADE,
  label       text NOT NULL,
  amount      numeric(10,4) NOT NULL DEFAULT 1,
  unit        text,
  gram_weight numeric(12,4),
  volume_ml   numeric(12,4),
  sort_order  smallint NOT NULL DEFAULT 0,
  source_key  text
);
CREATE INDEX food_portion_food ON food_portion (food_id);

CREATE TABLE recipe_component (
  recipe_id     uuid NOT NULL REFERENCES food(id) ON DELETE CASCADE,
  position      smallint NOT NULL,
  component_id  uuid NOT NULL REFERENCES food(id),
  quantity_g    numeric(12,4),
  quantity_ml   numeric(12,4),
  entered       jsonb NOT NULL,
  PRIMARY KEY (recipe_id, position)
);

-- Read-time basis fill from density (SPEC §5.5).
CREATE VIEW food_nutrient_resolved AS
SELECT fn.food_id, fn.nutrient_id,
       coalesce(fn.per_100g, fn.per_100ml / f.density_g_per_ml) AS per_100g,
       (fn.per_100g IS NULL AND f.density_g_per_ml IS NOT NULL) AS per_100g_derived,
       coalesce(fn.per_100ml, fn.per_100g * f.density_g_per_ml) AS per_100ml,
       (fn.per_100ml IS NULL AND f.density_g_per_ml IS NOT NULL) AS per_100ml_derived,
       fn.source_key, fn.derivation, fn.covered_fraction
FROM food_nutrient fn JOIN food f ON f.id = fn.food_id;

-- §5.6 exercise ---------------------------------------------------------------

CREATE TABLE exercise_type (
  id               uuid PRIMARY KEY DEFAULT uuidv7(),
  source_id        text NOT NULL REFERENCES data_source(id),
  release_id       uuid REFERENCES dataset_release(id),
  code             text,
  major_heading    text,
  name             text NOT NULL,
  met              numeric(5,2),
  owner_id         uuid REFERENCES app_user(id) ON DELETE CASCADE,
  is_current       boolean NOT NULL DEFAULT true,
  search_tsv       tsvector GENERATED ALWAYS AS (to_tsvector('english', coalesce(major_heading,'') || ' ' || name)) STORED
);
CREATE INDEX exercise_type_tsv ON exercise_type USING gin (search_tsv) WHERE is_current;
CREATE INDEX exercise_type_trgm ON exercise_type USING gin (name gin_trgm_ops) WHERE is_current;
CREATE UNIQUE INDEX exercise_type_code ON exercise_type (source_id, code) WHERE is_current AND code IS NOT NULL;

-- §5.7 personal logs ------------------------------------------------------------

CREATE TYPE meal_slot AS ENUM ('breakfast','lunch','dinner','snack','other');
CREATE TYPE entry_source AS ENUM ('web','ios','api','agent','healthkit','import');

CREATE TABLE meal (
  id           uuid PRIMARY KEY DEFAULT uuidv7(),
  user_id      uuid NOT NULL REFERENCES app_user(id) ON DELETE CASCADE,
  occurred_at  timestamptz NOT NULL,
  local_date   date NOT NULL,
  tz           text NOT NULL,
  slot         meal_slot NOT NULL DEFAULT 'other',
  note         text,
  source       entry_source NOT NULL,
  created_by   uuid NOT NULL REFERENCES app_user(id),
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now(),
  deleted_at   timestamptz
);
CREATE INDEX meal_user_date ON meal (user_id, local_date) WHERE deleted_at IS NULL;

CREATE TABLE meal_item (
  id           uuid PRIMARY KEY DEFAULT uuidv7(),
  meal_id      uuid NOT NULL REFERENCES meal(id) ON DELETE CASCADE,
  position     smallint NOT NULL,
  food_id      uuid NOT NULL REFERENCES food(id),
  entered_amount numeric(12,4) NOT NULL,
  entered_unit   text NOT NULL,
  portion_id     uuid REFERENCES food_portion(id),
  mass_g       numeric(12,4),
  volume_ml    numeric(12,4),
  energy_kcal  numeric(10,3),
  protein_g    numeric(10,3),
  fat_g        numeric(10,3),
  carb_g       numeric(10,3),
  fiber_g      numeric(10,3),
  alcohol_g    numeric(10,3),
  CHECK (mass_g IS NOT NULL OR volume_ml IS NOT NULL)
);
CREATE INDEX meal_item_meal ON meal_item (meal_id);
CREATE INDEX meal_item_food ON meal_item (food_id);

CREATE TYPE energy_out_method AS ENUM ('met_gross','met_net','device','user');

CREATE TABLE exercise_log (
  id                uuid PRIMARY KEY DEFAULT uuidv7(),
  user_id           uuid NOT NULL REFERENCES app_user(id) ON DELETE CASCADE,
  started_at        timestamptz NOT NULL,
  local_date        date NOT NULL,
  tz                text NOT NULL,
  duration_s        integer NOT NULL CHECK (duration_s > 0),
  exercise_type_id  uuid REFERENCES exercise_type(id),
  label             text,
  met_used          numeric(5,2),
  body_mass_kg_used numeric(6,3),
  energy_kcal       numeric(8,2),
  energy_method     energy_out_method NOT NULL,
  distance_m        numeric(10,2),
  avg_hr_bpm        smallint,
  details           jsonb,
  source            entry_source NOT NULL,
  external_id       text,
  created_by        uuid NOT NULL REFERENCES app_user(id),
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now(),
  deleted_at        timestamptz,
  UNIQUE (user_id, source, external_id)
);
CREATE INDEX exercise_user_date ON exercise_log (user_id, local_date) WHERE deleted_at IS NULL;

CREATE TYPE body_metric AS ENUM ('weight_kg','body_fat_pct','waist_cm','resting_hr_bpm','sleep_h','steps');

CREATE TABLE body_measurement (
  id           uuid PRIMARY KEY DEFAULT uuidv7(),
  user_id      uuid NOT NULL REFERENCES app_user(id) ON DELETE CASCADE,
  measured_at  timestamptz NOT NULL,
  local_date   date NOT NULL,
  tz           text NOT NULL,
  metric       body_metric NOT NULL,
  value        numeric(10,3) NOT NULL,
  source       entry_source NOT NULL,
  external_id  text,
  created_by   uuid NOT NULL REFERENCES app_user(id),
  created_at   timestamptz NOT NULL DEFAULT now(),
  deleted_at   timestamptz,
  UNIQUE (user_id, metric, source, external_id)
);
CREATE INDEX body_user_metric_date ON body_measurement (user_id, metric, local_date) WHERE deleted_at IS NULL;

-- Optional "day complete" marks (SPEC §10.1).
CREATE TABLE day_mark (
  user_id     uuid NOT NULL REFERENCES app_user(id) ON DELETE CASCADE,
  local_date  date NOT NULL,
  complete    boolean NOT NULL,
  updated_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, local_date)
);

-- §5.8 notes --------------------------------------------------------------------

CREATE TYPE note_kind AS ENUM ('tip','observation','question','journal');

CREATE TABLE note (
  id            uuid PRIMARY KEY DEFAULT uuidv7(),
  user_id       uuid NOT NULL REFERENCES app_user(id) ON DELETE CASCADE,
  author_id     uuid NOT NULL REFERENCES app_user(id) ON DELETE CASCADE,
  kind          note_kind NOT NULL,
  title         text,
  body          text NOT NULL CHECK (octet_length(body) <= 8192),
  goal_version  integer,
  period_start  date,
  period_end    date,
  refs          jsonb,
  created_at    timestamptz NOT NULL DEFAULT now(),
  acknowledged_at timestamptz,
  feedback      smallint CHECK (feedback IN (-1,0,1)),
  FOREIGN KEY (user_id, goal_version) REFERENCES goal_version(user_id, version),
  CHECK (kind <> 'tip' OR goal_version IS NOT NULL)
);
CREATE INDEX note_user_created ON note (user_id, created_at DESC);

-- §5.9 audit --------------------------------------------------------------------

CREATE TABLE audit_event (
  id          bigserial PRIMARY KEY,
  at          timestamptz NOT NULL DEFAULT now(),
  actor_id    uuid REFERENCES app_user(id) ON DELETE SET NULL,
  token_id    uuid REFERENCES api_token(id) ON DELETE SET NULL,
  owner_id    uuid REFERENCES app_user(id) ON DELETE CASCADE,
  action      text NOT NULL,
  target      text,
  ip          inet,
  detail      jsonb
);
CREATE INDEX audit_owner_at ON audit_event (owner_id, at DESC);
CREATE INDEX audit_actor_at ON audit_event (actor_id, at DESC);

-- §10.5 per-item nutrient amounts (SPEC §7.2 in SQL).
CREATE VIEW v_meal_item_nutrients AS
SELECT m.user_id, m.local_date, m.id AS meal_id, mi.id AS meal_item_id, fn.nutrient_id,
       CASE
         WHEN fn.per_100g  IS NOT NULL AND mi.mass_g    IS NOT NULL THEN fn.per_100g  * mi.mass_g / 100
         WHEN fn.per_100ml IS NOT NULL AND mi.volume_ml IS NOT NULL THEN fn.per_100ml * mi.volume_ml / 100
         WHEN f.density_g_per_ml IS NOT NULL AND fn.per_100g  IS NOT NULL AND mi.volume_ml IS NOT NULL
           THEN fn.per_100g * mi.volume_ml * f.density_g_per_ml / 100
         WHEN f.density_g_per_ml IS NOT NULL AND fn.per_100ml IS NOT NULL AND mi.mass_g IS NOT NULL
           THEN fn.per_100ml * mi.mass_g / f.density_g_per_ml / 100
       END AS amount
FROM meal m
JOIN meal_item mi ON mi.meal_id = m.id
JOIN food f ON f.id = mi.food_id
JOIN food_nutrient fn ON fn.food_id = mi.food_id
WHERE m.deleted_at IS NULL;

-- migrate:down
DROP SCHEMA public CASCADE;
CREATE SCHEMA public;
