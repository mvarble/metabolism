import { useState } from "react";
import { api, get, qs, type DailyRow, type Meal } from "../api";
import { useSession } from "../App";
import { LogFood, type LogTarget } from "../components/LogFood";
import { Covered, ErrorLine, Section, Stat } from "../components/ui";
import { addDays, errorText, fmt, localIso, nowLocalTime, timeOf, todayIn, useLoad, weekday } from "../util";

const SLOTS = ["breakfast", "lunch", "dinner", "snack", "other"] as const;

export function TodayPage() {
  const s = useSession();
  const today = todayIn(s.ownerTz);
  const [date, setDate] = useState(today);
  const [logTarget, setLogTarget] = useState<LogTarget | null>(null);
  const [error, setError] = useState<string | null>(null);

  const meals = useLoad(() => get<{ meals: Meal[] }>(`/v1/users/${s.owner}/meals${qs({ from: date, to: date })}`), [s.owner, date]);
  const day = useLoad(() => get<{ days: DailyRow[] }>(`/v1/users/${s.owner}/stats/daily${qs({ from: date, to: date })}`).then((r) => r.days[0] ?? null).catch(() => null), [s.owner, date, meals.data]);
  const goal = useLoad(() => get<{ version: number; body: string | null }>(`/v1/users/${s.owner}/goals`).catch(() => null), [s.owner]);

  const reload = () => {
    meals.reload();
  };

  async function removeItem(m: Meal, itemId: string) {
    setError(null);
    try {
      if (m.items.length === 1) await api("DELETE", `/v1/users/${s.owner}/meals/${m.id}`);
      else await api("DELETE", `/v1/users/${s.owner}/meals/${m.id}/items/${itemId}`);
      reload();
    } catch (e) {
      setError(errorText(e));
    }
  }

  async function setComplete(v: boolean | null) {
    try {
      await api("PUT", `/v1/users/${s.owner}/days/${date}`, { complete: v });
      reload();
    } catch (e) {
      setError(errorText(e));
    }
  }

  const d = day.data;
  const i = d?.intake;
  const bySlot = SLOTS.map((slot) => ({ slot, meals: (meals.data?.meals ?? []).filter((m) => m.slot === slot) }));

  return (
    <div className="stack">
      <div className="date-nav">
        <button onClick={() => setDate(addDays(date, -1))} aria-label="Previous day">
          ‹
        </button>
        <div className="date-title">
          <strong>{date === today ? "Today" : weekday(date)}</strong>
          <small className="muted">{date}</small>
        </div>
        <button onClick={() => setDate(addDays(date, 1))} disabled={date >= today} aria-label="Next day">
          ›
        </button>
      </div>
      {!s.isSelf && <p className="banner">Viewing {s.ownerLabel}. Writes need their grant.</p>}
      <ErrorLine error={error ?? meals.error} />

      <section className="card totals">
        <div className="stats-grid">
          <Stat label="Energy" sub={d?.tdee_static_kcal ? `TDEE ≈ ${fmt(d.tdee_static_kcal)}` : undefined}>
            <Covered value={i?.energy_kcal?.value} coverage={i?.energy_kcal?.coverage} unit="kcal" />
          </Stat>
          <Stat label="Protein" sub={d?.protein_g_per_kg ? `${d.protein_g_per_kg} g/kg` : undefined}>
            <Covered value={i?.protein_g?.value} coverage={i?.protein_g?.coverage} unit="g" />
          </Stat>
          <Stat label="Fat">
            <Covered value={i?.fat_g?.value} coverage={i?.fat_g?.coverage} unit="g" />
          </Stat>
          <Stat label="Carbs">
            <Covered value={i?.carb_g?.value} coverage={i?.carb_g?.coverage} unit="g" />
          </Stat>
          <Stat label="Fiber">
            <Covered value={i?.fiber_g?.value} coverage={i?.fiber_g?.coverage} unit="g" />
          </Stat>
          <Stat label="Sodium">
            <Covered value={i?.sodium_mg?.value} coverage={i?.sodium_mg?.coverage} unit="mg" />
          </Stat>
        </div>
        {d?.macro_split_pct && (
          <div className="macro-bar" title="Energy split">
            <span className="p" style={{ width: `${d.macro_split_pct.protein ?? 0}%` }}>P {fmt(d.macro_split_pct.protein)}%</span>
            <span className="f" style={{ width: `${d.macro_split_pct.fat ?? 0}%` }}>F {fmt(d.macro_split_pct.fat)}%</span>
            <span className="c" style={{ width: `${d.macro_split_pct.carb ?? 0}%` }}>C {fmt(d.macro_split_pct.carb)}%</span>
            {(d.macro_split_pct.alcohol ?? 0) > 0 && <span className="a" style={{ width: `${d.macro_split_pct.alcohol}%` }} />}
          </div>
        )}
        <div className="row small">
          {d?.exercise && d.exercise.sessions > 0 && (
            <span>
              Exercise {d.exercise.minutes} min · {fmt(d.exercise.energy_kcal_net)} kcal net
            </span>
          )}
          {d?.weight_kg != null && <span>Weight {fmt(d.weight_kg, 1)} kg (trend {fmt(d.weight_trend_kg, 1)})</span>}
          <span className="grow" />
          {d?.logged && (
            <label className="inline">
              <input type="checkbox" checked={d.complete} onChange={(e) => setComplete(e.target.checked)} disabled={!s.isSelf} /> day complete
              {d.complete_source === "heuristic" && <small className="muted"> (auto)</small>}
            </label>
          )}
        </div>
      </section>

      {bySlot
        .filter((b) => b.slot !== "other" || b.meals.length > 0)
        .map(({ slot, meals: ms }) => {
          const kcal = ms.reduce((a, m) => a + (m.totals.energy_kcal ?? 0), 0);
          return (
            <Section
              key={slot}
              title={slot[0]!.toUpperCase() + slot.slice(1)}
              actions={
                <span className="row">
                  {ms.length > 0 && <span className="muted">{fmt(kcal)} kcal</span>}
                  <button className="small" onClick={() => setLogTarget({ date, slot })}>
                    + Add
                  </button>
                </span>
              }
            >
              {ms.length === 0 ? (
                <p className="muted small">Nothing yet.</p>
              ) : (
                <ul className="list items">
                  {ms.flatMap((m) =>
                    m.items.map((it) => (
                      <li key={it.id}>
                        <div className="grow">
                          <div>{it.food.name}</div>
                          <small className="muted">
                            {timeOf(m.occurred_at, m.tz)} · {it.entered.portion_label ? `${it.entered.amount} × ${it.entered.portion_label}` : `${fmt(it.entered.amount, 2)} ${it.entered.unit}`}
                            {it.mass_g != null && it.entered.unit !== "g" ? ` (${fmt(it.mass_g)} g)` : ""}
                            {m.created_by !== s.me.user.handle ? ` · by @${m.created_by}` : ""}
                          </small>
                        </div>
                        <span className="num">{fmt(it.energy_kcal)}</span>
                        <button className="ghost small" onClick={() => removeItem(m, it.id)} aria-label={`Remove ${it.food.name}`}>
                          ✕
                        </button>
                      </li>
                    )),
                  )}
                </ul>
              )}
            </Section>
          );
        })}

      <QuickEntries date={date} onSaved={reload} />

      {goal.data?.body && (
        <Section title={`Goals (v${goal.data.version})`} actions={<a href="#/goals">edit</a>}>
          <p className="pre muted">{goal.data.body}</p>
        </Section>
      )}

      {logTarget && (
        <LogFood
          target={logTarget}
          onClose={() => setLogTarget(null)}
          onLogged={() => {
            setLogTarget(null);
            reload();
          }}
        />
      )}
    </div>
  );
}

