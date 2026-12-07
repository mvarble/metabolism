/**
 * Log-food sheet (SPEC §14.2): search with recents first, free-text quantity
 * ("170 g", "3/4 cup") parsed by packages/nutrition, live preview, and the
 * needs_density flow (pick a portion instead).
 */
import { nutrientAmount, parseQuantity, resolveQuantity, round } from "@metabolism/nutrition";
import { useEffect, useMemo, useState } from "react";
import { api, ApiError, get, qs, type FoodDetail, type FoodHit } from "../api";
import { useSession } from "../App";
import { errorText, fmt, fmtU, localIso, nowLocalTime, SLOT_TIMES, todayIn, useDebounced } from "../util";
import { BarcodeScanner } from "./BarcodeScanner";

interface Recent {
  food: { id: string; name: string; brand: string | null; kind: string };
  last: { amount: number; unit: string | null; portion_id: string | null };
  uses_90d: number;
}

export interface LogTarget {
  date: string;
  slot: string;
  /** add to this meal instead of creating one */
  mealId?: string;
}

export function LogFood({ target, onClose, onLogged }: { target: LogTarget; onClose: () => void; onLogged: () => void }) {
  const s = useSession();
  const [q, setQ] = useState("");
  const dq = useDebounced(q.trim(), 250);
  const [hits, setHits] = useState<FoodHit[] | null>(null);
  const [recents, setRecents] = useState<Recent[]>([]);
  const [food, setFood] = useState<FoodDetail | null>(null);
  const [prefill, setPrefill] = useState<{ amount: number; unit: string | null; portion_id: string | null } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [scan, setScan] = useState(false);

  useEffect(() => {
    get<{ foods: Recent[] }>(`/v1/users/${s.owner}/foods/recent?limit=15`).then((r) => setRecents(r.foods)).catch(() => {});
  }, [s.owner]);

  useEffect(() => {
    if (dq.length < 2) {
      setHits(null);
      return;
    }
    let alive = true;
    get<{ items: FoodHit[] }>(`/v1/foods${qs({ q: dq, limit: 25, for: s.isSelf ? undefined : s.owner })}`)
      .then((r) => alive && setHits(r.items))
      .catch((e) => alive && setError(errorText(e)));
    return () => {
      alive = false;
    };
  }, [dq, s.owner, s.isSelf]);

  async function pick(id: string, pre?: Recent["last"]) {
    setError(null);
    try {
      setFood(await get<FoodDetail>(`/v1/foods/${id}`));
      setPrefill(pre ?? null);
    } catch (e) {
      setError(errorText(e));
    }
  }

  async function barcode(code: string) {
    setScan(false);
    setError(null);
    try {
      const f = await get<FoodDetail>(`/v1/foods/barcode/${encodeURIComponent(code)}`);
      setFood(f);
      setPrefill(null);
    } catch (e) {
      setError(errorText(e));
    }
  }

  return (
    <div className="sheet-backdrop" onClick={onClose}>
      <div className="sheet" onClick={(e) => e.stopPropagation()} role="dialog" aria-label="Log food">
        <div className="sheet-head">
          <strong>
            Add to {target.slot} · {target.date}
          </strong>
          <button className="ghost" onClick={onClose} aria-label="Close">
            ✕
          </button>
        </div>
        {error && <p className="error">{error}</p>}
        {food ? (
          <QuantityStep food={food} prefill={prefill} target={target} onBack={() => setFood(null)} onLogged={onLogged} />
        ) : (
          <>
            <div className="row">
              <input className="grow" placeholder="Search foods (typos are fine)…" value={q} onChange={(e) => setQ(e.target.value)} autoFocus />
              <button onClick={() => setScan((x) => !x)} title="Barcode">
                ▥
              </button>
            </div>
            {scan && <BarcodeScanner onCode={barcode} />}
            <ul className="list">
              {hits === null &&
                recents.map((r) => (
                  <li key={r.food.id} onClick={() => pick(r.food.id, r.last)}>
                    <div className="grow">
                      <div>{r.food.name}</div>
                      <small className="muted">
                        last: {r.last.portion_id ? `${r.last.amount} portion` : `${r.last.amount} ${r.last.unit}`} · {r.uses_90d}× in 90 days
                      </small>
                    </div>
                    <span className="chip">recent</span>
                  </li>
                ))}
              {hits?.map((h) => (
                <li key={h.id} onClick={() => pick(h.id)}>
                  <div className="grow">
                    <div>
                      {h.name}
                      {h.brand && <span className="muted"> · {h.brand}</span>}
                    </div>
                    <small className="muted">
                      {h.reported_basis === "mass" ? `${fmt(h.energy_kcal_per_100g)} kcal / 100 g` : `${fmt(h.energy_kcal_per_100ml)} kcal / 100 mL`}
                      {h.density_g_per_ml ? " · density known" : ""} · {h.dataset ?? h.source}
                    </small>
                  </div>
                  {h.own && <span className="chip">mine</span>}
                  {h.recent_uses > 0 && <span className="chip">recent</span>}
                </li>
              ))}
              {hits?.length === 0 && <li className="muted">No matches. Create a custom food under Foods.</li>}
            </ul>
          </>
        )}
      </div>
    </div>
  );
}

