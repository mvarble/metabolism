#!/usr/bin/env bash
# Drop and recreate the dev database, migrate, seed, regenerate types.
set -euo pipefail
cd "$(dirname "$0")"
: "${DATABASE_URL:=postgres://metabolism:dev@127.0.0.1:55432/metabolism}"
psql_() { docker exec -i metabolism_dev_pg psql -q -U metabolism -d postgres "$@"; }
psql_ -c 'DROP DATABASE IF EXISTS metabolism WITH (FORCE)' -c 'CREATE DATABASE metabolism'
DATABASE_URL=$DATABASE_URL npx tsx src/cli.ts migrate
DATABASE_URL=$DATABASE_URL pnpm -s codegen