function QuickEntries({ date, onSaved }: { date: string; onSaved: () => void }) {
  const s = useSession();
  const [weight, setWeight] = useState("");
  const [msg, setMsg] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function saveWeight(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    try {
      const unitLb = /lb/i.test(weight);
      const v = parseFloat(weight.replace(",", "."));
      if (!Number.isFinite(v)) throw new Error("Enter a number, e.g. 82.4 or 181 lb");
      const kg = unitLb ? v * 0.45359237 : v;
      const time = date === todayIn(s.ownerTz) ? nowLocalTime(s.ownerTz) : "07:00";
      await api("POST", `/v1/users/${s.owner}/body`, { metric: "weight_kg", value: Math.round(kg * 100) / 100, measured_at: localIso(date, time, s.ownerTz), tz: s.ownerTz });
      setWeight("");
      setMsg(`Saved ${kg.toFixed(1)} kg`);
      onSaved();
    } catch (err) {
      setError(errorText(err));
    }
  }

  return (
    <Section title="Quick entries" actions={<a href="#/exercise">log exercise →</a>}>
      <form className="row" onSubmit={saveWeight}>
        <input className="grow" placeholder="Weight (kg, or “181 lb”)" value={weight} onChange={(e) => setWeight(e.target.value)} inputMode="decimal" />
        <button>Save weight</button>
      </form>
      {msg && <p className="ok small">{msg}</p>}
      <ErrorLine error={error} />
    </Section>
  );
}
