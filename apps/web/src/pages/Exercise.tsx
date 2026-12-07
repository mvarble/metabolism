import { useState } from "react";
import { api, get, qs } from "../api";
import { useSession } from "../App";
import { ErrorLine, Section } from "../components/ui";
import { addDays, errorText, fmt, localIso, nowLocalTime, timeOf, todayIn, useDebounced, useLoad, weekday } from "../util";

interface ExType {
  id: string;
  code: string | null;
  major_heading: string | null;
  name: string;
  met: number | null;
  own: boolean;
}

export function ExercisePage() {
  const s = useSession();
  const today = todayIn(s.ownerTz);
  const [q, setQ] = useState("");
  const dq = useDebounced(q, 250);
  const [type, setType] = useState<ExType | null>(null);
  const [minutes, setMinutes] = useState("30");
  const [date, setDate] = useState(today);
  const [time, setTime] = useState(nowLocalTime(s.ownerTz));
  const [kcal, setKcal] = useState("");
  const [label, setLabel] = useState("");
  const [error, setError] = useState<string | null>(null);

  const types = useLoad(() => (dq.trim().length >= 2 ? get<{ items: ExType[] }>(`/v1/exercise-types${qs({ q: dq, limit: 12 })}`).then((r) => r.items) : Promise.resolve([])), [dq]);
  const weight = useLoad(
    () =>
      get<{ trend_kg_end: number | null; points: { weight_kg: number }[] }>(`/v1/users/${s.owner}/stats/weight`)
        .then((r) => r.trend_kg_end ?? r.points.at(-1)?.weight_kg ?? null)
        .catch(() => null),
    [s.owner],
  );
  const sessions = useLoad(() => get<{ sessions: any[] }>(`/v1/users/${s.owner}/exercise${qs({ from: addDays(today, -27), to: today })}`).then((r) => r.sessions.reverse()), [s.owner]);

  const mins = parseFloat(minutes);
  const previewKcal = type?.met && weight.data && mins > 0 ? type.met * weight.data * (mins / 60) : null;

  async function save(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    try {
      const body: Record<string, unknown> = { started_at: localIso(date, time, s.ownerTz), tz: s.ownerTz, duration_min: mins };
      if (type) body.exercise_type_id = type.id;
      if (label.trim()) body.label = label.trim();
      if (kcal.trim()) {
        body.energy_kcal = parseFloat(kcal);
        body.energy_method = "user";
      }
      await api("POST", `/v1/users/${s.owner}/exercise`, body);
      setKcal("");
      sessions.reload();
    } catch (err) {
      setError(errorText(err));
    }
  }

  async function remove(id: string) {
    await api("DELETE", `/v1/users/${s.owner}/exercise/${id}`).catch((e) => setError(errorText(e)));
    sessions.reload();
  }

  return (
    <div className="stack">
      <h1>Exercise</h1>
      <Section title="Log a session">
        <form className="stack" onSubmit={save}>
          {type ? (
            <div className="row">
              <div className="grow">
                <div>{type.name}</div>
                <small className="muted">
                  {type.major_heading} · MET {type.met ?? "–"} {type.code && `· Compendium ${type.code}`}
                </small>
              </div>
              <button type="button" className="ghost" onClick={() => setType(null)}>
                change
              </button>
            </div>
          ) : (
            <>
              <input placeholder="Search activities (e.g. running 6 mph, cycling, yoga)…" value={q} onChange={(e) => setQ(e.target.value)} />
              <ul className="list">
                {(types.data ?? []).map((t) => (
                  <li key={t.id} onClick={() => setType(t)}>
                    <div className="grow">
                      <div>{t.name}</div>
                      <small className="muted">{t.major_heading}</small>
                    </div>
                    <span className="chip">MET {t.met ?? "–"}</span>
                  </li>
                ))}
              </ul>
              <input placeholder="…or just a label (needs kcal below)" value={label} onChange={(e) => setLabel(e.target.value)} />
            </>
          )}
          <div className="row wrap">
            <label>
              Minutes
              <input value={minutes} onChange={(e) => setMinutes(e.target.value)} inputMode="decimal" size={5} />
            </label>
            <label>
              Date
              <input type="date" value={date} max={today} onChange={(e) => setDate(e.target.value)} />
            </label>
            <label>
              Start
              <input type="time" value={time} onChange={(e) => setTime(e.target.value)} />
            </label>
            <label>
              kcal (device)
              <input value={kcal} onChange={(e) => setKcal(e.target.value)} placeholder="optional" inputMode="decimal" size={6} />
            </label>
          </div>
          <p className="small muted">
            {kcal
              ? "Using the kcal you entered (treated as active energy)."
              : previewKcal != null
                ? `≈ ${fmt(previewKcal)} kcal gross (MET ${type!.met} × ${fmt(weight.data, 1)} kg × ${fmt(mins / 60, 2)} h); stats subtract 1 MET to avoid double counting.`
                : type && !weight.data
                  ? "Log a weight first (Body), or enter kcal."
                  : ""}
          </p>
          <ErrorLine error={error} />
          <button className="primary" disabled={!(type || (label.trim() && kcal))}>
            Save
          </button>
        </form>
      </Section>
      <Section title="Last 4 weeks">
        <ul className="list items">
          {(sessions.data ?? []).map((x) => (
            <li key={x.id}>
              <div className="grow">
                <div>{x.name}</div>
                <small className="muted">
                  {weekday(x.local_date)} {timeOf(x.started_at, x.tz)} · {Math.round(x.duration_s / 60)} min · {x.energy_method}
                  {x.body_mass_kg_used ? ` @ ${fmt(x.body_mass_kg_used, 1)} kg` : ""}
                </small>
              </div>
              <span className="num">{fmt(x.energy_kcal)}</span>
              <button className="ghost small" onClick={() => remove(x.id)} aria-label="Delete">
                ✕
              </button>
            </li>
          ))}
          {sessions.data?.length === 0 && <li className="muted">No sessions yet.</li>}
        </ul>
      </Section>
    </div>
  );
}
