import { useState } from "react";
import { api, get, qs } from "../api";
import { useSession } from "../App";
import { ErrorLine, LineChart, Section } from "../components/ui";
import { addDays, errorText, fmt, localIso, nowLocalTime, signed, todayIn, useLoad, weekday } from "../util";

const METRICS = [
  ["weight_kg", "Weight (kg)"],
  ["body_fat_pct", "Body fat (%)"],
  ["waist_cm", "Waist (cm)"],
  ["resting_hr_bpm", "Resting HR (bpm)"],
  ["sleep_h", "Sleep (h)"],
  ["steps", "Steps"],
] as const;

export function BodyPage() {
  const s = useSession();
  const today = todayIn(s.ownerTz);
  const [days, setDays] = useState(90);
  const [metric, setMetric] = useState<string>("weight_kg");
  const [value, setValue] = useState("");
  const [date, setDate] = useState(today);
  const [error, setError] = useState<string | null>(null);

  const weight = useLoad(() => get<any>(`/v1/users/${s.owner}/stats/weight${qs({ from: addDays(today, -(days - 1)), to: today })}`), [s.owner, days]);
  const list = useLoad(() => get<{ measurements: any[] }>(`/v1/users/${s.owner}/body${qs({ from: addDays(today, -(days - 1)), to: today })}`).then((r) => r.measurements.reverse()), [s.owner, days]);

  async function save(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    try {
      const v = parseFloat(value.replace(",", "."));
      if (!Number.isFinite(v)) throw new Error("Enter a number");
      await api("POST", `/v1/users/${s.owner}/body`, { metric, value: v, measured_at: localIso(date, date === today ? nowLocalTime(s.ownerTz) : "07:00", s.ownerTz), tz: s.ownerTz });
      setValue("");
      weight.reload();
      list.reload();
    } catch (err) {
      setError(errorText(err));
    }
  }

  async function remove(id: string) {
    await api("DELETE", `/v1/users/${s.owner}/body/${id}`).catch((e) => setError(errorText(e)));
    weight.reload();
    list.reload();
  }

  const w = weight.data;
  return (
    <div className="stack">
      <div className="row">
        <h1 className="grow">Body</h1>
        <div className="segmented">
          {[30, 90, 365].map((d) => (
            <button key={d} className={d === days ? "active" : ""} onClick={() => setDays(d)}>
              {d}d
            </button>
          ))}
        </div>
      </div>
      <Section title="Add a measurement">
        <form className="row wrap" onSubmit={save}>
          <select value={metric} onChange={(e) => setMetric(e.target.value)}>
            {METRICS.map(([k, l]) => (
              <option key={k} value={k}>
                {l}
              </option>
            ))}
          </select>
          <input value={value} onChange={(e) => setValue(e.target.value)} inputMode="decimal" placeholder="value" size={8} />
          <input type="date" value={date} max={today} onChange={(e) => setDate(e.target.value)} />
          <button className="primary">Save</button>
        </form>
        <ErrorLine error={error ?? weight.error} />
      </Section>
      {w && (
        <Section title="Weight trend">
          <p>
            Trend {fmt(w.trend_kg_start, 1)} → <b>{fmt(w.trend_kg_end, 1)} kg</b> · {signed(w.slope_kg_per_week, 2)} kg/week
          </p>
          <LineChart
            unit="kg"
            series={[
              { name: "weigh-ins", points: w.points.map((p: any) => ({ date: p.date, value: p.weight_kg })), className: "s3", dots: true },
              { name: "trend", points: w.points.filter((p: any) => p.trend_kg != null).map((p: any) => ({ date: p.date, value: p.trend_kg })), className: "s2" },
            ]}
          />
          <p className="small muted">The trend is an exponentially weighted average (α = 0.1/day): daily water swings mostly cancel out.</p>
        </Section>
      )}
      <Section title="Measurements">
        <ul className="list items">
          {(list.data ?? []).map((m) => (
            <li key={m.id}>
              <div className="grow">
                {METRICS.find(([k]) => k === m.metric)?.[1] ?? m.metric}
                <small className="muted">
                  {" "}
                  · {weekday(m.local_date)} · {m.source}
                </small>
              </div>
              <span className="num">{fmt(m.value, 1)}</span>
              <button className="ghost small" onClick={() => remove(m.id)} aria-label="Delete">
                ✕
              </button>
            </li>
          ))}
        </ul>
      </Section>
    </div>
  );
}
