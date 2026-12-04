# Other free and public nutrition (and exercise) databases

Surveyed 2026-12-04. "Verified" means I downloaded or queried the source from
this environment. Everything else comes from the publisher's own pages, as
found by web search. **Check the licence on the publisher's page before
committing any of these archives to Git LFS: this repository is public, so
committing an archive redistributes it.**

## Summary matrix

Food counts are firm only for FDC (measured here), CIQUAL, AFCD and
Livsmedelsverket (from the publishers' pages). The counts for OFF, CNF, CoFID,
Matvaretabellen, Swiss, NEVO, Frida and FAO/INFOODS are rough orders of
magnitude, so treat them as unverified.

| Source | Region | Foods | Format / access | Licence | Density info | Fit for us |
|---|---|---|---|---|---|---|
| **USDA FoodData Central** (verified) | US | ~14k generic + ~467k branded | CSV/JSON zips, REST API | CC0 | Derivable from portions | **Primary** |
| **Open Food Facts** (verified via API) | Global, crowd-sourced | ~4M+ products | Daily JSONL / CSV / MongoDB dumps, Parquet on Hugging Face, REST API | **ODbL** (share-alike) | `product_quantity_unit` g/mL only; no density | **Primary for barcodes** outside the US / missing from FDC |
| **Canadian Nutrient File** | Canada | ~5.7k (2015); a 2026 release is being prepared | CSV / Excel / Access zips; new 2026 CSVs on open.canada.ca | Free with attribution (Health Canada) | Has a **measure/conversion-factor** table similar to SR | Secondary; good portion data |
| **CoFID** (McCance & Widdowson) | UK | ~2.9k | Excel (GOV.UK); Quadram API under CC BY-NC-SA | OGL for the GOV.UK file | Some "specific gravity" notes | Secondary (UK foods) |
| **CIQUAL** (ANSES) | France | 3,484 (2025 release) | XML / Excel via data.gouv / recherche.data.gouv | Licence Ouverte / Etalab (check 2025 version) | No | Secondary (French foods) |
| **AFCD Release 3** (FSANZ) | Australia | 1,588 | Excel (6 files) | FSANZ data user licence (royalty-free, attribution, restrictions on redistribution terms) | No | Optional |
| **Livsmedelsverket** | Sweden | ~2.3–2.5k | **REST API** (`/api/v1/livsmedel/...`) + downloads | **CC BY 4.0** | No | Optional; cleanest API of the national ones |
| **Matvaretabellen** | Norway | ~1.9k | API + downloads | Open (check) | No | Optional |
| **Swiss Food Composition DB** (FSVO) | Switzerland | ~1.1k generic | Downloads (Excel/CSV), API; on opendata.swiss | Open with attribution (check) | Density for some liquids (check) | Optional |
| **NEVO** (RIVM) | Netherlands | ~2.2k | Free download after accepting a dataset agreement | Agreement + copyright | No | Avoid in LFS (agreement) |
| **Frida** (DTU) | Denmark | ~1.3k | Download via DTU / frida.fooddata.dk | Check | No | Optional |
| **FAO/INFOODS Density Database v2.0** | International | ~600 foods' densities | Excel + PDF guide (FAO Open Knowledge Repository) | FAO terms (generally free for non-commercial use; check) | **This is the density source** | **Use for densities** |
| **2024 Adult Compendium of Physical Activities** | – | 1,114 activities with METs | PDF (pacompendium.com) + journal supplements | Free for research; asks users not to alter MET values and to cite | – | **Primary for exercise energy** |
| Nutritionix / Edamam / FatSecret / Spoonacular | – | – | Commercial APIs with free tiers | Proprietary ToS (no caching/redistribution) | – | **Avoid** as a stored data source |

## Notes by source

### Open Food Facts (OFF), verified

* API: `GET https://world.openfoodfacts.org/api/v2/product/{barcode}.json?fields=...`.
  Send a descriptive `User-Agent` (their policy). Bulk data:
  `static.openfoodfacts.org/data/openfoodfacts-products.jsonl.gz` (daily),
  `en.openfoodfacts.org.products.csv.gz`, a MongoDB dump, deltas
  (`/data/delta/index.txt`, which can't express deletions), and SHA-256
  checksums at `/data/gz-sha256sum`. A simplified Parquet copy is on Hugging
  Face (`openfoodfacts/product-database`).
* **Peculiarity, the same as FDC Branded:** `nutriments.*_100g` means **per
  100 g *or* 100 mL**. For Coca-Cola (`5449000000996`) the API returned
  `nutrition_data_per: "100g"`, `product_quantity_unit: "ml"` and
  `energy-kcal_100g: 44`. Since `energy-kcal_serving: 145` for a 330 mL
  serving, 44 is per **100 mL**. Use `product_quantity_unit` /
  `serving_quantity_unit` to decide the basis.
* Each nutrient has `_100g`, `_serving`, `_value`, `_unit` and sometimes
  `_modifier` (`<`, `~`) variants. Energy appears as `energy` (kJ),
  `energy-kj` and `energy-kcal`. Salt and sodium are both present (one is
  derived from the other).
* Quality varies because the data is crowd-sourced. `data_quality_errors_tags`
  helps. Nutrition is sometimes only "as prepared"
  (`nutrition_data_prepared_per`).
* **ODbL is share-alike:** if we *publicly* redistribute a database derived
  from OFF, that derived database must also be ODbL. For a private,
  self-hosted server this is fine. Don't commit OFF dumps to this public
  repository's LFS. Fetch them at build time instead.

### Canadian Nutrient File (CNF)

* 2015 CSV zip (~2.9 MB) with relational files, including `CONVERSION
  FACTOR` and `MEASURE NAME` tables, which are useful for household measures.
  Health Canada says the 2015 file won't be updated and that a **2026
  dataset** is published as CSV on the Open Government portal.
* Terms: use freely if Health Canada is credited, don't imply endorsement.
* Because CNF descends from USDA SR with Canadian adjustments, many foods
  duplicate SR Legacy.

### CoFID (UK)

* GOV.UK publishes the 2021 Excel workbook and user guide. Quadram (QIB)
  runs a searchable site and an API, but those derivatives are **CC BY-NC-SA
  4.0**.

### CIQUAL (France)

* 2025 release (Nov 2025): 3,484 foods. Earlier versions were XML/Excel under
  Licence Ouverte on data.gouv.fr. The 2020 listing now points to
  recherche.data.gouv.fr for updated versions.

### AFCD (Australia)

* Release 3: 1,588 foods with 58–268 components, in 6 Excel files (food
  details, nutrient details, recipes, profiles…). Covered by a FSANZ data user
  licence that restricts redistribution terms, so **don't** commit it to LFS
  without reading it.

### Livsmedelsverket (Sweden)

* REST API with `/api/v1/livsmedel`, `/{nummer}/naringsvarden`,
  `/{nummer}/klassificeringar`, `/{nummer}/ravaror`. CC BY 4.0, classified
  with LanguaL and FoodEx2. A good model if we ever want a second generic
  source accessed by API.

### FAO/INFOODS Density Database v2.0

* The only purpose-built public **food density** table (g/mL, often with
  notes on temperature and preparation). Excel, about 600 entries. Since FDC
  has no density column, this is the best way to fill
  `food.density_g_per_ml` for liquids and powders that lack volumetric
  portions. Foods would be matched by name with a manual review step.

### Exercise: Compendium of Physical Activities (2024)

* 1,114 activities with MET values, each with a 5-digit code and a major
  heading. There are separate compendia for older adults (60+) and wheelchair
  users. Usage terms: cite it, **don't modify MET values**, and don't combine
  activities that have different METs.
* Energy: `kcal ≈ MET × body_mass_kg × hours` (gross). Some apps use
  `(MET − 1)` to avoid double counting resting energy. Store which one we
  used. This needs body mass, so our schema needs body measurements.

### Commercial APIs (Nutritionix, Edamam, FatSecret, Spoonacular)

Free tiers exist, but their terms generally forbid caching or storing data
beyond short windows and require attribution or a logo. That's incompatible
with "snapshot the food into our DB". Not recommended.

## Recommendation

1. **Phase 1:** FDC (Foundation, SR Legacy, FNDDS) bulk import + Compendium
   METs + user-defined foods and recipes.
2. **Phase 2:** On-demand barcode lookup: FDC API, then Open Food Facts API,
   cached as a `food` row with provenance. Densities from portions plus a
   reviewed FAO/INFOODS mapping.
3. **Phase 3 (optional):** Deduped FDC Branded bulk import. A national
   database (CNF or CIQUAL) if the user's diet calls for it.

## Sources

* FDC: <https://fdc.nal.usda.gov/download-datasets>, <https://fdc.nal.usda.gov/api-guide>, <https://fdc.nal.usda.gov/GBFPD_Documentation>, <https://api.data.gov/docs/developer-manual>
* Open Food Facts: <https://world.openfoodfacts.org/data>, <https://wiki.openfoodfacts.org/Reusing_Open_Food_Facts_Data>, <https://huggingface.co/datasets/openfoodfacts/product-database>
* CNF: <https://www.canada.ca/en/health-canada/services/food-nutrition/healthy-eating/nutrient-data/canadian-nutrient-file-2015-download-files.html>
* CoFID: <https://www.gov.uk/government/publications/composition-of-foods-integrated-dataset-cofid>, <https://fnnbri.quadram.ac.uk/data/>
* CIQUAL: <https://www.anses.fr/en/content/ciqual-nutritional-composition-table>, <https://www.data.gouv.fr/datasets/table-de-composition-nutritionnelle-des-aliments-ciqual-2020/informations>
* AFCD: <https://www.foodstandards.gov.au/science-data/food-nutrient-databases/afcd/australian-food-composition-database-download-excel-files>
* Livsmedelsverket: <https://www.livsmedelsverket.se/en/about-us/open-data/food-composition-data/>
* Matvaretabellen: <https://www.matvaretabellen.no/en/api/>
* Swiss FSVO: <https://opendata.swiss/en/dataset/naehrwerte>
* NEVO: <https://www.rivm.nl/en/dutch-food-composition-database/use-of-nevo-online/request-dataset>
* Frida: <https://orbit.dtu.dk/en/datasets/f55019c6-9d39-444b-b427-2a0fb4d1fff9/>
* FAO/INFOODS: <https://www.fao.org/infoods/infoods/tables-and-databases/faoinfoods-databases>
* Compendium: <https://pacompendium.com/adult-compendium/>, <https://pubmed.ncbi.nlm.nih.gov/38242596/>
