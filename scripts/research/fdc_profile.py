"""Profile an FDC CSV release directory: energy/macro coverage, densities, oddities."""
import csv, sys, collections, os, statistics

d = sys.argv[1]
only_types = set(sys.argv[2].split(",")) if len(sys.argv) > 2 else None

def rows(name):
    with open(os.path.join(d, name), newline="", encoding="utf-8") as f:
        yield from csv.DictReader(f)

foods = {}
bad = []
for r in rows("food.csv"):
    if only_types and r["data_type"] not in only_types:
        if r["data_type"] not in {"sample_food", "market_acquisition", "sub_sample_food",
                                  "agricultural_acquisition", "foundation_food",
                                  "sr_legacy_food", "survey_fndds_food"}:
            bad.append(r)
        continue
    foods[r["fdc_id"]] = r
print("foods considered:", len(foods), "malformed/odd food rows:", len(bad))
for b in bad[:3]:
    print("   odd row:", b)

nut = {r["id"]: r for r in rows("nutrient.csv")}
per_food = collections.defaultdict(dict)
zero_amounts = 0
blank_amounts = 0
for r in rows("food_nutrient.csv"):
    if r["fdc_id"] in foods:
        if r["amount"] == "":
            blank_amounts += 1
            continue
        if float(r["amount"]) == 0:
            zero_amounts += 1
        per_food[r["fdc_id"]][r["nutrient_id"]] = float(r["amount"])
print("foods with any nutrient rows:", len(per_food), "| zero amounts:", zero_amounts,
      "| blank amounts:", blank_amounts)

def cov(ids, label):
    n = sum(1 for f in foods if any(i in per_food[f] for i in ids))
    print(f"  {label:<45} {n:>6} / {len(foods)}  ({100*n/max(1,len(foods)):.1f}%)")

print("Coverage:")
cov(["1008"], "Energy kcal (1008)")
cov(["1062"], "Energy kJ (1062)")
cov(["2047"], "Energy Atwater general (2047)")
cov(["2048"], "Energy Atwater specific (2048)")
cov(["1008", "2047", "2048"], "ANY kcal energy")
cov(["1003"], "Protein (1003)")
cov(["1004"], "Total lipid (1004)")
cov(["1085"], "Total fat NLEA (1085)")
cov(["1004", "1085"], "ANY fat")
cov(["1005"], "Carb by difference (1005)")
cov(["1050"], "Carb by summation (1050)")
cov(["2039"], "Carbohydrates (2039)")
cov(["1005", "1050", "2039"], "ANY carb")
cov(["1079"], "Fiber TDF (1079)")
cov(["2033"], "Fiber AOAC 2011.25 (2033)")
cov(["2000"], "Total Sugars (2000)")
cov(["1063"], "Sugars, Total (1063)")
cov(["1235"], "Sugars, added (1235)")
cov(["1093"], "Sodium (1093)")
cov(["1051"], "Water (1051)")
cov(["1024"], "Specific Gravity (1024)")
cov(["1258"], "Sat fat (1258)")
cov(["1253"], "Cholesterol (1253)")

# energy disagreements
diffs = []
for f, m in per_food.items():
    if "2047" in m and "2048" in m and m["2048"] > 0:
        diffs.append(abs(m["2047"] - m["2048"]) / m["2048"])
if diffs:
    diffs.sort()
    print(f"Atwater general vs specific rel. diff: median {statistics.median(diffs):.3f}, "
          f"p90 {diffs[int(.9*len(diffs))]:.3f}, max {diffs[-1]:.3f} (n={len(diffs)})")
# kcal vs computed 4/9/4
chk = []
for f, m in per_food.items():
    kcal = m.get("1008") or m.get("2047")
    if kcal and kcal > 20 and all(k in m for k in ("1003", "1004", "1005")):
        est = 4 * m["1003"] + 9 * m["1004"] + 4 * m["1005"]
        chk.append(abs(est - kcal) / kcal)