function QuantityStep({
  food,
  prefill,
  target,
  onBack,
  onLogged,
}: {
  food: FoodDetail;
  prefill: { amount: number; unit: string | null; portion_id: string | null } | null;
  target: LogTarget;
  onBack: () => void;
  onLogged: () => void;
}) {
  const s = useSession();
  const initialPortion = prefill?.portion_id && food.portions.some((p) => p.id === prefill.portion_id) ? prefill.portion_id : "";
  const [portionId, setPortionId] = useState<string>(initialPortion);
  const [text, setText] = useState(
    prefill && !prefill.portion_id ? `${prefill.amount} ${prefill.unit ?? ""}`.trim() : initialPortion ? String(prefill?.amount ?? 1) : food.reported_basis === "mass" ? "100 g" : "250 ml",
  );
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [problemPortions, setProblemPortions] = useState(false);

  const portion = food.portions.find((p) => p.id === portionId) ?? null;
  const parsed = useMemo(() => parseQuantity(text), [text]);

  const preview = useMemo(() => {
    if (!parsed) return { error: "Type an amount like 170 g, 3/4 cup or 1.5" };
    if (!portion && !parsed.known) return { error: parsed.unit ? `Unknown unit "${parsed.unit}"; pick a portion` : "Add a unit (g, oz, cup, ml…) or pick a portion" };
    const r = resolveQuantity({ amount: parsed.amount, unit: parsed.unit, portion }, food.density_g_per_ml);
    if (!r.ok) return { error: r.error.code };
    const q = r.value;
    if (food.density_g_per_ml == null && ((food.reported_basis === "mass" && q.mass_g == null) || (food.reported_basis === "volume" && q.volume_ml == null))) {
      return { error: `This food has nutrients per 100 ${food.reported_basis === "mass" ? "g" : "mL"} and no density: enter a ${food.reported_basis === "mass" ? "mass" : "volume"} or pick a portion.` };
    }
    const amount = (code: string) => {
      const n = food.nutrients.find((x) => x.code === code);
      if (!n) return null;
      // use the stored (non-derived) basis, like the server
      const d = { per_100g: n.per_100g && !n.per_100g.derived ? n.per_100g.value : null, per_100ml: n.per_100ml && !n.per_100ml.derived ? n.per_100ml.value : null };
      return nutrientAmount(d, q, food.density_g_per_ml);
    };
    return { q, energy: amount("energy"), protein: amount("protein"), fat: amount("fat"), carb: amount("carb"), fiber: amount("fiber") };
  }, [parsed, portion, food]);

  async function submit() {
    if (!parsed) return;
    setBusy(true);
    setError(null);
    const item = portion ? { food_id: food.id, portion_id: portion.id, amount: parsed.amount } : { food_id: food.id, amount: parsed.amount, unit: parsed.unit! };
    try {
      if (target.mealId) {
        await api("POST", `/v1/users/${s.owner}/meals/${target.mealId}/items`, { items: [item] });
      } else {
        const time = target.date === todayIn(s.ownerTz) ? nowLocalTime(s.ownerTz) : SLOT_TIMES[target.slot] ?? "12:00";
        await api("POST", `/v1/users/${s.owner}/meals`, { occurred_at: localIso(target.date, time, s.ownerTz), tz: s.ownerTz, slot: target.slot, items: [item] });
      }
      onLogged();
    } catch (e) {
      if (e instanceof ApiError && e.slug === "needs_density") setProblemPortions(true);
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  }

  const derivedEnergy = food.nutrients.find((n) => n.code === "energy");
  return (
    <div className="stack">
      <button className="link" onClick={onBack}>
        ← back to search
      </button>
      <div>
        <h3>{food.name}</h3>
        <small className="muted">
          {food.brand && `${food.brand} · `}
          {derivedEnergy?.per_100g && `${fmt(derivedEnergy.per_100g.value)} kcal/100 g${derivedEnergy.per_100g.derived ? " (derived)" : ""}`}
          {derivedEnergy?.per_100g && derivedEnergy?.per_100ml && " · "}
          {derivedEnergy?.per_100ml && `${fmt(derivedEnergy.per_100ml.value)} kcal/100 mL${derivedEnergy.per_100ml.derived ? " (derived)" : ""}`}
          {" · "}
          {food.provenance.source}
          {food.flags.includes("crowd_sourced") && " · crowd-sourced"}
        </small>
      </div>
      <div className="row">
        <input className="grow" value={text} onChange={(e) => setText(e.target.value)} inputMode="decimal" aria-label="Quantity" autoFocus />
        {food.portions.length > 0 && (
          <select value={portionId} onChange={(e) => setPortionId(e.target.value)} className={problemPortions ? "attention" : ""} aria-label="Portion">
            <option value="">unit in text</option>
            {food.portions.map((p) => (
              <option key={p.id} value={p.id}>
                × {p.label} ({p.gram_weight ? `${fmt(p.gram_weight)} g` : `${fmt(p.volume_ml)} mL`})
              </option>
            ))}
          </select>
        )}
      </div>
      {"error" in preview ? (
        <p className="muted">{preview.error}</p>
      ) : (
        <div className="preview">
          <span>
            <b>{fmt(preview.energy)}</b> kcal
          </span>
          <span>P {fmtU(preview.protein, "g", 1)}</span>
          <span>F {fmtU(preview.fat, "g", 1)}</span>
          <span>C {fmtU(preview.carb, "g", 1)}</span>
          <span>fiber {fmtU(preview.fiber, "g", 1)}</span>
          <small className="muted">
            = {preview.q.mass_g != null ? `${fmt(round(preview.q.mass_g, 1), 1)} g` : ""}
            {preview.q.mass_g != null && preview.q.volume_ml != null ? " / " : ""}
            {preview.q.volume_ml != null ? `${fmt(round(preview.q.volume_ml, 1), 1)} mL` : ""}
          </small>
        </div>
      )}
      {error && <p className="error">{error}</p>}
      <button className="primary" disabled={busy || "error" in preview} onClick={submit}>
        {busy ? "Logging…" : "Log it"}
      </button>
    </div>
  );
}
