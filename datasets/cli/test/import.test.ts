import { join } from "node:path";
import { createTestDatabase, type TestDatabase } from "@metabolism/db/testing";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { sha256File, verifyArchive, VerificationError } from "../src/archive.js";
import { parseCompendiumPage, rowsDigest, importCompendium } from "../src/importers/compendium.js";
import { importFdc } from "../src/importers/fdc.js";
import { normalizePortion, unitFromText } from "../src/importers/fdc-portions.js";
import type { Manifest, ManifestKind } from "../src/manifest.js";
import { repoRoot } from "../src/paths.js";

const fixture = (kind: string) => join(repoRoot(), "datasets", "fixtures", `fdc_${kind}_fixture.zip`);

async function manifestFor(kind: ManifestKind, file: string, name: string): Promise<Manifest> {
  return {
    name,
    source: "fdc",
    kind,
    sha256: await sha256File(file),
    licence: "CC0-1.0",
    citation: "test",
  };
}

let db: TestDatabase;
let client: pg.Client;

beforeAll(async () => {
  db = await createTestDatabase("mtest_datasets");
  client = new pg.Client({ connectionString: db.url });
  await client.connect();
});

afterAll(async () => {
  await client?.end();
  await db?.drop();
});

async function foodByFdcId(fdcId: string) {
  const { rows } = await client.query(
    `SELECT f.*, a.is_primary FROM food f JOIN food_alias a ON a.food_id = f.id
      WHERE a.kind = 'fdc_id' AND a.value = $1 ORDER BY f.is_current DESC, a.is_primary DESC`,
    [fdcId],
  );
  return rows[0];
}

async function nutrient(foodId: string, code: string) {
  const { rows } = await client.query(
    `SELECT fn.* FROM food_nutrient fn JOIN nutrient n ON n.id = fn.nutrient_id WHERE fn.food_id = $1 AND n.code = $2`,
    [foodId, code],
  );
  return rows[0];
}

describe("FDC Foundation import", () => {
  it("imports, collapses versions and derives energy/density", async () => {
    const f = fixture("foundation");
    const m = await manifestFor("fdc_foundation", f, "foundation_fixture_a");
    const stats = await importFdc(client, m, f, { importerGit: "test" });
    expect(stats.foods_in_release).toBe(6);
    expect(stats.versions_collapsed).toBe(1); // broccoli 321900 → 747447
    expect(stats.inserted).toBe(5);

    const broccoliOld = await foodByFdcId("321900");
    const broccoliNew = await foodByFdcId("747447");
    expect(broccoliOld.id).toBe(broccoliNew.id); // old id is an alias of the current row
    expect(broccoliNew.is_primary).toBe(true);
    expect(broccoliNew.source_group).toBe("fdc:foundation:ndb_number:11090");

    const gj = await foodByFdcId("325287");
    expect(Number(gj.density_g_per_ml)).toBeCloseTo(1.04);
    expect(gj.density_source).toBe("fdc_specific_gravity");
    expect(gj.reported_basis).toBe("mass");

    const oil = await foodByFdcId("1750348");
    expect(oil.energy_kcal_per_100g).toBeNull();
    expect(oil.energy_method).toBeNull();

    const soy = await foodByFdcId("2257044");
    expect(soy.energy_method).toBe("atwater_general");
    const e = await nutrient(soy.id, "energy");
    expect(e.source_key).toBe("2047");
    expect(e.per_100ml).toBeNull(); // only the basis the source provides
  });

  it("is idempotent and supersedes changed foods in a later release", async () => {
    const f = fixture("foundation");
    // Pretend the live broccoli row came from an older fdc_id.
    await client.query(
      `UPDATE food_alias SET value = '111' WHERE kind = 'fdc_id' AND value = '747447' AND is_primary`,
    );
    const before = await foodByFdcId("111");
    const m = await manifestFor("fdc_foundation", f, "foundation_fixture_b");
    const stats = await importFdc(client, m, f, { importerGit: "test" });
    expect(stats.unchanged).toBe(4);
    expect(stats.superseded).toBe(1);
    expect(stats.inserted).toBe(0);
    const old = await client.query(`SELECT is_current FROM food WHERE id = $1`, [before.id]);
    expect(old.rows[0].is_current).toBe(false);
    const { rows } = await client.query(`SELECT supersedes_id FROM food WHERE supersedes_id = $1 AND is_current`, [before.id]);
    expect(rows).toHaveLength(1);
  });

  it("rolls back completely on failure", async () => {
    const f = fixture("foundation");
    const m = await manifestFor("fdc_foundation", f, "foundation_fixture_a"); // duplicate release name
    const count = async () => Number((await client.query(`SELECT count(*) FROM food`)).rows[0].count);
    const n = await count();
    await expect(importFdc(client, m, f, { importerGit: "test" })).rejects.toThrow();
    expect(await count()).toBe(n);
    const schemas = await client.query(`SELECT 1 FROM pg_namespace WHERE nspname LIKE 'staging_%'`);
    expect(schemas.rowCount).toBe(0);
  });
});

