# syntax=docker/dockerfile:1.7
# One Dockerfile, three targets (SPEC §16):
#   server    – REST + MCP API; applies migrations on start (MIGRATE_ON_START=true)
#   datasets  – dataset CLI (fetch / verify / import), same base as server
#   web       – Caddy serving the built SPA and reverse-proxying /v1 and /mcp
# Build from the repo root:  docker build -f deploy/docker/Dockerfile --target server .

ARG NODE_IMAGE=node:24-bookworm-slim

FROM ${NODE_IMAGE} AS base
ENV PNPM_HOME=/pnpm PATH=/pnpm:$PATH CI=true
RUN corepack enable && corepack prepare pnpm@10.28.0 --activate
WORKDIR /src

# ---- dependencies: only manifests, so this layer survives source edits
FROM base AS deps
COPY pnpm-lock.yaml pnpm-workspace.yaml package.json .npmrc ./
COPY apps/server/package.json apps/server/
COPY apps/web/package.json apps/web/
COPY packages/db/package.json packages/db/
COPY packages/nutrition/package.json packages/nutrition/
COPY packages/api-contract/package.json packages/api-contract/
COPY datasets/cli/package.json datasets/cli/
RUN --mount=type=cache,id=pnpm,target=/pnpm/store pnpm install --frozen-lockfile

# ---- build everything, then cut self-contained production trees
FROM deps AS build
COPY . .
RUN pnpm -r build
RUN --mount=type=cache,id=pnpm,target=/pnpm/store \
    pnpm --filter @metabolism/server deploy --prod --legacy /out/server && \
    pnpm --filter @metabolism/datasets deploy --prod --legacy /out/datasets
# dbmate ships per-platform binaries via npm (a devDependency of packages/db)
RUN cp "$(find node_modules/.pnpm -path '*@dbmate/linux-*/bin/dbmate' -type f | head -1)" /out/dbmate && /out/dbmate --version

# ---- server
FROM ${NODE_IMAGE} AS server
ENV NODE_ENV=production PORT=8080 HOST=0.0.0.0 MIGRATE_ON_START=true
WORKDIR /app
COPY --from=build /out/dbmate /usr/local/bin/dbmate
COPY --from=build --chown=node:node /out/server ./
COPY --from=build --chown=node:node /src/packages/db/migrations ./migrations
COPY deploy/docker/server-entrypoint.sh /usr/local/bin/server-entrypoint
USER node
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=3s --start-period=20s \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||8080)+'/healthz').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"
ENTRYPOINT ["server-entrypoint"]
CMD ["node", "dist/main.js"]

# ---- datasets CLI (archives and the download cache are mounted as volumes)
FROM ${NODE_IMAGE} AS datasets
ENV NODE_ENV=production METABOLISM_ROOT=/repo DATASETS_CACHE_DIR=/cache
WORKDIR /app
COPY --from=build --chown=node:node /out/datasets ./
COPY --chown=node:node pnpm-workspace.yaml /repo/
COPY --chown=node:node datasets/manifests /repo/datasets/manifests
RUN mkdir -p /cache /repo/datasets/archives && chown node:node /cache /repo/datasets/archives
USER node
ENTRYPOINT ["node", "dist/main.js"]
CMD ["list"]

# ---- web (static SPA behind Caddy)
FROM caddy:2 AS web
COPY deploy/caddy/Caddyfile /etc/caddy/Caddyfile
COPY --from=build /src/apps/web/dist /srv
