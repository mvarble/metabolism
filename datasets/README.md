# datasets

Pinned upstream data and the tooling that loads it (SPEC §6).

| Path | What |
|---|---|
| `manifests/*.json` | One file per pinned release: URL(s), sha256, size, ETag, required members, licence, citation |
| `archives/` | Git LFS mirrors of pinned archives that are stable and redistributable (FDC is CC0) |
| `fixtures/` | Tiny cuts of the FDC archives used by tests (`make_fixtures.py` regenerates them) |
| `cli/` | `@metabolism/datasets`: fetch → verify → stage → transform → publish |

## Usage

```sh
export DATABASE_URL='postgres://metabolism:metabolism@localhost:5432/metabolism_dev?sslmode=disable'
pnpm db:up
pnpm datasets list
pnpm datasets import --all          # Compendium, then FDC Foundation, SR Legacy, FNDDS
pnpm datasets check-upstream        # exit 2 if an upstream archive changed
```

Importing a release twice is a no-op. A newer release supersedes foods whose
FDC id changed; foods referenced by logs are never deleted.

Archives are taken from the local cache (`.cache/datasets`), then the LFS
mirror, then upstream. Upstream downloads are retried until the pinned sha256
arrives, because FDC's servers have served two different files under one URL
(see `docs/research/usda-fdc.md` §2.1).

## Pinning a new FDC release

```sh
pnpm datasets pin https://fdc.nal.usda.gov/fdc-datasets/FoodData_Central_foundation_food_csv_2027-04-29.zip \
  --name fdc_foundation_food_csv_2027-04-29 --kind fdc_foundation --released-on 2027-04-29 --lfs
cp .cache/datasets/fdc/FoodData_Central_foundation_food_csv_2027-04-29.zip datasets/archives/fdc/
pnpm datasets import fdc_foundation_food_csv_2027-04-29
```

## Compendium of Physical Activities

The 2024 Adult Compendium asks users to cite it and not to alter MET values.
Rather than committing a copy, the importer fetches the per-heading pages from
pacompendium.com at import time and checks a sha256 over the parsed rows
(`pnpm datasets pin-compendium` re-pins after a reviewed upstream change). As
of 2026-12-07 the pages list 1,111 activities; the paper reports 1,114.

## Behind a proxy

Downloads honour `HTTPS_PROXY`/`NO_PROXY` (via undici's `EnvHttpProxyAgent`).