describe("FDC SR Legacy import", () => {
  it("parses portions from the modifier column", async () => {
    const f = fixture("sr_legacy");
    const stats = await importFdc(client, await manifestFor("fdc_sr_legacy", f, "sr_fixture"), f, { importerGit: "test" });
    expect(stats.inserted).toBe(3);
    const onion = await foodByFdcId("170000");
    const { rows: portions } = await client.query(`SELECT * FROM food_portion WHERE food_id = $1 ORDER BY sort_order`, [onion.id]);
    const cup = portions.find((p) => p.unit === "cup");
    expect(cup.label).toMatch(/^1 cup/);
    expect(Number(cup.volume_ml)).toBeCloseTo(236.588, 2);
    expect(Number(onion.density_g_per_ml)).toBeGreaterThan(0.3);
    expect(onion.energy_method).toBe("reported");
    expect(onion.category).toBe("Vegetables and Vegetable Products");
  });
});

describe("FDC FNDDS import", () => {
  it("joins nutrients by number and parses portion descriptions", async () => {
    const f = fixture("fndds");
    const stats = await importFdc(client, await manifestFor("fdc_fndds", f, "fndds_fixture"), f, { importerGit: "test" });
    expect(stats.skipped_no_nutrients).toBe(1); // "Milk, human" has no nutrient rows
    expect(stats.inserted).toBe(3);
    const milk = await foodByFdcId("2705384");
    expect(milk.kind).toBe("survey");
    expect(Number(milk.energy_kcal_per_100g)).toBe(52);
    expect((await nutrient(milk.id, "protein")).source_key).toBe("203");
    expect(Number(milk.density_g_per_ml)).toBeCloseTo(1.03, 2);
    const { rows } = await client.query(
      `SELECT * FROM food_portion WHERE food_id = $1 AND label = 'Quantity not specified'`,
      [milk.id],
    );
    expect(rows.every((r) => r.gram_weight === null || Number(r.gram_weight) > 0)).toBe(true);
  });
});

describe("archive verification", () => {
  it("rejects checksum mismatches and missing members", async () => {
    const f = fixture("fndds");
    const good = await manifestFor("fdc_fndds", f, "x");
    await expect(verifyArchive({ ...good, sha256: "0".repeat(64) }, f)).rejects.toBeInstanceOf(VerificationError);
    await expect(verifyArchive({ ...good, required_members: ["food.csv", "nope.csv"] }, f)).rejects.toThrow(/nope\.csv/);
    await expect(verifyArchive({ ...good, required_members: ["food.csv"] }, f)).resolves.toBeUndefined();
  });
});

describe("portion normalisation", () => {
  it("handles each data type's conventions", () => {
    expect(unitFromText("cup, chopped")?.unit).toBe("cup");
    expect(unitFromText("cup (8 fl oz)")?.unit).toBe("cup");
    expect(unitFromText("fl oz")?.unit).toBe("fl_oz");
    expect(unitFromText("large")).toBeNull();
    expect(
      normalizePortion("fndds", { amount: "", unit_name: "undetermined", portion_description: "1 cup", modifier: "10205", gram_weight: "246.0" }),
    ).toMatchObject({ amount: 1, unit: "cup", gram_weight: 246 });
    expect(
      normalizePortion("fndds", { amount: "", unit_name: "undetermined", portion_description: "Quantity not specified", modifier: "90000", gram_weight: "0.0" }),
    ).toBeNull();
    expect(
      normalizePortion("sr_legacy", { amount: "1", unit_name: "undetermined", portion_description: "", modifier: "large", gram_weight: "50" }),
    ).toMatchObject({ unit: "large", gram_weight: 50, volume_ml: null });
    expect(
      normalizePortion("foundation", { amount: "2.0", unit_name: "tablespoon", portion_description: "", modifier: "", gram_weight: "35.8" }),
    ).toMatchObject({ label: "2 tablespoon", unit: "tbsp", volume_ml: expect.closeTo(29.57, 1) });
  });
});

describe("Compendium", () => {
  const page = `<html><head><title>Running &#8211; Compendium of Physical Activities</title></head><body>
    <table><tbody>
    <tr><td><strong>Specific Activity Code</strong></td><td><strong>MET Value</strong></td><td><strong>Activity Description</strong></td></tr>
    <tr><td>12020</td><td>7.5</td><td>Jogging, general</td></tr>
    <tr><td><mark class="x">12027</mark></td><td>4.5</td><td>Jogging on a mini-tramp</td></tr>
    <tr><td>note</td><td>x</td><td>not a row</td></tr>
    </tbody></table></body></html>`;

  it("parses heading pages", () => {
    const rows = parseCompendiumPage(page);
    expect(rows).toEqual([
      { code: "12020", major_heading: "Running", met: "7.5", name: "Jogging, general" },
      { code: "12027", major_heading: "Running", met: "4.5", name: "Jogging on a mini-tramp" },
    ]);
  });

  it("refuses unpinned changes and imports unaltered METs", async () => {
    const rows = parseCompendiumPage(page);
    const m: Manifest = { name: "compendium_test", source: "compendium", kind: "compendium_2024", sha256: "bad", licence: "x", citation: "x" };
    await expect(importCompendium(client, m, rows, { importerGit: "t" })).rejects.toThrow(/changed/);
    const stats = await importCompendium(client, { ...m, sha256: rowsDigest(rows) }, rows, { importerGit: "t" });
    expect(stats.inserted).toBe(2);
    const { rows: db } = await client.query(`SELECT met::text FROM exercise_type WHERE code = '12020'`);
    expect(db[0].met).toBe("7.50");
  });
});
