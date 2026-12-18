# syntax=docker/dockerfile:1
# Metabolism server image: REST + MCP API, the built web client, and the
# datasets CLI. Build from the repository root:
#   docker build -f deploy/docker/server.Dockerfile -t metabolism-server:local .

FROM node:24-alpine AS build
WORKDIR /src
RUN corepack enable
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY apps/server/package.json apps/server/
COPY apps/web/package.json apps/web/
COPY packages/db/package.json packages/db/
COPY packages/nutrition/package.json packages/nutrition/
COPY packages/api-contract/package.json packages/api-contract/
COPY datasets/cli/package.json datasets/cli/
RUN pnpm install --frozen-lockfile
COPY . .
RUN pnpm --filter @metabolism/web build && pnpm --filter @metabolism/server build

FROM node:24-alpine AS runtime
ENV NODE_ENV=production
WORKDIR /app
# Only the native module stays outside the bundle; version follows the lockfile.
COPY --from=build /src/apps/server/package.json /tmp/server-package.json
RUN ARGON2=$(node -p "require('/tmp/server-package.json').dependencies['@node-rs/argon2']") \
 && npm install --omit=dev --no-audit --no-fund "@node-rs/argon2@${ARGON2}" \
 && rm /tmp/server-package.json && npm cache clean --force
COPY --from=build /src/apps/server/dist/*.mjs ./
COPY --from=build /src/apps/web/dist ./web
COPY --from=build /src/packages/db/migrations ./migrations
COPY --from=build /src/datasets/mappings ./mappings
COPY --from=build /src/datasets/manifests ./manifests
ARG GIT_SHA=unknown
ENV PORT=3000 HOST=0.0.0.0 \
    WEB_DIST=/app/web MIGRATIONS_DIR=/app/migrations MAPPINGS_DIR=/app/mappings \
    MANIFESTS_DIR=/app/manifests DATASETS_CACHE=/data/datasets IMPORTER_GIT=${GIT_SHA}
RUN mkdir -p /data/datasets && chown -R node:node /data
USER node
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s --start-period=60s CMD wget -qO- http://127.0.0.1:3000/readyz >/dev/null || exit 1
CMD ["node", "server.mjs"]
