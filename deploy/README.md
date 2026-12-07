# Deploying metabolism

The stack is one Postgres, the API server, and Caddy. Caddy serves the web client and terminates TLS. Everything is in `compose.yaml` and built from `docker/Dockerfile`.

| Service | Image (target) | Role |
|---|---|---|
| `postgres` | `postgres:18` | Data. Volume `pgdata`; tuned for a 1–2 GB host. |
| `server` | `metabolism-server` (`server`) | REST + MCP on :8080 (internal only). Applies pending migrations with dbmate on start; set `MIGRATE_ON_START=false` to run them yourself. |
| `web` | `metabolism-web` (`web`) | Caddy: the SPA at `/`, with `/v1`, `/mcp` and `/.well-known/oauth-*` proxied to `server`, plus security headers. Automatic HTTPS when `SITE_ADDRESS` is a domain. |
| `datasets` | `metabolism-datasets` (`datasets`) | Dataset CLI, profile `tools`. The LFS archives are mounted read-only. |
| `backup` | `postgres:18` running `backup.sh` | Nightly `pg_dump`, profile `ops`. |

## First start

```sh
git lfs pull                                   # FDC archives (datasets/archives)
cp deploy/.env.example deploy/.env             # set POSTGRES_PASSWORD, PUBLIC_URL, SITE_ADDRESS
docker compose -f deploy/compose.yaml up -d --build
docker compose -f deploy/compose.yaml --profile tools run --rm datasets import --all
docker compose -f deploy/compose.yaml exec -it server node dist/cli.js bootstrap --handle me --timezone America/Los_Angeles
docker compose -f deploy/compose.yaml exec server node dist/cli.js create-agent --owner me
```

- `bootstrap` prompts for the password. Without a terminal, set `METABOLISM_PASSWORD` instead.
- `create-agent` creates `@claude` with the default grants: read-only access plus writing notes. It prints an MCP token **once**. Keep it in your Claude connector settings or in a secrets manager.

`compose.yaml` builds the images by default. To use the multi-arch (amd64 and arm64) images that CI publishes instead, set `IMAGE_PREFIX=ghcr.io/<owner>/metabolism` in `.env` and run `docker compose pull`.

### Behind another proxy, or on a LAN

Set `SITE_ADDRESS=:80` and `HTTP_PORT` to the port to publish, then put your own TLS proxy in front. If you serve plain HTTP, `PUBLIC_URL` must start with `http://`. Otherwise the session cookie is marked Secure and browsers drop it.

### Barcode lookups

The server queries the FDC API first, then Open Food Facts, and caches the results. Without `FDC_API_KEY` it skips FDC and uses Open Food Facts only. Set `ENABLE_LOOKUPS=false` to keep all lookups local.

## Updates

```sh
git pull && git lfs pull
docker compose -f deploy/compose.yaml up -d --build     # migrations run on start
```

When a dataset release is re-pinned, run `datasets import <name>` again. Imports are idempotent, and foods that changed get new versions (SPEC §6).

## Backups

```sh
docker compose -f deploy/compose.yaml --profile ops up -d backup
docker compose -f deploy/compose.yaml --profile ops run --rm backup --once   # one dump now
```

Dumps go to `deploy/backups/metabolism-<UTC stamp>.dump` (git-ignored). They are taken at `BACKUP_HOUR` (UTC) and kept for `BACKUP_KEEP_DAYS`. A dump on the same disk is not a backup: copy the directory elsewhere, for example `restic backup deploy/backups` from host cron, or rclone to object storage.

Restore into a running stack:

```sh
docker compose -f deploy/compose.yaml stop server
docker compose -f deploy/compose.yaml exec -T postgres \
  pg_restore --clean --if-exists -U metabolism -d metabolism < deploy/backups/metabolism-<stamp>.dump
docker compose -f deploy/compose.yaml start server
```

## Development database

`compose.dev.yaml` starts only Postgres on :5432 with the database `metabolism_dev`. The server and web client run with pnpm; see the root README.

## Images in CI

`.github/workflows/ci.yml` runs typecheck, migrations, a check that the generated DB types are current, the tests, the OpenAPI drift check and the build. It then builds the three images. Pushes to `main` publish them to `ghcr.io/<owner>/metabolism-{server,web,datasets}` for amd64 and arm64.

`datasets-upstream.yml` runs weekly. It opens an issue when a pinned upstream archive changes.
