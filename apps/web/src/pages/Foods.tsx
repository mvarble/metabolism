import { parseQuantity } from "@metabolism/nutrition";
import { useState } from "react";
import { api, get, qs, type FoodDetail, type FoodHit } from "../api";
import { useSession } from "../App";
import { ErrorLine, Section } from "../components/ui";
import { errorText, fmt, useDebounced, useLoad } from "../util";

const LABEL_FIELDS: [string, string, string][] = [
  ["energy", "Calories", "kcal"],
  ["fat", "Total fat", "g"],
  ["sat_fat", "Saturated fat", "g"],
  ["trans_fat", "Trans fat", "g"],
  ["cholesterol", "Cholesterol", "mg"],
  ["sodium", "Sodium", "mg"],
  ["carb", "Total carbohydrate", "g"],
  ["fiber", "Dietary fiber", "g"],
  ["sugars", "Total sugars", "g"],
  ["added_sugars", "Added sugars", "g"],
  ["protein", "Protein", "g"],
  ["alcohol", "Alcohol", "g"],
  ["vit_d", "Vitamin D", "ug"],
  ["calcium", "Calcium", "mg"],
  ["iron", "Iron", "mg"],
  ["potassium", "Potassium", "mg"],
  ["caffeine", "Caffeine", "mg"],
];

export function FoodsPage() {
  const s = useSession();
  const mine = useLoad(() => get<{ foods: any[] }>(`/v1/users/${s.owner}/foods`).then((r) => r.foods), [s.owner]);
  const [tab, setTab] = useState<"food" | "recipe">("food");
  return (
    <div className="stack">
      <div className="row">
        <h1 className="grow">Foods</h1>
        <div className="segmented">
          <button className={tab === "food" ? "active" : ""} onClick={() => setTab("food")}>
            Custom food
          </button>
          <button className={tab === "recipe" ? "active" : ""} onClick={() => setTab("recipe")}>
            Recipe
          </button>
        </div>
      </div>
      {tab === "food" ? <CustomFoodForm onSaved={mine.reload} /> : <RecipeBuilder onSaved={mine.reload} />}
      <Section title="My foods and recipes">
        <ul className="list items">
          {(mine.data ?? []).map((f) => (
            <li key={f.id}>
              <div className="grow">
                {f.name}
                <small className="muted">
                  {" "}
                  · {f.kind} · {f.reported_basis === "mass" ? `${fmt(f.energy_kcal_per_100g)} kcal/100 g` : `${fmt(f.energy_kcal_per_100ml)} kcal/100 mL`}
                </small>
              </div>
            </li>
          ))}
          {mine.data?.length === 0 && <li className="muted">None yet.</li>}
        </ul>
      </Section>
    </div>
  );
}

function CustomFoodForm({ onSaved }: { onSaved: () => void }) {
  const s = useSession();
  const [name, setName] = useState("");
  const [brand, setBrand] = useState("");
  const [basis, setBasis] = useState<"mass" | "volume">("mass");
  const [per, setPer] = useState<"serving" | "100">("serving");
  const [serving, setServing] = useState("");
  const [servingLabel, setServingLabel] = useState("");
  const [density, setDensity] = useState("");
  const [values, setValues] = useState<Record<string, string>>({});
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState<string | null>(null);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    setSaved(null);
    try {
      const nutrients: Record<string, number> = {};
      for (const [k, v] of Object.entries(values)) if (v.trim() !== "") nutrients[k] = parseFloat(v.replace(",", "."));
      const body: Record<string, unknown> = { name, brand: brand || null, basis, per: per === "serving" ? "serving" : basis === "mass" ? "100g" : "100ml", nutrients };
      if (serving.trim()) {
        const q = parseQuantity(serving);
        if (!q?.known) throw new Error("Serving size needs a unit, e.g. 40 g or 250 ml");
        body.serving = { amount: q.amount, unit: q.unit, label: servingLabel || null };
      }
      if (density.trim()) body.density_g_per_ml = parseFloat(density);
      const f = await api<FoodDetail>("POST", `/v1/users/${s.owner}/foods`, body);
      setSaved(`Saved “${f.name}”`);
      setValues({});
      setName("");
      onSaved();
    } catch (err) {
      setError(errorText(err));
    }
  }

  return (
    <Section title="Nutrition label">
      <form className="stack" onSubmit={submit}>
        <input placeholder="Name" value={name} onChange={(e) => setName(e.target.value)} required />
        <input placeholder="Brand (optional)" value={brand} onChange={(e) => setBrand(e.target.value)} />
        <div className="row wrap">
          <div className="segmented">
            <button type="button" className={basis === "mass" ? "active" : ""} onClick={() => setBasis("mass")}>
              solid (g)
            </button>
            <button type="button" className={basis === "volume" ? "active" : ""} onClick={() => setBasis("volume")}>
              liquid (mL)
            </button>
          </div>
          <div className="segmented">
            <button type="button" className={per === "serving" ? "active" : ""} onClick={() => setPer("serving")}>
              per serving
            </button>
            <button type="button" className={per === "100" ? "active" : ""} onClick={() => setPer("100")}>
              per 100 {basis === "mass" ? "g" : "mL"}
            </button>
          </div>
        </div>
        <div className="row wrap">
          <input placeholder={basis === "mass" ? "Serving size, e.g. 40 g" : "Serving size, e.g. 355 ml"} value={serving} onChange={(e) => setServing(e.target.value)} required={per === "serving"} />
          <input placeholder="Serving label, e.g. 1 bar" value={servingLabel} onChange={(e) => setServingLabel(e.target.value)} />
          <input placeholder="Density g/mL (optional)" value={density} onChange={(e) => setDensity(e.target.value)} inputMode="decimal" size={10} />
        </div>
        <div className="label-grid">
          {LABEL_FIELDS.map(([code, label, unit]) => (
            <label key={code}>
              <span>{label}</span>
              <span className="row">
                <input inputMode="decimal" value={values[code] ?? ""} onChange={(e) => setValues({ ...values, [code]: e.target.value })} size={6} />
                <small className="muted">{unit === "ug" ? "µg" : unit}</small>
              </span>
            </label>
          ))}
        </div>
        <p className="small muted">Leave unknown values empty: blank means unknown, not zero. Calories are computed from macros if left empty.</p>
        <ErrorLine error={error} />
        {saved && <p className="ok">{saved}</p>}
        <button className="primary">Save food</button>
      </form>
    </Section>
  );
}

