import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { api, type Note } from '../api';
import { useMe } from '../App';
import { addDays, todayIn } from '../util';

interface AuditRow { id: number; at: string; action: string; target: string | null; actor: string | null; actor_kind: string | null; token_name: string | null }

export function CoachPage() {
  const me = useMe();
  const qc = useQueryClient();
  const [kind, setKind] = useState<string>('');
  const notes = useQuery({ queryKey: ['notes', kind], queryFn: () => api<Note[]>(`/v1/users/me/notes?limit=200${kind ? `&kind=${kind}` : ''}`) });
  const since = addDays(todayIn(me.timezone), -7);
  const audit = useQuery({ queryKey: ['audit-agents'], queryFn: () => api<AuditRow[]>(`/v1/users/me/audit?since=${since}&limit=500`) });
  const patch = useMutation({ mutationFn: ({ id, body }: { id: string; body: unknown }) => api(`/v1/users/me/notes/${id}`, { method: 'PATCH', body }), onSuccess: () => qc.invalidateQueries({ queryKey: ['notes'] }) });
  const [journal, setJournal] = useState('');
  const write = useMutation({ mutationFn: () => api('/v1/users/me/notes', { method: 'POST', body: { kind: 'journal', body: journal } }), onSuccess: () => { setJournal(''); void qc.invalidateQueries({ queryKey: ['notes'] }); } });
  const agentRows = (audit.data ?? []).filter((a) => a.actor_kind === 'agent');
  const reads = agentRows.filter((a) => a.action === 'read');
  const writes = agentRows.filter((a) => a.action !== 'read');
  return (
    <div>
      <h1>Coach</h1>
      <p className="muted">Notes from your AI coach (and your own journal). Rate tips so the coach learns what helps; ratings are included in what it reads next time.</p>
      <div className="chips" style={{ marginBottom: 10 }}>
        {['', 'tip', 'observation', 'question', 'journal'].map((k) => <button key={k} className={`chip ${kind === k ? 'on' : ''}`} onClick={() => setKind(k)}>{k || 'all'}</button>)}
      </div>
      <form className="card flat row" onSubmit={(e) => { e.preventDefault(); if (journal.trim()) write.mutate(); }}>
        <input className="grow" placeholder="Add a journal note (how you felt, context for the coach)…" value={journal} onChange={(e) => setJournal(e.target.value)} aria-label="Journal note" />
        <button className="primary" disabled={!journal.trim()}>Add</button>
      </form>
      {notes.data?.length === 0 && <p className="muted">No notes yet. Connect Claude under Settings → AI coach.</p>}
      {notes.data?.map((n) => (
        <article className="card" key={n.id} style={n.ai_coach && !n.acknowledged_at ? { borderColor: 'var(--accent)' } : undefined}>
          <div className="row between">
            <span className="row">
              {n.ai_coach ? <span className="badge ai">AI coach</span> : <span className="badge">@{n.author_handle}</span>}
              <span className="badge">{n.kind}</span>
              {n.goal_version && <span className="badge">goal v{n.goal_version}</span>}
            </span>
            <small className="muted">{new Date(n.created_at).toLocaleString()}</small>
          </div>
          {n.title && <h3 style={{ marginTop: 8 }}>{n.title}</h3>}
          <div className="md" style={{ marginTop: 6 }}>{n.body}</div>
          {n.period_start && <small className="muted">About {n.period_start} → {n.period_end}</small>}
          {n.ai_coach && (
            <div className="row" style={{ marginTop: 8 }}>
              <button className={`small ${n.feedback === 1 ? 'primary' : ''}`} onClick={() => patch.mutate({ id: n.id, body: { feedback: n.feedback === 1 ? null : 1, acknowledged: true } })} aria-pressed={n.feedback === 1}>👍 Helpful</button>
              <button className={`small ${n.feedback === -1 ? 'primary' : ''}`} onClick={() => patch.mutate({ id: n.id, body: { feedback: n.feedback === -1 ? null : -1, acknowledged: true } })} aria-pressed={n.feedback === -1}>👎 Not helpful</button>
              {!n.acknowledged_at && <button className="small ghost" onClick={() => patch.mutate({ id: n.id, body: { acknowledged: true } })}>Mark read</button>}
            </div>
          )}
        </article>
      ))}
      <div className="card">
        <h2>What AI agents did this week</h2>
        <p className="muted" style={{ fontSize: 13 }}>{reads.length} read events (sampled hourly per endpoint), {writes.length} writes.</p>
        <div className="scroll-x">
          <table>
            <thead><tr><th>when</th><th>agent</th><th>action</th><th>via</th></tr></thead>
            <tbody>
              {agentRows.slice(0, 100).map((a) => (
                <tr key={a.id}><td>{new Date(a.at).toLocaleString()}</td><td>@{a.actor}</td><td>{a.action}{a.target && a.action === 'read' ? ` ${a.target}` : ''}</td><td><small>{a.token_name ?? ''}</small></td></tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}
