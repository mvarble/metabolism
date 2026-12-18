import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { api } from '../api';
import { useMe } from '../App';
import { TrendChart } from '../components/Charts';
import { Icon } from '../components/Icon';
import { addDays, fmt, prettyDate, rfc3339, todayIn } from '../util';

const METRICS = [
  ['weight_kg', 'Weight', 'kg'],
  ['body_fat_pct', 'Body fat', '%'],
  ['waist_cm', 'Waist', 'cm'],
  ['resting_hr_bpm', 'Resting HR', 'bpm'],
  ['sleep_h', 'Sleep', 'h'],
  ['steps', 'Steps', ''],
] as const;

interface WeightSeries { points: { date: string; weight_kg: number; trend_kg: number | null }[]; trend_kg_start: number | null; trend_kg_end: number | null; slope_kg_per_week: number | null }

export function BodyPage() {
  const me = useMe();
  const qc = useQueryClient();
  const today = todayIn(me.timezone);
  const [range, setRange] = useState(90);
  const [metric, setMetric] = useState<(typeof METRICS)[number][0]>('weight_kg');
  const [value, setValue] = useState('');
  const [date, setDate] = useState(today);
  const w = useQuery({ queryKey: ['weight', range], queryFn: () => api<WeightSeries>(`/v1/users/me/stats/weight?from=${addDays(today, -range + 1)}&to=${today}`) });
  const list = useQuery({ queryKey: ['body', metric], queryFn: () => api<{ id: string; local_date: string; value: number; source: string }[]>(`/v1/users/me/body?metric=${metric}&from=${addDays(today, -365)}`) });
  const add = useMutation({
    mutationFn: () => api('/v1/users/me/body', { method: 'POST', idempotent: true, body: { measured_at: date === today ? new Date().toISOString() : rfc3339(me.timezone, date, '08:00'), tz: me.timezone, metric, value: Number(value) } }),
    onSuccess: () => { setValue(''); void qc.invalidateQueries(); },
  });
  const del = useMutation({ mutationFn: (id: string) => api(`/v1/users/me/body/${id}`, { method: 'DELETE' }), onSuccess: () => qc.invalidateQueries() });
  const m = METRICS.find((x) => x[0] === metric)!;
  return (
    <div>
      <h1>Body</h1>
      <div className="card">
        <div className="row between">
          <h2 style={{ margin: 0 }}>Weight trend</h2>
          <span className="seg">{[30, 90, 365].map((r) => <button key={r} className={range === r ? 'on' : ''} onClick={() => setRange(r)}>{r === 365 ? '1y' : `${r}d`}</button>)}</span>
        </div>
        {w.data && (
          <>
            <p className="num muted" style={{ margin: '6px 0' }}>
              Trend {fmt(w.data.trend_kg_start, 1)} → {fmt(w.data.trend_kg_end, 1)} kg · {w.data.slope_kg_per_week != null ? `${w.data.slope_kg_per_week > 0 ? '+' : ''}${fmt(w.data.slope_kg_per_week, 2)} kg/week` : 'slope needs ≥ 2 weigh-ins'}
            </p>
            <TrendChart points={w.data.points.map((p) => ({ date: p.date, value: p.weight_kg, trend: p.trend_kg }))} />
            <p className="muted" style={{ fontSize: 12 }}>The trend smooths daily water swings (exponential moving average, α = 0.1 per day).</p>
          </>
        )}
      </div>
      <div className="card">
        <div className="chips" style={{ marginBottom: 8 }}>{METRICS.map(([k, label]) => <button key={k} className={`chip ${metric === k ? 'on' : ''}`} onClick={() => setMetric(k)}>{label}</button>)}</div>
        <form className="row" onSubmit={(e) => { e.preventDefault(); if (Number(value) > 0) add.mutate(); }}>
          <input style={{ width: 150 }} type="date" value={date} max={today} onChange={(e) => setDate(e.target.value)} aria-label="Date" />
          <input className="grow" inputMode="decimal" placeholder={`${m[1]}${m[2] ? ` (${m[2]})` : ''}`} value={value} onChange={(e) => setValue(e.target.value.replace(',', '.'))} aria-label={m[1]} />
          <button className="primary" disabled={!Number(value)}>Add</button>
        </form>
        {add.error && <p className="err">{(add.error as Error).message}</p>}
        <ul className="list" style={{ marginTop: 8 }}>
          {[...(list.data ?? [])].reverse().slice(0, 50).map((b) => (
            <li key={b.id} className="row between">
              <span>{prettyDate(b.local_date)}{b.source !== 'web' ? <small> · {b.source}</small> : null}</span>
              <span className="row"><span className="num">{fmt(b.value, 2)} {m[2]}</span><button className="ghost small" onClick={() => del.mutate(b.id)} aria-label="Delete"><Icon name="trash" /></button></span>
            </li>
          ))}
        </ul>
      </div>
    </div>
  );
}