interface Row {
  food: FoodHit | null;
  qty: string;
}

function RecipeBuilder({ onSaved }: { onSaved: () => void }) {
  const s = useSession();
  const [name, setName] = useState("");
  const [rows, setRows] = useState<Row[]>([{ food: null, qty: "" }]);
  const [yieldG, setYieldG] = useState("");
  const [servings, setServings] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<FoodDetail | null>(null);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    try {
      const components = rows
        .filter((r) => r.food)
        .map((r, i) => {
          const q = parseQuantity(r.qty);
          if (!q?.known) throw new Error(`Ingredient ${i + 1}: give an amount with a unit, e.g. 200 g`);
          return { food_id: r.food!.id, amount: q.amount, unit: q.unit };
        });
      const f = await api<FoodDetail>("POST", `/v1/users/${s.owner}/recipes`, {
        name,
        components,
        yield_g: yieldG ? parseFloat(yieldG) : null,
        servings: servings ? parseFloat(servings) : null,
      });
      setResult(f);
      onSaved();
    } catch (err) {
      setError(errorText(err));
    }
  }

  return (
    <Section title="Recipe builder">
      <form className="stack" onSubmit={submit}>
        <input placeholder="Recipe name" value={name} onChange={(e) => setName(e.target.value)} required />
        {rows.map((r, i) => (
          <div className="row" key={i}>
            <FoodField value={r.food} onChange={(food) => setRows(rows.map((x, j) => (j === i ? { ...x, food } : x)))} />
            <input placeholder="200 g" value={r.qty} onChange={(e) => setRows(rows.map((x, j) => (j === i ? { ...x, qty: e.target.value } : x)))} size={8} />
            <button type="button" className="ghost" onClick={() => setRows(rows.filter((_, j) => j !== i))} aria-label="Remove">
              ✕
            </button>
          </div>
        ))}
        <button type="button" onClick={() => setRows([...rows, { food: null, qty: "" }])}>
          + ingredient
        </button>
        <div className="row wrap">
          <input placeholder="Cooked weight, g (optional)" value={yieldG} onChange={(e) => setYieldG(e.target.value)} inputMode="decimal" />
          <input placeholder="Servings (optional)" value={servings} onChange={(e) => setServings(e.target.value)} inputMode="decimal" size={6} />
        </div>
        <ErrorLine error={error} />
        <button className="primary">Save recipe</button>
      </form>
      {result && (
        <div className="preview">
          <b>{result.name}</b>
          {result.nutrients
            .filter((n) => ["energy", "protein", "fat", "carb", "fiber"].includes(n.code))
            .map((n) => (
              <span key={n.code} className={n.coverage != null && n.coverage < 0.8 ? "low-coverage" : ""}>
                {n.code} {fmt(n.per_100g?.value, 1)} {n.unit}/100 g
              </span>
            ))}
        </div>
      )}
    </Section>
  );
}

function FoodField({ value, onChange }: { value: FoodHit | null; onChange: (f: FoodHit | null) => void }) {
  const [q, setQ] = useState("");
  const dq = useDebounced(q, 250);
  const hits = useLoad(() => (dq.trim().length >= 2 && !value ? get<{ items: FoodHit[] }>(`/v1/foods${qs({ q: dq, limit: 8 })}`).then((r) => r.items) : Promise.resolve([])), [dq, value]);
  if (value)
    return (
      <button type="button" className="grow left" onClick={() => onChange(null)} title="change">
        {value.name}
      </button>
    );
  return (
    <div className="grow combo">
      <input placeholder="ingredient…" value={q} onChange={(e) => setQ(e.target.value)} />
      {(hits.data?.length ?? 0) > 0 && (
        <ul className="list dropdown">
          {hits.data!.map((h) => (
            <li key={h.id} onClick={() => onChange(h)}>
              {h.name} <small className="muted">{h.dataset}</small>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
