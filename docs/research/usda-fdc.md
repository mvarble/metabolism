# USDA FoodData Central (FDC): research notes

Investigated 2026-12-04 against the **October 2026** FDC release, plus
SR Legacy (April 2018, frozen) and FNDDS 2021–2023 (October 2024 release).
Every number below comes from running `scripts/research/fdc_profile.py` and
`scripts/research/fdc_branded_profile.py` on the downloaded archives. Re-run
them to check a later release.

## TL;DR

| Belief going in | What I found |
|---|---|
| "Downloads are in some nasty Microsoft format" | **Mostly no longer true.** Current releases ship as zipped **CSV** and **JSON**. MS Access (`.accdb`/`.mdb`) was offered for full downloads only through Oct 2021, for the pre-FDC 2018 Branded database, and for the historical SR archives (SR11–SR28, which also come as Excel and ASCII). Each zip does still include a `Download API Field Descriptions.xlsx`, but only as documentation. |
| "Some data is missing" | **True, and it's structural.** Coverage varies a lot by data type: 14% of Foundation foods have no kcal value at all; only 27% carry the classic `Energy (1008)` nutrient; 7% of Branded products have no energy row. Details below. |
| "Their REST API is more dependable" | **Partly, and it is fresher.** The API serves the same records, and for Branded it runs **ahead of the bulk files**: a product published 2026-11-19 is in the API but not in the Oct 2026 bulk release. Downsides: `DEMO_KEY` gave us **10 requests/hour** (header `x-ratelimit-limit: 10`) and was already exhausted on our shared egress IP. A registered key reported `x-ratelimit-limit: 3600` per hour. There's no bulk paging fast enough to seed from, and dates come back as `M/D/YYYY`. Use the bulk files to seed, and the API for on-demand and newest-Branded lookups. The bulk files have their own reliability problem: see the "replaced in place" incident below. |
| Mass vs. volume densities | FDC has **no density column**. A density in g/mL can be *derived* from household portions with a gram weight (Foundation 11%, SR Legacy 42%, FNDDS 78% of foods). Branded products are normalized **per 100 g or per 100 mL** depending on the label's serving unit, and FDC never gives the density needed to convert between the two. |

## 1. Data types

FDC is really several databases sharing one schema:

| Data type | What it is | Size (Oct 2026) | Updated |
|---|---|---|---|
| **Foundation Foods** | Analytically measured commodity foods, with sample-level metadata (acquisition, sub-samples, lab methods) | 498 `foundation_food` rows, plus about 101k sample/acquisition rows in the same `food.csv` | Twice a year (Apr/Oct) |
| **SR Legacy** | Final release (2018) of the old Standard Reference database | 7,793 foods | Frozen since 2018 |
| **FNDDS (Survey)** | Foods "as eaten" in NHANES/WWEIA, mostly recipes built from SR/Foundation ingredients | 5,432 foods | About every 2 years |
| **Branded** | Label data from manufacturers (GDSN / Label Insight / Euromonitor) | 2,010,212 rows, but only **466,727 unique GTINs** | Twice a year |
| Experimental | Research data | n/a | rare |

The CSV schema is shared across types (`food`, `food_nutrient`, `nutrient`,
`food_portion`, `measure_unit`, …). Each type adds its own tables
(`foundation_food`, `sr_legacy_food`, `survey_fndds_food`, `branded_food`).

## 2. Download peculiarities

1. **Files can be replaced in place under the same URL.** The Foundation
   Oct 2026 CSV was "corrected on 11/19/2026" as "v2", but its filename
   (`FoodData_Central_foundation_food_csv_2026-10-29.zip`) stayed the same. Our
   first download returned a stale **1.1 MB** archive with no `food.csv`,
   `food_nutrient.csv` or `food_portion.csv`. A second request returned the
   correct 4.2 MB file (`Last-Modified: 19 Nov 2026`, `ETag: "6aff073c-403cd3"`).
   **Update 2026-12-07:** this isn't a stale cache on our side. Repeated `HEAD`
   requests to the same URL alternate between `Content-Length: 4209875`,
   `ETag: "6aff073c-403cd3"` (v2, 19 Nov) and `Content-Length: 1127612`,
   `ETag: "6ae24373-1134bc"` (v1, 28 Oct): USDA's load-balanced origin still
   has the broken v1 on at least one backend.
   **Consequence:** the download script must record the `ETag`, `Last-Modified`,
   size and SHA-256 of each archive, check that the required member files are
   present, and **retry until the pinned bytes arrive** (the datasets CLI does
   all of this). Mirroring pinned archives in Git LFS avoids the problem
   entirely.
