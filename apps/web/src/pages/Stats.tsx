import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { api, type DayRow } from '../api';
import { useMe } from '../App';
import { BarChart, Coverage, StackedRows, TrendChart } from '../components/Charts';
import { addDays, fmt, prettyDate, todayIn } from '../util';

interface Avg { mean: number | null; median: number | null; coverage: number | null; days: number }
interface Summary {
  days: number; days_logged: number; days_complete: number;
  averages_complete_days: Record<string, Avg> | null;
  weekday_vs_weekend: { weekday: { days: number; energy_kcal: number | null; protein_g: number | null }; weekend: { days: number; energy_kcal: number | null; protein_g: number | null } } | null;
  weight: { trend_kg_start: number | null; trend_kg_end: number | null; slope_kg_per_week: number | null } | null;
  energy_balance: { mean_intake_kcal: number | null; tdee_adaptive_kcal: number | null; confidence: string; tdee_static_kcal: number | null; mean_balance_kcal: number | null; tdee_used: { kcal: number; basis: string } | null };
  exercise: { sessions: number; minutes: number; energy_kcal_net: number } | null;
  streaks: { current: number; longest: number } | null;
  top_foods_energy: { name: string; value: number; share: number }[] | null;
  top_foods_sodium: { name: string; value: number; share: number }[] | null;
  delta: Record<string, number | null>;
}

const SERIES = [
  { key: 'protein', label: 'Protein', color: 'var(--series-1)' },
  { key: 'fat', label: 'Fat', color: 'var(--series-2)' },
  { key: 'carb', label: 'Carbs', color: 'var(--series-3)' },
  { key: 'alcohol', label: 'Alcohol', color: 'var(--series-4)' },
];

function Delta({ v, unit, invert }: { v: number | null | undefined; unit: string; invert?: boolean }) {
  if (v == null || v === 0) return null;
  void invert;
  return <span className="muted" style={{ fontSize: 12 }}> {v > 0 ? '▲' : '▼'} {fmt(Math.abs(v))} {unit} vs prev.</span>;
}

