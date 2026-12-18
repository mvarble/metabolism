import { exerciseKcal } from '@metabolism/nutrition';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { useSearchParams } from 'react-router';
import { api, ApiError } from '../api';
import { useMe } from '../App';
import { Icon } from '../components/Icon';
import { addDays, fmt, localTime, prettyDate, rfc3339, todayIn } from '../util';

interface EType { id: string; code: string | null; major_heading: string | null; name: string; met: number | null; owner_id: string | null }
interface ELog { id: string; started_at: string; local_date: string; tz: string; duration_s: number; type_name: string | null; label: string | null; met_used: number | null; body_mass_kg_used: number | null; energy_kcal: number | null; energy_method: string; distance_m: number | null; source: string }

export function ExercisePage() {
  const me = useMe();
  const qc = useQueryClient();
  const [sp] = useSearchParams();
  const today = todayIn(me.timezone);
  const [date, setDate] = useState(sp.get('date') ?? today);
  const [time, setTime] = useState(() => new Intl.DateTimeFormat('en-GB', { timeZone: me.timezone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(new Date()));
  const [q, setQ] = useState('');
  const [dq, setDq] = useState('');
  useEffect(() => { const t = setTimeout(() => setDq(q), 250); return () => clearTimeout(t); }, [q]);
  const [type, setType] = useState<EType | null>(null);
  const [minutes, setMinutes] = useState('30');
  const [device, setDevice] = useState('');
  const [distance, setDistance] = useState('');
  const types = useQuery({ queryKey: ['etypes', dq], queryFn: () => api<EType[]>(`/v1/exercise-types?q=${encodeURIComponent(dq)}&limit=20`), enabled: dq.length >= 2 });
  const weight = useQuery({ queryKey: ['weight-latest'], queryFn: () => api<{ value: number; local_date: string }[]>(`/v1/users/me/body?metric=weight_kg&from=${addDays(today, -365)}`) });
  const profile = useQuery({ queryKey: ['profile'], queryFn: () => api<{ default_weight_kg: number | null }>('/v1/users/me/profile') });
  const log = useQuery({ queryKey: ['exercise', 'recent'], queryFn: () => api<ELog[]>(`/v1/users/me/exercise?from=${addDays(today, -30)}&to=${today}`) });
  const mass = weight.data?.at(-1)?.value ?? profile.data?.default_weight_kg ?? null;
  const dur = Number(minutes) * 60;
  const preview = type?.met && mass && dur > 0 ? exerciseKcal(type.met, mass, dur) : null;

  const save = useMutation({
    mutationFn: () => api('/v1/users/me/exercise', {
      method: 'POST', idempotent: true,
      body: {
        started_at: rfc3339(me.timezone, date, time), tz: me.timezone, duration_s: dur,
        ...(type ? { exercise_type_id: type.id } : { label: q }),
        ...(device ? { energy_kcal: Number(device), energy_method: 'device' } : {}),
        ...(distance ? { distance_m: Number(distance) * 1000 } : {}),
      },
    }),
    onSuccess: () => { setType(null); setQ(''); setDevice(''); setDistance(''); void qc.invalidateQueries(); },
  });
  const del = useMutation({ mutationFn: (id: string) => api(`/v1/users/me/exercise/${id}`, { method: 'DELETE' }), onSuccess: () => qc.invalidateQueries() });
  const err = save.error as ApiError | null;

  return (
    <div>
      <h1>Exercise</h1>
      <div className="card">
        <label className="f" htmlFor="eq">Activity (2024 Compendium of Physical Activities)</label>
        {type ? (
          <div className="row between card flat" style={{ margin: 0 }}>
            <span className="grow">{type.name}<br /><small>{type.major_heading} · MET {type.met ?? '?'}{type.code ? ` · code ${type.code}` : ''}</small></span>
            <button className="ghost small" onClick={() => setType(null)}>Change</button>
          </div>
        ) : (
          <>
            <input id="eq" type="search" value={q} onChange={(e) => setQ(e.target.value)} placeholder="running 6 mph, cycling, yoga…" />
            <ul className="list">
              {types.data?.map((t) => (
                <li key={t.id} style={{ padding: 0 }}>
                  <button className="item" onClick={() => setType(t)}><span className="grow">{t.name}<br /><small>{t.major_heading}{t.owner_id ? ' · yours' : ''}</small></span><small>MET {t.met ?? '?'}</small></button>
                </li>
              ))}
              {dq.length >= 2 && types.data?.length === 0 && <li className="muted">No match. You can still log it as free text with a device kcal value.</li>}
            </ul>
          </>
        )}
        <div className="grid2">
          <div><label className="f" htmlFor="ed">Date</label><input id="ed" type="date" value={date} max={today} onChange={(e) => setDate(e.target.value)} /></div>
          <div><label className="f" htmlFor="et">Start time</label><input id="et" type="time" value={time} onChange={(e) => setTime(e.target.value)} /></div>
          <div><label className="f" htmlFor="em">Minutes</label><input id="em" inputMode="numeric" value={minutes} onChange={(e) => setMinutes(e.target.value)} /></div>
          <div><label className="f" htmlFor="ek">Device kcal (optional, active energy)</label><input id="ek" inputMode="numeric" value={device} onChange={(e) => setDevice(e.target.value)} /></div>
          <div><label className="f" htmlFor="ex">Distance km (optional)</label><input id="ex" inputMode="decimal" value={distance} onChange={(e) => setDistance(e.target.value)} /></div>
        </div>
        <p style={{ marginTop: 10 }}>
          {device ? <>Using device value: <b>{fmt(Number(device))} kcal</b></> : preview != null ? <>≈ <b>{fmt(preview)} kcal</b> <small className="muted">(MET {type?.met} × {fmt(mass, 1)} kg × {fmt(dur / 3600, 2)} h; gross)</small></> : !mass ? <span className="muted">Log a weight (or set a default in Settings) to compute kcal from METs.</span> : null}
        </p>
        {err && <p className="err">{err.message}</p>}
        <button className="primary" disabled={(!type && !(q && device)) || !(dur > 0) || save.isPending} onClick={() => save.mutate()}><Icon name="plus" /> Log exercise</button>
      </div>
      <div className="card">
        <h2>Last 30 days</h2>
        {log.data?.length === 0 && <p className="muted">Nothing logged yet.</p>}
        <ul className="list">
          {[...(log.data ?? [])].reverse().map((e) => (
            <li key={e.id} className="row between">
              <span className="grow">{e.type_name ?? e.label}<br /><small>{prettyDate(e.local_date)} {localTime(e.started_at, e.tz)} · {Math.round(e.duration_s / 60)} min{e.distance_m ? ` · ${fmt(e.distance_m / 1000, 2)} km` : ''} · {e.energy_method.replace('_', ' ')}{e.source === 'healthkit' ? ' · Apple Health' : ''}</small></span>
              <span className="num">{fmt(e.energy_kcal)} kcal</span>
              <button className="ghost small" onClick={() => confirm('Delete?') && del.mutate(e.id)} aria-label="Delete"><Icon name="trash" /></button>
            </li>
          ))}
        </ul>
      </div>
    </div>
  );
}
