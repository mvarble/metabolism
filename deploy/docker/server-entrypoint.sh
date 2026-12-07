#!/bin/sh
set -eu
# Apply pending migrations before starting (SPEC §16). Set MIGRATE_ON_START=false
# to run them as a separate step: docker compose run --rm server dbmate ... up
if [ "${MIGRATE_ON_START:-true}" = "true" ]; then
  dbmate --url "$DATABASE_URL" --migrations-dir /app/migrations --no-dump-schema --wait --wait-timeout 60s up
fi
exec "$@"
