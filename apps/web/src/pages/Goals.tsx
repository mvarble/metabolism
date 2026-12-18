import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { api, ApiError } from '../api';
import { lineDiff } from '../util';

interface GoalVersion { version: number; body: string | null; change_note: string | null; created_at: string | null }

export function GoalsPage() {
  const qc = useQueryClient();
  const cur = useQuery({ queryKey: ['goal'], queryFn: () => api<GoalVersion>('/v1/users/me/goals') });
  const hist = useQuery({ queryKey: ['goal-history'], queryFn: () => api<GoalVersion[]>('/v1/users/me/goals/versions?limit=100') });
  const [body, setBody] = useState('');
  const [note, setNote] = useState('');
  const [base, setBase] = useState(0);
  const [compare, setCompare] = useState<number | null>(null);
  useEffect(() => {
    if (cur.data) {
      setBody(cur.data.body ?? '');
      setBase(cur.data.version);
    }
  }, [cur.data]);
  const save = useMutation({
    mutationFn: () => api<GoalVersion>('/v1/users/me/goals', { method: 'PUT', body: { body, change_note: note || null }, headers: { 'if-match': `"${base}"` } }),
    onSuccess: () => { setNote(''); void qc.invalidateQueries({ queryKey: ['goal'] }); void qc.invalidateQueries({ queryKey: ['goal-history'] }); },
  });
  const err = save.error as ApiError | null;
  const versions = hist.data ?? [];
  const cmp = compare != null ? versions.find((v) => v.version === compare) : null;
  const prev = cmp ? versions.find((v) => v.version === cmp.version - 1) : null;
  const dirty = body !== (cur.data?.body ?? '');
  return (
    <div>
      <h1>Goals</h1>
      <p className="muted">Write your goals in your own words (markdown is fine). Your coach reads the current version and cites its number in tips. Every save keeps the old version.</p>
      <div className="card">
        <label className="f" htmlFor="g">Current goals {base ? `(version ${base})` : ''}</label>
        <textarea id="g" value={body} onChange={(e) => setBody(e.target.value)} placeholder={'e.g.\n- Lose about 0.25 kg per week\n- Protein ≥ 140 g a day\n- Fiber ≥ 30 g, mostly from beans and vegetables\n- No eating after 21:00 on weekdays'} rows={10} />
        <label className="f" htmlFor="cn">Why I changed it (optional)</label>
        <input id="cn" value={note} onChange={(e) => setNote(e.target.value)} />
        {err?.status === 409 && (
          <p className="err">Someone (maybe your coach or another device) saved a newer version. <button className="small" onClick={() => { void cur.refetch(); save.reset(); }}>Load the latest</button> (your text is kept below; copy it first).</p>
        )}
        {err && err.status !== 409 && <p className="err">{err.message}</p>}
        <button className="primary" style={{ marginTop: 10 }} disabled={!body.trim() || !dirty || save.isPending} onClick={() => save.mutate()}>Save as version {base + 1}</button>
      </div>
      <div className="card">
        <h2>History</h2>
        {versions.length === 0 && <p className="muted">No versions yet.</p>}
        <ul className="list">
          {versions.map((v) => (
            <li key={v.version}>
              <button className="item" onClick={() => setCompare(compare === v.version ? null : v.version)}>
                <span className="grow"><b>v{v.version}</b> · {v.created_at ? new Date(v.created_at).toLocaleString() : ''}{v.change_note && <><br /><small>{v.change_note}</small></>}</span>
                <small>{compare === v.version ? 'hide' : 'diff'}</small>
              </button>
              {compare === v.version && cmp && (
                <div className="card flat diff" style={{ fontFamily: 'var(--mono)', fontSize: 13, marginTop: 6 }}>
                  {lineDiff(prev?.body ?? '', cmp.body ?? '').map((l, i) => {
                    const Tag = l.op === '-' ? 'del' : l.op === '+' ? 'ins' : 'div';
                    return <Tag key={i}>{l.op === ' ' ? '  ' : `${l.op} `}{l.text || ' '}</Tag>;
                  })}
                </div>
              )}
            </li>
          ))}
        </ul>
      </div>
    </div>
  );
}
