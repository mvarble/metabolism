import { useState } from "react";
import { api, get, qs, type Note } from "../api";
import { useSession } from "../App";
import { ErrorLine, Section } from "../components/ui";
import { errorText, useLoad } from "../util";

/** UUIDs in audit targets are noise to a person; keep the first block. */
function shortTarget(t: string | null): string {
  return (t ?? "").replace(/\b([0-9a-f]{8})-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, "$1…");
}

export function CoachPage() {
  const s = useSession();
  const [kind, setKind] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [draft, setDraft] = useState("");
  const notes = useLoad(() => get<{ notes: Note[] }>(`/v1/users/${s.owner}/notes${qs({ kind, limit: 100 })}`).then((r) => r.notes), [s.owner, kind]);
  const audit = useLoad(() => (s.isSelf ? get<{ events: any[] }>(`/v1/users/me/audit?limit=50`).then((r) => r.events) : Promise.resolve([])), [s.owner]);

  async function feedback(n: Note, value: -1 | 1) {
    setError(null);
    try {
      await api("PATCH", `/v1/users/me/notes/${n.id}`, { feedback: n.feedback === value ? null : value, acknowledged: true });
      notes.reload();
    } catch (e) {
      setError(errorText(e));
    }
  }

  async function journal(e: React.FormEvent) {
    e.preventDefault();
    if (!draft.trim()) return;
    try {
      await api("POST", `/v1/users/${s.owner}/notes`, { kind: "journal", body: draft });
      setDraft("");
      notes.reload();
    } catch (err) {
      setError(errorText(err));
    }
  }

  return (
    <div className="stack">
      <div className="row">
        <h1 className="grow">Coach</h1>
        <select value={kind} onChange={(e) => setKind(e.target.value)} aria-label="Filter">
          <option value="">all notes</option>
          <option value="tip">tips</option>
          <option value="observation">observations</option>
          <option value="question">questions</option>
          <option value="journal">journal</option>
        </select>
      </div>
      <ErrorLine error={error ?? notes.error} />
      {s.isSelf && (
        <form className="row" onSubmit={journal}>
          <input className="grow" placeholder="Journal note (context for the coach: travel, illness, a bad night…)" value={draft} onChange={(e) => setDraft(e.target.value)} />
          <button>Add</button>
        </form>
      )}
      {(notes.data ?? []).map((n) => (
        <article key={n.id} className={`card note ${n.author_kind === "agent" ? "ai" : ""}`}>
          <div className="row small">
            {n.author_kind === "agent" && <span className="chip ai">AI coach</span>}
            <span className="chip">{n.kind}</span>
            <span className="muted">
              @{n.author} · {new Date(n.created_at).toLocaleString()}
              {n.goal_version && ` · goals v${n.goal_version}`}
              {n.period_start && ` · ${n.period_start} → ${n.period_end ?? ""}`}
            </span>
          </div>
          {n.title && <h3>{n.title}</h3>}
          <p className="pre">{n.body}</p>
          {s.isSelf && n.author_kind === "agent" && (
            <div className="row">
              <button className={n.feedback === 1 ? "active" : ""} onClick={() => feedback(n, 1)} aria-label="Helpful">
                👍
              </button>
              <button className={n.feedback === -1 ? "active" : ""} onClick={() => feedback(n, -1)} aria-label="Not helpful">
                👎
              </button>
              {n.acknowledged_at && <small className="muted">seen</small>}
            </div>
          )}
        </article>
      ))}
      {notes.data?.length === 0 && <p className="muted">No notes yet. Once Claude has access (Settings → Sharing), its tips will appear here.</p>}
      {s.isSelf && (
        <Section title="What others read and wrote">
          <ul className="list items">
            {(audit.data ?? []).map((e) => (
              <li key={e.id}>
                <div className="grow">
                  <b>@{e.actor ?? "?"}</b> {e.action} <span className="muted">{shortTarget(e.target)}</span>
                </div>
                <small className="muted">{new Date(e.at).toLocaleString()}</small>
              </li>
            ))}
            {audit.data?.length === 0 && <li className="muted">Nothing yet.</li>}
          </ul>
        </Section>
      )}
    </div>
  );
}
