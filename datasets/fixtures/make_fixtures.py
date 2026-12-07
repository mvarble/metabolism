"""Cut tiny test archives out of the pinned FDC releases (CC0).

Usage (after `pnpm datasets fetch --all`):
    python3 -I datasets/fixtures/make_fixtures.py

Writes datasets/fixtures/fdc_<kind>_fixture.zip. Each keeps the archive's
directory layout and CSV headers, every reference table in full, and only
the rows that belong to the chosen fdc_ids.
"""
import csv
import io
import os
import sys
import zipfile

ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", ".."))
CACHE = os.path.join(ROOT, ".cache", "datasets", "fdc")
OUT = os.path.join(ROOT, "datasets", "fixtures")

FIXTURES = {
    "foundation": (
        "FoodData_Central_foundation_food_csv_2026-10-29.zip",
        # broccoli (two versions, old one lacks foundation_food row), grapefruit juice
        # (specific gravity), peanut oil (no energy), soy & oat milk (Atwater general)
        {"321900", "747447", "325287", "1750348", "2257044", "2257046"},
    ),
    "sr_legacy": (
        "FoodData_Central_sr_legacy_food_csv_2018-04.zip",
        {"170000", "171287", "171413"},  # onions raw, egg, olive oil
    ),
    "fndds": (
        "FoodData_Central_survey_food_csv_2024-10-31.zip",
        {"2705383", "2705384", "2709186", "2710375"},  # human milk (no nutrients), milk NFS, OJ, coffee
    ),
}

KEEP_FULL = {
    "nutrient.csv", "measure_unit.csv", "food_category.csv", "wweia_food_category.csv",
    "food_attribute_type.csv", "food_nutrient_derivation.csv", "food_nutrient_source.csv",
}
SKIP = {"food_update_log_entry.csv", "sub_sample_result.csv", "sub_sample_food.csv", "sample_food.csv",
        "market_acquisition.csv", "acquisition_samples.csv", "agricultural_samples.csv", "food_attribute.csv",
        "input_food.csv", "food_component.csv", "lab_method.csv", "lab_method_code.csv", "lab_method_nutrient.csv",
        "retention_factor.csv", "all_downloaded_table_record_counts.csv"}


def main() -> int:
    for kind, (archive, ids) in FIXTURES.items():
        src = os.path.join(CACHE, archive)
        if not os.path.exists(src):
            print(f"missing {src}; run `pnpm datasets fetch --all` first", file=sys.stderr)
            return 1
        out_path = os.path.join(OUT, f"fdc_{kind}_fixture.zip")
        conv_ids: set[str] = set()
        with zipfile.ZipFile(src) as zin, zipfile.ZipFile(out_path, "w", zipfile.ZIP_DEFLATED) as zout:
            members = [m for m in zin.namelist() if m.endswith(".csv")]
            # conversion-factor ids must be known before food_calorie_conversion_factor
            members.sort(key=lambda m: m.endswith("food_calorie_conversion_factor.csv"))
            for m in members:
                base = os.path.basename(m)
                if base in SKIP:
                    continue
                text = zin.read(m).decode("utf-8")
                rows = list(csv.reader(io.StringIO(text)))
                header, body = rows[0], rows[1:]
                if base not in KEEP_FULL:
                    if "fdc_id" in header:
                        i = header.index("fdc_id")
                        body = [r for r in body if r[i] in ids]
                        if base == "food_nutrient_conversion_factor.csv":
                            conv_ids = {r[0] for r in body}
                    elif base == "food_calorie_conversion_factor.csv":
                        body = [r for r in body if r[0] in conv_ids]
                buf = io.StringIO()
                w = csv.writer(buf, quoting=csv.QUOTE_ALL, lineterminator="\n")
                w.writerow(header)
                w.writerows(body)
                zout.writestr(m, buf.getvalue())
        print(f"wrote {out_path} ({os.path.getsize(out_path)} bytes)")
    return 0


if __name__ == "__main__":
    sys.exit(main())
