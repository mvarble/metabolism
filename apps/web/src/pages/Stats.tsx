import { useState } from "react";
import { get, qs, type DailyRow } from "../api";
import { useSession } from "../App";
import { Bars, Covered, ErrorLine, LineChart, Section, Stat } from "../components/ui";
import { addDays, fmt, signed, todayIn, useLoad, weekday } from "../util";

type Window = "7d" | "28d" | "90d";
const DAYS: Record<Window, number> = { "7d": 7, "28d": 28, "90d": 90 };

interface Summary {
  current: any;
  previous: any;
  delta_averages: Record<string, number | null>;
  top_foods?: { energy: any[]; sodium: any[] };
  omitted: string[];
}

const AVG_ROWS: [string, string, number][] = [
  ["energy_kcal", "Energy (kcal)", 0],
  ["protein_g", "Protein (g)", 0],
  ["fat_g", "Fat (g)", 0],
  ["sat_fat_g", "Sat. fat (g)", 0],
  ["carb_g", "Carbs (g)", 0],
  ["fiber_g", "Fiber (g)", 1],
  ["sugars_g", "Sugars (g)", 0],
  ["added_sugars_g", "Added sugars (g)", 0],
  ["sodium_mg", "Sodium (mg)", 0],
  ["alcohol_g", "Alcohol (g)", 1],
];