2. **Archives aren't self-contained in the same way.** Before April 2023, the
   "Supporting Data" (nutrient list, measure units, …) was a separate download.
   Since then every archive includes it. The Branded archive also bundles
   Foundation-only sample tables (`sub_sample_food.csv`, `input_food.csv`, …)
   that have nothing to do with branded products.
3. **Sizes.** Branded CSV is 452 MB zipped and 3.1 GB unzipped
   (`food_nutrient.csv` alone is 1.5 GB). Stream it, and load with Postgres
   `COPY` into staging tables. Don't parse it row by row in an ORM.
4. **URLs follow a convention, not an API:**
   `https://fdc.nal.usda.gov/fdc-datasets/FoodData_Central_<type>_<csv|json>_<YYYY-MM-DD>.zip`.
   Three of the historical names contain a literal `%20` (a space), e.g.
   `FoodData_Central_csv_%202019-04-02.zip`. There's no machine-readable
   release index, so we have to scrape the downloads page (an Angular app) or
   pin the URLs by hand.
5. **The JSON downloads use the same schema as the API's "full" format**, so a
   single parser can handle both.

## 3. Schema peculiarities (the traps)

### 3.1 FNDDS `food_nutrient.nutrient_id` is not a nutrient id

In the FNDDS CSV, `food_nutrient.nutrient_id` holds the **legacy nutrient
*number*** (`nutrient.nutrient_nbr`, e.g. `208` = Energy kcal, `203` =
Protein), not `nutrient.id` (`1008`, `1003`). A naive join on `nutrient.id`
matches **zero** rows (our coverage table shows 0% for every nutrient). The
importer has to join FNDDS on `nutrient_nbr`. `nutrient_nbr` is not a clean
key either: it's textual and sometimes decimal (`205.2`, `269.3`, `293.1`).

### 3.2 Energy comes in four flavours

| nutrient.id | name | Foundation | SR Legacy | FNDDS | Branded |
|---|---|---|---|---|---|
| 1008 | Energy (kcal) | 27% | 100% | 5,431 / 5,432\* | 93% |
| 1062 | Energy (kJ) | 27% | 100% | – | ~0% |
| 2047 | Energy (Atwater General Factors) kcal | 80% | – | – | – |
| 2048 | Energy (Atwater Specific Factors) kcal | 63% | – | – | – |
| *any kcal* | | **86%** | 100% | ~100%\* | **93%** |

\* via nutrient number 208, see 3.1. FNDDS uses a fixed, complete set of 66
nutrients, so its coverage is essentially total. One food has no nutrient rows.

* For Foundation foods that report both, general and specific Atwater values
  differ by a median of **5.7%** (p90 19%, max 28%), so the choice matters.
* 68 Foundation foods (14%) and 137,926 Branded rows (7%) have **no energy
  value at all**. When protein, fat and carbohydrate are present we can
  estimate it: `food_calorie_conversion_factor` gives per-food Atwater factors
  for Foundation and SR, and 4/9/4 is the label convention otherwise. In SR
  Legacy, `|4P+9F+4C − kcal| / kcal` has a median of 2% (p90 11%), which is
  good enough as a flagged fallback.
* **Decision for our schema:** store one canonical `energy_kcal` per food, plus
  an `energy_method` enum (`reported`, `atwater_specific`, `atwater_general`,
  `computed_4_9_4`, `user`), and keep the raw source values.

### 3.3 Fat, carbohydrate, sugar and fiber also come in several variants

* Fat: `1004 Total lipid` (Foundation 93%) vs `1085 Total fat (NLEA)` (18%).
* Carbohydrate: `1005 by difference` (86%) vs `1050 by summation` (9%) vs
  `2039 Carbohydrates` (unused in these releases).
* Sugars: SR uses `2000 Total Sugars`, while Foundation mostly uses
  `1063 Sugars, Total` (40%). They are different ids for the same concept.
* Fiber: `1079 TDF` vs `2033 AOAC 2011.25`.
* **Decision:** keep a curated "canonical nutrient" table with an ordered list
  of source nutrient ids for each canonical nutrient (first one present wins),
  and record which source id was used.

### 3.4 Zeros, blanks and absent rows mean different things

* An absent `food_nutrient` row means *not measured*. It's not zero.
* Foundation had 6,077 explicit zeros and 30 blank amounts. Branded zeros are
  often **label rounding** ("0 g" when < 0.5 g), and the documentation
  confirms that rounding to zero carries through to the 100 g basis.
* **Decision:** `NULL` means unknown. Never coalesce it to 0 in statistics.
  Report coverage next to every total, e.g. "fiber known for 82% of logged
  energy".

