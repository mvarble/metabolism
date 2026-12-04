"""Stream-profile the FDC Branded CSV release straight from the zip."""
import csv, io, sys, zipfile, collections, statistics

zp = sys.argv[1]
z = zipfile.ZipFile(zp)
root = z.namelist()[0]
csv.field_size_limit(10**9)

def rows(name):
    with z.open(root + name) as f:
        yield from csv.DictReader(io.TextIOWrapper(f, encoding="utf-8", newline=""))

hdr = next(csv.reader(io.TextIOWrapper(z.open(root + "branded_food.csv"), encoding="utf-8")))
print("branded_food.csv columns:", hdr)

unit = {}
units = collections.Counter()
src = collections.Counter()
market = collections.Counter()
disc = 0
gtins = collections.Counter()
no_serv = 0
ex_ml = []
pkg_wt = []
for r in rows("branded_food.csv"):
    fid = r["fdc_id"]
    u = r["serving_size_unit"]
    unit[fid] = u
    units[u] += 1
    src[r.get("data_source", "")] += 1
    market[r.get("market_country", "")] += 1
    if r.get("discontinued_date"):
        disc += 1
    gtins[r["gtin_upc"]] += 1
    if not r["serving_size"]:
        no_serv += 1
    if u.lower() in ("ml", "mlt") and len(ex_ml) < 4:
        ex_ml.append((fid, r["serving_size"], u, r["household_serving_fulltext"], r.get("package_weight")))
    if len(pkg_wt) < 12 and r.get("package_weight"):
        pkg_wt.append(r["package_weight"])
n = len(unit)
print("branded foods:", n)
print("serving_size_unit:", units.most_common())
print("data_source:", src.most_common())
print("market_country:", market.most_common(5))
print("discontinued:", disc, "| missing serving_size:", no_serv)
print("GTINs appearing >1 time:", sum(1 for g, c in gtins.items() if c > 1), "rows sharing a GTIN:",
      sum(c for g, c in gtins.items() if c > 1))
print("ml examples:", ex_ml)
print("package_weight free-text examples:", pkg_wt)

has = collections.defaultdict(set)
derivs = collections.Counter()
for r in rows("food_nutrient.csv"):
    nid = r["nutrient_id"]
    if nid in ("1008", "1062", "2047", "2048", "1003", "1004", "1005", "1079", "2000", "1093", "1235", "1258"):
        has[nid].add(r["fdc_id"])
    derivs[r["derivation_id"]] += 1
for k in ("1008", "1062", "2047", "2048", "1003", "1004", "1005", "1079", "2000", "1093", "1235", "1258"):
    print(f"  nutrient {k}: {len(has[k] & unit.keys())}/{n} ({100*len(has[k] & unit.keys())/n:.1f}%)")
noenergy = unit.keys() - has["1008"] - has["2047"] - has["2048"]
print("branded foods with no kcal energy at all:", len(noenergy))
print("top derivation ids:", derivs.most_common(8))