export function StatsPage() {
  const s = useSession();
  const [win, setWin] = useState<Window>("28d");
  const end = todayIn(s.ownerTz);
  const from = addDays(end, -(DAYS[win] - 1));

  const summary = useLoad(() => get<Summary>(`/v1/users/${s.owner}/stats/summary${qs({ window: win, end })}`), [s.owner, win]);
  const daily = useLoad(() => get<{ days: DailyRow[] }>(`/v1/users/${s.owner}/stats/daily${qs({ from, to: end })}`), [s.owner, win]);
  const timing = useLoad(() => get<any>(`/v1/users/${s.owner}/stats/timing${qs({ from, to: end })}`).catch(() => null), [s.owner, win]);

  const c = summary.data?.current;
  const p = summary.data?.previous;
  const days = daily.data?.days ?? [];
  const intakeSeries = days.filter((d) => d.complete && d.intake?.energy_kcal?.value != null).map((d) => ({ date: d.date, value: d.intake!.energy_kcal!.value! }));
  const trendSeries = days.filter((d) => d.weight_trend_kg != null).map((d) => ({ date: d.date, value: d.weight_trend_kg! }));

  return (
    <div className="stack">
      <div className="row">
        <h1 className="grow">Stats</h1>
        <div className="segmented">
          {(["7d", "28d", "90d"] as Window[]).map((w) => (
            <button key={w} className={w === win ? "active" : ""} onClick={() => setWin(w)}>
              {w}
            </button>
          ))}
        </div>
      </div>
      <ErrorLine error={summary.error ?? daily.error} />
      {summary.data?.omitted?.length ? <p className="banner">Hidden (no read access): {summary.data.omitted.join(", ")}</p> : null}

      {c && (
        <section className="card">
          <div className="stats-grid">
            <Stat label="Days logged" sub={`${c.days_complete} complete of ${c.days}`}>
              {c.days_logged}
            </Stat>
            <Stat label="Mean intake" sub={`prev ${fmt(p?.energy_balance?.mean_intake_kcal)}`}>
              {fmt(c.energy_balance?.mean_intake_kcal)} kcal
            </Stat>
            <Stat
              label="TDEE"
              sub={c.energy_balance?.adaptive ? `adaptive, ${c.energy_balance.adaptive.confidence} confidence` : c.energy_balance?.tdee_static_kcal ? "static (profile)" : "set up your profile"}
            >
              {fmt(c.energy_balance?.tdee_adaptive_kcal ?? c.energy_balance?.tdee_static_kcal)}
            </Stat>
            <Stat label="Balance" sub="kcal/day">
              {signed(c.energy_balance?.mean_balance_kcal)}
            </Stat>
            {c.weight && (
              <Stat label="Weight trend" sub={`${fmt(c.weight.trend_kg_start, 1)} → ${fmt(c.weight.trend_kg_end, 1)} kg`}>
                {signed(c.weight.slope_kg_per_week, 2)} kg/wk
              </Stat>
            )}
            {c.exercise && (
              <Stat label="Exercise" sub={`${fmt(c.exercise.energy_kcal_net)} kcal net`}>
                {c.exercise.sessions} × · {fmt(c.exercise.minutes)} min
              </Stat>
            )}
            {c.streaks && (
              <Stat label="Logging streak" sub={`longest ${c.streaks.longest_logging_days}`}>
                {c.streaks.current_logging_days} d
              </Stat>
            )}
          </div>
        </section>
      )}

      {c?.averages_complete_days && (
        <Section title="Averages over complete days">
          <table className="table">
            <thead>
              <tr>
                <th />
                <th>mean</th>
                <th>median</th>
                <th>Δ prev</th>
              </tr>
            </thead>
            <tbody>
              {AVG_ROWS.map(([k, label, digits]) => {
                const v = c.averages_complete_days[k];
                return (
                  <tr key={k}>
                    <td>{label}</td>
                    <td>
                      <Covered value={v?.value} coverage={v?.coverage} digits={digits} />
                    </td>
                    <td>{fmt(v?.median, digits)}</td>
                    <td className="muted">{signed(summary.data?.delta_averages[k], digits)}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
          {c.weekday_vs_weekend && (
            <p className="small muted">
              Weekdays {fmt(c.weekday_vs_weekend.weekday.energy_kcal)} kcal vs weekends {fmt(c.weekday_vs_weekend.weekend.energy_kcal)} kcal · protein {fmt(c.weekday_vs_weekend.weekday.protein_g)} vs{" "}
              {fmt(c.weekday_vs_weekend.weekend.protein_g)} g
            </p>
          )}
          <p className="small muted">
            Values marked <span className="low-coverage">~</span> are known for less than 80% of energy.
          </p>
        </Section>
      )}

      {(intakeSeries.length > 1 || trendSeries.length > 1) && (
        <Section title="Intake and weight trend">
          {intakeSeries.length > 1 && <LineChart unit="kcal" series={[{ name: "intake", points: intakeSeries, className: "s1", dots: true }]} />}
          {trendSeries.length > 1 && <LineChart unit="kg" series={[{ name: "weight trend", points: trendSeries, className: "s2" }]} />}
        </Section>
      )}

      {timing.data && (
        <Section title="Timing">
          <Bars values={timing.data.by_hour.map((h: any) => h.mean_energy_kcal ?? 0)} labels={timing.data.by_hour.map((h: any) => `${h.hour}:00`)} />
          <div className="row small muted between">
            <span>0h</span>
            <span>6h</span>
            <span>12h</span>
            <span>18h</span>
            <span>24h</span>
          </div>
          <p className="small">
            First meal ≈ {timing.data.mean_first_meal_local ?? "–"}, last ≈ {timing.data.mean_last_meal_local ?? "–"}, eating window ≈ {fmt(timing.data.mean_eating_window_h, 1)} h
          </p>
        </Section>
      )}

      {summary.data?.top_foods && (
        <Section title="Top foods">
          <div className="two-col">
            <TopList title="by energy" rows={summary.data.top_foods.energy} value={(f) => `${fmt(f.energy_kcal)} kcal · ${Math.round((f.energy_share ?? 0) * 100)}%`} />
            <TopList title="by sodium" rows={summary.data.top_foods.sodium} value={(f) => `${fmt(f.sodium_mg)} mg`} />
          </div>
        </Section>
      )}

      <Section title="Days">
        <div className="table-wrap">
          <table className="table">
            <thead>
              <tr>
                <th>day</th>
                <th>kcal</th>
                <th>P</th>
                <th>F</th>
                <th>C</th>
                <th>fiber</th>
                <th>Na mg</th>
                <th>ex.</th>
                <th>kg</th>
              </tr>
            </thead>
            <tbody>
              {[...days].reverse().map((d) => (
                <tr key={d.date} className={!d.logged ? "muted" : !d.complete ? "partial" : undefined}>
                  <td title={d.complete ? "complete" : d.logged ? "incomplete" : "not logged"}>{weekday(d.date)}</td>
                  <td>
                    <Covered value={d.intake?.energy_kcal?.value} coverage={d.intake?.energy_kcal?.coverage} />
                  </td>
                  <td>
                    <Covered value={d.intake?.protein_g?.value} coverage={d.intake?.protein_g?.coverage} />
                  </td>
                  <td>
                    <Covered value={d.intake?.fat_g?.value} coverage={d.intake?.fat_g?.coverage} />
                  </td>
                  <td>
                    <Covered value={d.intake?.carb_g?.value} coverage={d.intake?.carb_g?.coverage} />
                  </td>
                  <td>
                    <Covered value={d.intake?.fiber_g?.value} coverage={d.intake?.fiber_g?.coverage} />
                  </td>
                  <td>
                    <Covered value={d.intake?.sodium_mg?.value} coverage={d.intake?.sodium_mg?.coverage} />
                  </td>
                  <td>{d.exercise?.sessions ? fmt(d.exercise.energy_kcal_net) : ""}</td>
                  <td>{fmt(d.weight_trend_kg, 1)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </Section>
    </div>
  );
}

function TopList({ title, rows, value }: { title: string; rows: any[]; value: (r: any) => string }) {
  return (
    <div>
      <h3 className="small muted">{title}</h3>
      <ol className="toplist">
        {rows.map((r) => (
          <li key={r.food_id}>
            <span className="grow">{r.name}</span>
            <span className="muted small">{value(r)}</span>
          </li>
        ))}
      </ol>
    </div>
  );
}