if chk:
    chk.sort()
    print(f"|4P+9F+4C - kcal|/kcal: median {statistics.median(chk):.3f} p90 {chk[int(.9*len(chk))]:.3f} (n={len(chk)})")

# units
units = collections.Counter(nut[n]["unit_name"] for m in per_food.values() for n in m if n in nut)
print("nutrient units used:", dict(units))
unknown = {n for m in per_food.values() for n in m if n not in nut}
print("nutrient ids referenced but missing from nutrient.csv:", sorted(unknown)[:20])

# portions / densities
mu = {r["id"]: r["name"] for r in rows("measure_unit.csv")}
VOL_ML = {"cup": 236.588, "tablespoon": 14.7868, "teaspoon": 4.92892, "liter": 1000.0,
          "milliliter": 1.0, "cubic inch": 16.3871, "cubic centimeter": 1.0, "gallon": 3785.41,
          "pint": 473.176, "fl oz": 29.5735, "quart": 946.353, "Tablespoons": 14.7868}
DESC_VOL = {"cup": 236.588, "tbsp": 14.7868, "tablespoon": 14.7868, "tsp": 4.92892,
            "teaspoon": 4.92892, "fl oz": 29.5735, "ml": 1.0, "liter": 1000.0, "quart": 946.353,
            "pint": 473.176, "gallon": 3785.41}
portion_foods = set()
vol_foods = {}
unit_counter = collections.Counter()
undetermined_examples = []
missing_gram = 0
for r in rows("food_portion.csv"):
    if r["fdc_id"] not in foods:
        continue
    portion_foods.add(r["fdc_id"])
    u = mu.get(r["measure_unit_id"], "?")
    unit_counter[u] += 1
    if not r["gram_weight"]:
        missing_gram += 1
        continue
    g = float(r["gram_weight"])
    amt = float(r["amount"]) if r["amount"] else 1.0
    ml = None
    if u in VOL_ML:
        ml = VOL_ML[u] * amt
    else:
        # SR legacy / FNDDS put the unit in modifier / portion_description
        text = (r.get("modifier", "") + " " + r.get("portion_description", "")).lower()
        if u == "undetermined" and len(undetermined_examples) < 6:
            undetermined_examples.append((r["amount"], r.get("modifier"), r.get("portion_description"), g))
        for k, v in DESC_VOL.items():
            first = text.strip().split(",")[0].strip()
            words = first.split()
            if k in first and ("1 " + k in first or first.startswith(k) or (len(words) > 1 and words[-1] == k) or first == k):
                ml = v * amt
                if text.strip().startswith("1 ") or text.strip().startswith("1/"):
                    pass
                break
    if ml:
        vol_foods.setdefault(r["fdc_id"], []).append(g / ml)
print("foods with >=1 portion:", len(portion_foods), f"({100*len(portion_foods)/max(1,len(foods)):.1f}%)",
      "| portions missing gram_weight:", missing_gram)
print("foods with a volumetric portion -> derivable g/mL:", len(vol_foods),
      f"({100*len(vol_foods)/max(1,len(foods)):.1f}%)")
spread = [max(v) / min(v) for v in vol_foods.values() if len(v) > 1 and min(v) > 0]
if spread:
    spread.sort()
    print(f"  foods w/ multiple vol portions: {len(spread)}; max/min density ratio median {statistics.median(spread):.2f} p90 {spread[int(.9*len(spread))]:.2f}")
sg = [(f, per_food[f]["1024"]) for f in foods if "1024" in per_food[f]]
if sg:
    print("  specific gravity examples:", [(foods[f]["description"][:40], v) for f, v in sg[:5]])
print("top measure units:", unit_counter.most_common(12))
if undetermined_examples:
    print("'undetermined' unit examples (amount, modifier, portion_description, g):")
    for e in undetermined_examples:
        print("   ", e)
