# ADR 0001: Decisions for the first implementation

Date: 2026-12-18 · Status: accepted

The owner asked for the system to be built without further questions, so the
open questions in SPEC §19 and the "[Decision, Open: confirm]" items were
settled as below. Each can be revisited; most are one setting or one module.

| # | Question | Decision | Why |
|---|---|---|---|
| §4.2 / §19.1 | Language and stack | TypeScript everywhere: Node (22+ dev, 24 in the image), pnpm workspace, Fastify 5 + Zod 4 (`fastify-type-provider-zod`), Kysely + `pg`, React 19 + Vite + TanStack Query. | One language shares the nutrition math between server and web (`packages/nutrition`). |
| §4.2 | Migrations | dbmate-format SQL in `packages/db/migrations`, applied by a ~60-line runner that writes dbmate's `schema_migrations` table. | Keeps plain up/down SQL and dbmate compatibility without shipping the dbmate binary in the image. |
| §16 | Caddy | Not used. The host's nginx terminates TLS (`deploy/nginx/metabolism`, wildcard cert), and the server container also serves the built web client. | The host already runs nginx with a wildcard certificate for its other services. One container fewer. |
| §6 | Staging | FDC archives are parsed and validated in memory, then published in one transaction. No `staging_<release>` schema. | Foundation, SR Legacy and FNDDS together are < 1M nutrient rows (an import takes ~20 s). Branded (3 GB) isn't imported, so `COPY` staging isn't needed yet. The "failed import leaves the catalogue untouched" guarantee holds. |
| §6.4 | Version grouping | `food.group_key` (`fdc:<kind>:ndb_number:<n>` or `fndds_code`), plus a `content_hash` so re-importing an unchanged food is a no-op. Superseded Foundation rows without an NDB number inherit it from a same-named sibling. | Matches research §3.6 (67–74 superseded Foundation rows; we merge 68). |
| §19.2 | Claude Duet | Path A (remote MCP + OAuth 2.1 with dynamic client registration and PKCE) and path B (PAT acting as `@claude`) are both implemented. | Works whether or not Duet accepts custom connectors. |
| §19.3 | Agent write scope | Default `@claude` grants per §12.2 (read on profile/goals/meals/exercise/body/stats/foods, write on notes). `log_meal` exists but needs an explicit `meals:write` grant. | Least privilege; the owner can widen it in Settings. |
| §12 | Who the OAuth token acts as | On the consent page an admin picks either the `@claude` agent account (recommended: badged notes, limited to its grants) or themselves. | Keeps the agent-user model of §12.2 while making the connector usable. |
| §19.4 | Structured targets | Goals stay free text (v1). | The spec says the text is the source of truth. |
| §19.5 | Units | US customary cup/fl oz only. | No demand for metric cups yet; it's one table (`packages/nutrition/src/units.ts`). |
| §19.6 | Branded data | Lazy barcode lookups only: local GTIN alias → FDC API (if `FDC_API_KEY` is set) → Open Food Facts, cached as `kind='branded'` foods. | As recommended in research §6. |
| §19.7 | Compendium | Not committed. The importer fetches the 22 heading pages from pacompendium.com, parses the tables (1,111 activities), verifies them against a pinned sha256 of the parsed rows, and stores METs unaltered. | Avoids redistributing the Compendium. |
| §19.8 | Hosting | Home server (`/yotta` storage, host nginx, restic for `/yotta/storage`). Live Postgres data stays outside the backed-up tree; a nightly `pg_dump -Fc` lands in `/yotta/storage/metabolism/backups`. | A file-level copy of a running database isn't consistent. |
| §19.9 | Display units | kcal and kg. | |
| §10.1 | "Complete day" heuristic without a TDEE | ≥ 2 meals and ≥ 1200 kcal when the profile is too incomplete for a static TDEE. | §10.1 assumes a TDEE; this is the fallback. |
| §10.5 | Stats implementation | The range is loaded once (per-item nutrient amounts from the `v_meal_item_nutrients` view) and aggregated in TypeScript. No cache table. | Single user, small volumes; the spec says to cache only if profiling shows a need. |
| — | Deferred | Passkeys, the FAO/INFOODS density mapping, OpenTelemetry, the offline write queue, the iOS app, Branded bulk import. | Phase 3/4 items in SPEC §18. |