### 3.5 Foundation's `food.csv` is mostly not foods

Of the 101,533 rows in Foundation `food.csv`, only 498 are `foundation_food`.
The rest are `sub_sample_food` (88,508), `market_acquisition` (7,607),
`sample_food` (4,109) and `agricultural_acquisition` (810). Filter on
`data_type`.

### 3.6 Foods are versioned by issuing new ids

* An update to a food gets a **new `fdc_id`**, and the old one stays
  published. Foundation contains 65 descriptions that appear more than once
  (for example "Broccoli, raw" is both 321900 from 2019-04 and 747447 from
  2019-12). 74 `foundation_food` rows in `food.csv` have no matching row in
  `foundation_food.csv`, and 67 of those have a same-named sibling, so they
  look like superseded versions. There's no explicit "superseded by" link,
  but **versions share an NDB number**: the API returns `ndbNumber: 11090`
  for both broccoli ids, and both are `isHistoricalReference: false`.
  Group Foundation/SR versions by `NDB_number` (from `foundation_food.csv` /
  `sr_legacy_food.csv`, or the API's `ndbNumber`), and fall back to the
  description.
* The API keeps serving superseded ids indefinitely. `GET /food/347024`, a
  2019 Branded version, still returns 200 with no pointer to the current
  version. Search by GTIN, however, returns **only the latest** version
  (`2794646`).
* Branded is worse: 466,727 GTINs account for 2.0M rows. Most products appear
  **2–12 times** (one GTIN appears 43 times), one row per release in which the
  label was resubmitted.
* **Consequences:**
  * Meal logs must point to **our own** `food` row, not to an `fdc_id`. That
    row should be an immutable snapshot of the nutrient values at the time of
    logging, so past logs don't change when USDA republishes.
  * For Branded, keep the latest row per normalized GTIN (by `available_date`,
    then `modified_date`, then `fdc_id`) and record the superseded `fdc_id`s as
    aliases.

### 3.7 Branded-specific mess

* `serving_size_unit` has 9 spellings: `g` (1.51M), `ml` (241k), `GRM`
  (202k), `MLT` (29k), `GM` (344), blank (19k), and nonsense units `MG`
  (7.5k), `IU` (3.7k) and `MC` (63) on things like a 28 "MG" serving, which is
  almost certainly grams. Normalize to `{g, mL, unknown}` and flag the rest.
* **Basis:** nutrients are normalized to **per 100 g if the serving unit is
  mass, per 100 mL if it's volume.** A beverage's "kcal/100" is therefore
  *per 100 mL*. Comparing it against a per-100 g food without a density is a
  unit error. Open Food Facts has the same trap; see the other research doc.
* `household_serving_fulltext` is free text ("1 Tbsp (15 ml)",
  "Amount per serving"). `package_weight` is free text with GDSN unit codes
  ("1.25 LBR", "2.8 ONZ", "1 GLL").
* `gtin_upc` has inconsistent padding (`00027000732304` vs `819022100274`).
  Normalize to GTIN-14 with a check digit for barcode lookups.
* `market_country` has both `United States` and `US`, plus 1,117 New Zealand
  rows (where %DV is computed with the 1994 FDA guide).
* 10,755 rows have no serving size, and 3,980 are discontinued.

### 3.8 Portions and measure units

* `measure_unit` is a mix of real units (cup, tbsp, mL, fl oz, oz, lb), count
  nouns (slice, link, bird, "Banana", "Onion", "Tablespoons" as a duplicate of
  tablespoon), and `9999 undetermined`. Ids aren't monotonic (`1121 RACC` is
  listed after `9999`).
* **SR Legacy and FNDDS put the unit in free text.** Every SR portion uses
  `9999 undetermined`, with the real unit in `modifier` ("cup, chopped").
  Every FNDDS portion also uses 9999, with the unit in `portion_description`
  ("1 cup", "1 fl oz") and a **food code** in `modifier`. FNDDS also has
  "Quantity not specified" portions, sometimes with `gram_weight = 0`.
* `food_portion.amount` is blank in FNDDS (assume 1).

### 3.9 Densities (mass ↔ volume)