export function StatsPage() {
  const me = useMe();
  const [win, setWin] = useState<'7d' | '28d' | '90d'>('28d');
  const n = Number(win.replace('d', ''));
  const today = todayIn(me.timezone);
  const from = addDays(today, -(n - 1));
  const s = useQuery({ queryKey: ['summary', win], queryFn: () => api<Summary>(`/v1/users/me/stats/summary?window=${win}`) });
  const daily = useQuery({ queryKey: ['daily-range', from, today], queryFn: () => api<{ days: DayRow[] }>(`/v1/users/me/stats/daily?from=${from}&to=${today}`) });
  const timing = useQuery({ queryKey: ['timing', from], queryFn: () => api<{ energy_kcal_by_hour_mean: number[]; first_meal_mean_local: string | null; last_meal_mean_local: string | null; eating_window_h_mean: number | null }>(`/v1/users/me/stats/timing?from=${from}&to=${today}`) });
  const weight = useQuery({ queryKey: ['weight', n], queryFn: () => api<{ points: { date: string; weight_kg: number; trend_kg: number | null }[] }>(`/v1/users/me/stats/weight?from=${from}&to=${today}`) });
  const days = daily.data?.days ?? [];
  const a = s.data?.averages_complete_days;
  const eb = s.data?.energy_balance;
  const tile = (label: string, key: string, unit: string, digits = 0) => (
    <div className="tile">
      <div className="label">{label} <Coverage c={a?.[key]?.coverage} /></div>
      <div className="value">{fmt(a?.[key]?.mean, digits)}<small style={{ fontSize: 13, fontWeight: 400 }}> {unit}</small></div>
      <div className="sub">median {fmt(a?.[key]?.median, digits)}<Delta v={s.data?.delta[key]} unit={unit} /></div>
    </div>
  );
  return (
    <div>
      <div className="row between">
        <h1>Stats</h1>
        <span className="seg">{(['7d', '28d', '90d'] as const).map((w) => <button key={w} className={win === w ? 'on' : ''} onClick={() => setWin(w)}>{w}</button>)}</span>
      </div>
      {s.data && (
        <p className="muted">
          {s.data.days_logged} of {s.data.days} days logged, {s.data.days_complete} complete (averages use complete days).
          {s.data.streaks && ` Logging streak ${s.data.streaks.current} days (longest ${s.data.streaks.longest}).`}
        </p>
      )}
      <div className="tiles" style={{ marginBottom: 12 }}>
        {tile('Energy', 'energy_kcal', 'kcal')}
        {tile('Protein', 'protein_g', 'g')}
        {tile('Fiber', 'fiber_g', 'g', 1)}
        {tile('Sodium', 'sodium_mg', 'mg')}
        <div className="tile">
          <div className="label">Energy balance</div>
          <div className="value">{eb?.mean_balance_kcal != null ? `${eb.mean_balance_kcal > 0 ? '+' : ''}${fmt(eb.mean_balance_kcal)}` : '–'}<small style={{ fontSize: 13, fontWeight: 400 }}> kcal/d</small></div>
          <div className="sub">vs {eb?.tdee_used ? `${eb.tdee_used.basis} TDEE ${fmt(eb.tdee_used.kcal)}` : 'TDEE unknown'}</div>
        </div>
        <div className="tile">
          <div className="label">Adaptive TDEE</div>
          <div className="value">{fmt(eb?.tdee_adaptive_kcal)}<small style={{ fontSize: 13, fontWeight: 400 }}> kcal</small></div>
          <div className="sub">confidence {eb?.confidence ?? '–'}</div>
        </div>
        <div className="tile">
          <div className="label">Weight trend</div>
          <div className="value">{fmt(s.data?.weight?.slope_kg_per_week, 2)}<small style={{ fontSize: 13, fontWeight: 400 }}> kg/wk</small></div>
          <div className="sub">{fmt(s.data?.weight?.trend_kg_start, 1)} → {fmt(s.data?.weight?.trend_kg_end, 1)} kg</div>
        </div>
      </div>

      <div className="card">
        <h2>Energy intake per day</h2>
        <BarChart
          ariaLabel="Energy intake per day"
          unit="kcal"
          data={days.map((d) => ({
            label: d.date.slice(5),
            value: d.intake.energy_kcal?.value ?? null,
            faint: !d.complete,
            tip: <><b>{prettyDate(d.date)}</b> {d.complete ? '' : <small>(partial)</small>}<br />{fmt(d.intake.energy_kcal?.value)} kcal · P {fmt(d.intake.protein_g?.value)} g<br />{d.exercise.sessions ? `Exercise ${fmt(d.exercise.energy_kcal_net)} kcal net` : ''}</>,
          }))}
          refLine={eb?.tdee_used?.kcal ?? null}
          refLabel={eb?.tdee_used ? `TDEE (${eb.tdee_used.basis})` : undefined}
        />
        <p className="muted" style={{ fontSize: 12 }}>Faded bars are incomplete days.</p>
      </div>

      <div className="grid2">
        <div className="card">
          <h2>Macro split (share of energy)</h2>
          <StackedRows
            series={SERIES}
            rows={days.filter((d) => d.macro_split_pct).slice(-10).map((d) => ({ label: d.date.slice(5), values: d.macro_split_pct as unknown as Record<string, number> }))}
          />
        </div>
        <div className="card">
          <h2>When you eat</h2>
          <BarChart ariaLabel="Mean energy by hour of day" unit="kcal" height={160} color="var(--series-1)" data={(timing.data?.energy_kcal_by_hour_mean ?? []).map((v, h) => ({ label: String(h), value: v }))} />
          <p className="muted num" style={{ fontSize: 13 }}>First meal ~{timing.data?.first_meal_mean_local ?? '–'}, last ~{timing.data?.last_meal_mean_local ?? '–'}, window {fmt(timing.data?.eating_window_h_mean, 1)} h</p>
        </div>
      </div>

      <div className="card">
        <h2>Weight</h2>
        {weight.data && <TrendChart points={weight.data.points.map((p) => ({ date: p.date, value: p.weight_kg, trend: p.trend_kg }))} />}
      </div>

      {s.data?.weekday_vs_weekend && (
        <div className="card">
          <h2>Weekdays vs weekends</h2>
          <table>
            <thead><tr><th></th><th>days</th><th>energy kcal</th><th>protein g</th></tr></thead>
            <tbody>
              <tr><td>Weekdays</td><td>{s.data.weekday_vs_weekend.weekday.days}</td><td>{fmt(s.data.weekday_vs_weekend.weekday.energy_kcal)}</td><td>{fmt(s.data.weekday_vs_weekend.weekday.protein_g)}</td></tr>
              <tr><td>Weekends</td><td>{s.data.weekday_vs_weekend.weekend.days}</td><td>{fmt(s.data.weekday_vs_weekend.weekend.energy_kcal)}</td><td>{fmt(s.data.weekday_vs_weekend.weekend.protein_g)}</td></tr>
            </tbody>
          </table>
        </div>
      )}

      <div className="grid2">
        {(['top_foods_energy', 'top_foods_sodium'] as const).map((k) => (
          <div className="card" key={k}>
            <h2>Top foods by {k.endsWith('energy') ? 'energy' : 'sodium'}</h2>
            <ul className="list">
              {s.data?.[k]?.map((f) => (
                <li key={f.name} className="row between"><span className="grow" style={{ fontSize: 13 }}>{f.name}</span><span className="num">{fmt(f.value)} {k.endsWith('energy') ? 'kcal' : 'mg'} <small>({Math.round(f.share * 100)}%)</small></span></li>
              ))}
            </ul>
          </div>
        ))}
      </div>

      <div className="card">
        <h2>Daily table</h2>
        <div className="scroll-x">
          <table>
            <thead><tr><th>date</th><th>status</th><th>kcal</th><th>protein</th><th>carbs</th><th>fat</th><th>fiber</th><th>sodium</th><th>exercise</th><th>trend kg</th></tr></thead>
            <tbody>
              {[...days].reverse().map((d) => (
                <tr key={d.date}>
                  <td>{prettyDate(d.date)}</td>
                  <td><small>{d.complete ? 'complete' : d.logged ? 'partial' : '–'}</small></td>
                  {(['energy_kcal', 'protein_g', 'carb_g', 'fat_g', 'fiber_g', 'sodium_mg'] as const).map((k) => (
                    <td key={k} className={d.intake[k] && d.intake[k]!.coverage < 0.8 ? 'low' : undefined} title={d.intake[k] ? `${Math.round(d.intake[k]!.coverage * 100)}% known` : undefined}>{d.logged ? fmt(d.intake[k]?.value) : ''}</td>
                  ))}
                  <td>{d.exercise.minutes ? `${d.exercise.minutes} min` : ''}</td>
                  <td>{fmt(d.weight_trend_kg, 1)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <p className="muted" style={{ fontSize: 12 }}>Grey italic values are known for less than 80% of the day's logged energy.</p>
      </div>
    </div>
  );
}
