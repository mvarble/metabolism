# metabolism

A self-hosted service for logging meals, exercise and body measurements, with
statistics and a REST + MCP API. An AI coach (Claude) can routinely read your
data and versioned goals, then leave tips.

**Status:** design phase. Nothing is implemented yet.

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

Planned layout (see SPEC §4.1): `apps/{server,web,ios}`,
`packages/{db,api-contract,nutrition}`, `datasets/` (manifests, LFS-mirrored
archives, import CLI), `deploy/` (Docker Compose).

Food composition data: U.S. Department of Agriculture, Agricultural Research
Service. FoodData Central, 2026. fdc.nal.usda.gov (CC0).