There's no density column. One Foundation food carries nutrient `1024
Specific Gravity` (white grapefruit juice, 1.04). Otherwise a density in g/mL
comes from volumetric portions:

| Data type | Foods with ≥1 volumetric portion (→ g/mL) | Agreement when a food has several |
|---|---|---|
| Foundation | 57 / 498 (11%) | max/min ratio: median 1.05, p90 1.25 |
| SR Legacy | 3,248 / 7,793 (42%) | median 1.01, p90 1.38 |
| FNDDS | 4,230 / 5,432 (78%) | median 1.03, p90 **2.21** |

Volumetric portions of the same food often disagree because of preparation
("cup, chopped" vs "cup, packed"). A food's density is really a property of a
**(food, preparation/portion)** pair. **Decision:** store
`food.density_g_per_ml` (nullable, the "default" density) and keep every
portion as its own row (`food_portion` with `gram_weight` and optional
`volume_ml`) so the user can pick "cup, packed".

## 4. API notes

* Base: `https://api.nal.usda.gov/fdc/v1/`. Endpoints: `GET /food/{fdcId}`,
  `POST /foods` (up to 20 ids), `POST /foods/list` (paged, by data type),
  `POST /foods/search` (query, data type, brand owner; filtering by GTIN works
  through the query string). OpenAPI spec: `/fdc/v1/yaml-spec`.
* `format=abridged|full` and a `nutrients=` filter (up to 25 nutrient
  numbers) can shrink payloads.
* Search results embed `foodNutrients` with `derivationCode`, `percentDailyValue`
  and similar fields. The search for "apple" returned 25,800 hits, the first
  being a Branded "APPLE". Search is **not** a good resolver for generic foods
  unless we filter `dataType=Foundation,SR Legacy`.
* Rate limits: the FDC guide says 1,000 req/hour per IP with a key (the key
  is blocked for an hour if exceeded), but our registered key reported
  `x-ratelimit-limit: 3600`. Read the header rather than hard-coding a
  number. `DEMO_KEY` gave us 10/hour, shared across everyone behind the same
  egress IP.
* **Formats differ from the bulk CSV:** dates are `M/D/YYYY`
  (`"publicationDate": "4/1/2019"`), while the CSVs use ISO `2019-04-01`.
  Branded records carry `labelNutrients` **per serving** (Swanson beef broth:
  `calories 9.6` per 240 mL) next to `foodNutrients` **per 100 mL** (`1008 =
  4.0 kcal`), confirming the basis rule in §3.7. `format=abridged` FNDDS
  responses identify nutrients by `number` (`"208"`), as in the FNDDS CSV.
* Search ranks across data types. For "greek yogurt plain" restricted to
  `dataType=Foundation,SR Legacy`, results mix SR and Foundation versions of
  the same food (e.g. SR 171304 and Foundation 2259794, both "Yogurt, Greek,
  plain, whole milk").
* There's no "changed since" feed, webhook or ETag on food records. To sync,
  re-import the bulk files each release.
* **Recommendation:** the bulk import is the source of truth for
  Foundation, SR and FNDDS. Branded is handled API-first: barcode lookups
  that miss our snapshot, or whose cached copy is old, go to the API (which
  is fresher than the bulk files) and are cached permanently as a `food` row
  with `source = fdc`. The API can also back an optional "search USDA" box
  in the web form.

## 5. Licensing

FDC data is **CC0 1.0 / public domain**. USDA asks that FoodData Central be
cited as the source, for example "U.S. Department of Agriculture, Agricultural
Research Service. FoodData Central, 2026. fdc.nal.usda.gov". That means we can
mirror archives in Git LFS without legal concerns.

## 6. What to import (recommendation)

| Data type | Import? | Why |
|---|---|---|
| Foundation | **Yes**, every release | Best quality for whole foods. Use Atwater-specific energy. |
| SR Legacy | **Yes**, once (frozen) | Broadest generic coverage and best portion data. Mirror in LFS: the 2018 archive is stable and small (6 MB). |
| FNDDS | **Yes** | "As eaten" mixed dishes (e.g. "lasagna with meat") and the richest portion and density data. Remember the nutrient-number join. |
| Branded | **Optional / lazy** | 3 GB, mostly duplicates. Either import the deduped latest-per-GTIN set (about 467k products) or resolve barcodes on demand. Start lazy. |
| Experimental | No | |

## 7. Reproducing

```sh
# download into a scratch dir (not the repo)
curl -O https://fdc.nal.usda.gov/fdc-datasets/FoodData_Central_foundation_food_csv_2026-10-29.zip
unzip -q FoodData_Central_foundation_food_csv_2026-10-29.zip
python3 -I scripts/research/fdc_profile.py FoodData_Central_foundation_food_csv_2026-10-29 foundation_food
python3 -I scripts/research/fdc_profile.py FoodData_Central_sr_legacy_food_csv_2018-04
python3 -I scripts/research/fdc_branded_profile.py FoodData_Central_branded_food_csv_2026-10-29.zip
```
