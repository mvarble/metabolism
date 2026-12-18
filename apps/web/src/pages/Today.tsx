import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router';
import { api, type DayRow, type Meal, type Note } from '../api';
import { useMe } from '../App';
import { Coverage } from '../components/Charts';
import { Icon } from '../components/Icon';
import { LogFoodSheet } from '../components/LogFood';
import { addDays, cap, fmt, localTime, prettyDate, rfc3339, SLOTS, todayIn } from '../util';

function Tile({ label, v, unit, digits = 0, target, coverage }: { label: string; v: number | null | undefined; unit: string; digits?: number; target?: number | null; coverage?: number }) {
  return (
    <div className="tile">
      <div className="label">{label} <Coverage c={coverage} /></div>
      <div className="value">{fmt(v, digits)}<small style={{ fontSize: 13, fontWeight: 400 }}> {unit}</small></div>
      {target ? (
        <>
          <div className="bar-meter" aria-hidden="true"><span style={{ width: `${Math.min(100, ((v ?? 0) / target) * 100)}%` }} /></div>
          <div className="sub">of {fmt(target)} {unit}</div>
        </>
      ) : null}
    </div>
  );
}

export function TodayPage() {
  const me = useMe();
  const qc = useQueryClient();
  const nav = useNavigate();
  const params = useParams();
  const today = todayIn(me.timezone);
  const date = params.date ?? today;
  const [sheet, setSheet] = useState<{ slot?: string; mealId?: string } | null>(null);
  const meals = useQuery({ queryKey: ['meals', date], queryFn: () => api<Meal[]>(`/v1/users/me/meals?from=${date}&to=${date}`) });
  const day = useQuery({ queryKey: ['daily', date], queryFn: () => api<{ days: DayRow[] }>(`/v1/users/me/stats/daily?from=${date}&to=${date}`) });
  const notes = useQuery({ queryKey: ['notes', 'unread'], queryFn: () => api<Note[]>('/v1/users/me/notes?limit=5') });
  const d = day.data?.days[0];
  const unread = notes.data?.filter((n) => n.ai_coach && !n.acknowledged_at) ?? [];

  const del = useMutation({ mutationFn: (id: string) => api(`/v1/users/me/meals/${id}`, { method: 'DELETE' }), onSuccess: () => qc.invalidateQueries() });
  const removeItem = useMutation({
    mutationFn: async ({ meal, itemId }: { meal: Meal; itemId: string }) => {
      const rest = meal.items.filter((i) => i.id !== itemId);
      if (!rest.length) return api(`/v1/users/me/meals/${meal.id}`, { method: 'DELETE' });
      return api(`/v1/users/me/meals/${meal.id}`, { method: 'PATCH', body: { items: rest.map((i) => ({ food_id: i.food.id, amount: i.entered.amount, ...(i.entered.portion_id ? { portion_id: i.entered.portion_id } : { unit: i.entered.unit }) })) } });
    },
    onSuccess: () => qc.invalidateQueries(),
  });
  const mark = useMutation({ mutationFn: (complete: boolean | null) => api(`/v1/users/me/days/${date}`, { method: 'PUT', body: { complete } }), onSuccess: () => qc.invalidateQueries({ queryKey: ['daily'] }) });

  const [weight, setWeight] = useState('');
  const logWeight = useMutation({
    mutationFn: () => api('/v1/users/me/body', { method: 'POST', idempotent: true, body: { measured_at: date === today ? new Date().toISOString() : rfc3339(me.timezone, date, '08:00'), tz: me.timezone, metric: 'weight_kg', value: Number(weight) } }),
    onSuccess: () => { setWeight(''); void qc.invalidateQueries(); },
  });

  const bySlot = SLOTS.map((s) => ({ slot: s, meals: (meals.data ?? []).filter((m) => m.slot === s) })).filter((g) => g.meals.length || ['breakfast', 'lunch', 'dinner', 'snack'].includes(g.slot));
  const intake = d?.intake ?? {};

  return (
    <div>
      <div className="row between" style={{ marginBottom: 12 }}>
        <button className="ghost small" onClick={() => nav(`/day/${addDays(date, -1)}`)} aria-label="Previous day"><Icon name="chevL" /></button>
        <h1 style={{ margin: 0, textAlign: 'center' }} className="grow">{date === today ? 'Today' : prettyDate(date)}</h1>
        <button className="ghost small" onClick={() => nav(date === addDays(today, -1) ? '/' : `/day/${addDays(date, 1)}`)} disabled={date >= today} aria-label="Next day"><Icon name="chevR" /></button>
      </div>

      {unread.length > 0 && (
        <Link to="/coach" className="card flat row" style={{ textDecoration: 'none', color: 'inherit', background: 'var(--accent-soft)', borderColor: 'var(--accent)' }}>
          <Icon name="spark" /> <span className="grow"><b>{unread.length} new note{unread.length > 1 ? 's' : ''} from your coach</b><br /><small>{unread[0]!.title ?? unread[0]!.body.slice(0, 80)}</small></span>
        </Link>
      )}

      <div className="tiles" style={{ marginBottom: 12 }}>
        <Tile label="Energy" v={intake.energy_kcal?.value} unit="kcal" target={d?.tdee_static_kcal} coverage={intake.energy_kcal?.coverage} />
        <Tile label="Protein" v={intake.protein_g?.value} unit="g" coverage={intake.protein_g?.coverage} />
        <Tile label="Carbs" v={intake.carb_g?.value} unit="g" coverage={intake.carb_g?.coverage} />
        <Tile label="Fat" v={intake.fat_g?.value} unit="g" coverage={intake.fat_g?.coverage} />
        <Tile label="Fiber" v={intake.fiber_g?.value} unit="g" digits={1} coverage={intake.fiber_g?.coverage} />
        <Tile label="Sodium" v={intake.sodium_mg?.value} unit="mg" coverage={intake.sodium_mg?.coverage} />
      </div>

      <button className="primary" style={{ width: '100%', marginBottom: 12 }} onClick={() => setSheet({})}>
        <Icon name="plus" /> Log food
      </button>

      {bySlot.map(({ slot, meals: ms }) => {
        const kcal = ms.reduce((a, m) => a + (m.totals.energy_kcal ?? 0), 0);
        return (
          <section className="card" key={slot}>
            <div className="row between">
              <h2 style={{ margin: 0 }}>{cap(slot)}</h2>
              <span className="row"><span className="num muted">{ms.length ? `${fmt(kcal)} kcal` : ''}</span>
                <button className="ghost small" onClick={() => setSheet({ slot })} aria-label={`Add to ${slot}`}><Icon name="plus" /></button></span>
            </div>
            {ms.map((m) => (
              <div key={m.id} style={{ marginTop: 6 }}>
                <div className="row between">
                  <small className="muted">{localTime(m.occurred_at, m.tz)}{m.tz !== me.timezone ? ` (${m.tz})` : ''}{m.source === 'agent' ? ' · logged by AI' : ''}{m.note ? ` · ${m.note}` : ''}</small>
                  <span>
                    <button className="ghost small" onClick={() => setSheet({ mealId: m.id })}>Add item</button>
                    <button className="ghost small danger" onClick={() => confirm('Delete this meal?') && del.mutate(m.id)} aria-label="Delete meal"><Icon name="trash" /></button>
                  </span>
                </div>
                <ul className="list">
                  {m.items.map((i) => (
                    <li key={i.id} className="row between" style={{ padding: '6px 0' }}>
                      <Link to={`/foods/${i.food.id}`} className="grow" style={{ color: 'inherit', textDecoration: 'none' }}>
                        {i.food.name}
                        <br />
                        <small>{fmt(i.entered.amount, 2)} {i.entered.portion_label ?? i.entered.unit}{i.mass_g != null && i.entered.unit !== 'g' ? ` · ${fmt(i.mass_g)} g` : ''}</small>
                      </Link>
                      <span className="num" style={{ textAlign: 'right' }}>{fmt(i.energy_kcal)} kcal<br /><small>P {fmt(i.protein_g, 1)}</small></span>
                      <button className="ghost small" onClick={() => removeItem.mutate({ meal: m, itemId: i.id })} aria-label="Remove item"><Icon name="x" /></button>
                    </li>
                  ))}
                </ul>
              </div>
            ))}
          </section>
        );
      })}

      <div className="grid2">
        <section className="card">
          <h2>Weight</h2>
          <form className="row" onSubmit={(e) => { e.preventDefault(); if (Number(weight) > 0) logWeight.mutate(); }}>
            <input className="grow" inputMode="decimal" placeholder={d?.weight_kg ? `${d.weight_kg} kg logged` : 'kg'} value={weight} onChange={(e) => setWeight(e.target.value.replace(',', '.'))} aria-label="Weight in kg" />
            <button className="primary" disabled={!Number(weight) || logWeight.isPending}>Save</button>
          </form>
          {logWeight.error && <p className="err">{(logWeight.error as Error).message}</p>}
          <p className="muted" style={{ marginTop: 6 }}>Trend {fmt(d?.weight_trend_kg, 2)} kg · <Link to="/body">history</Link></p>
        </section>
        <section className="card">
          <h2>Exercise</h2>
          <p className="num">{d?.exercise.sessions ? `${d.exercise.sessions} session(s), ${d.exercise.minutes} min, ${fmt(d.exercise.energy_kcal_net)} kcal net` : 'Nothing logged.'}</p>
          <Link className="btn" to={`/exercise?date=${date}`}><Icon name="plus" /> Log exercise</Link>
        </section>
      </div>

      <section className="card flat">
        <div className="row between">
          <span>
            Day status: <b>{d?.complete ? 'complete' : d?.logged ? 'partial' : 'not logged'}</b>
            <br /><small>Averages use complete days. {d?.bmr_kcal ? `BMR ${fmt(d.bmr_kcal)} · TDEE ${fmt(d.tdee_static_kcal)} kcal` : <Link to="/settings">Fill in your profile for BMR/TDEE</Link>}</small>
          </span>
          <span className="seg">
            <button className={d?.complete ? 'on' : ''} onClick={() => mark.mutate(true)}>Complete</button>
            <button className={d && !d.complete && d.logged ? 'on' : ''} onClick={() => mark.mutate(false)}>Partial</button>
            <button onClick={() => mark.mutate(null)} title="Use the automatic rule">Auto</button>
          </span>
        </div>
      </section>

      {sheet && <LogFoodSheet date={date} defaultSlot={sheet.slot} mealId={sheet.mealId} onClose={() => setSheet(null)} />}
    </div>
  );
}
