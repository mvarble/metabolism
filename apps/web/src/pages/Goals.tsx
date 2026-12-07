import { useEffect, useState } from "react";
import { api, ApiError, get } from "../api";
import { useSession } from "../App";
import { ErrorLine, Section } from "../components/ui";
import { errorText, useLoad } from "../util";

interface GoalVersion {
  version: number;
  body: string | null;
  change_note: string | null;
  created_at: string | null;
  created_by: string | null;
}

/** Line diff (LCS) for comparing goal versions. */
export function lineDiff(a: string, b: string): { op: " " | "-" | "+"; line: string }[] {
  const x = a.split("\n");
  const y = b.split("\n");
  const n = x.length;
  const m = y.length;
  const dp = Array.from({ length: n + 1 }, () => new Array<number>(m + 1).fill(0));
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) dp[i]![j] = x[i] === y[j] ? dp[i + 1]![j + 1]! + 1 : Math.max(dp[i + 1]![j]!, dp[i]![j + 1]!);
  const out: { op: " " | "-" | "+"; line: string }[] = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (x[i] === y[j]) {
      out.push({ op: " ", line: x[i]! });
      i++;
      j++;
    } else if (dp[i + 1]![j]! >= dp[i]![j + 1]!) out.push({ op: "-", line: x[i++]! });
    else out.push({ op: "+", line: y[j++]! });
  }
  while (i < n) out.push({ op: "-", line: x[i++]! });
  while (j < m) out.push({ op: "+", line: y[j++]! });
  return out;
}

export function GoalsPage() {
  const s = useSession();
  const current = useLoad(() => get<GoalVersion>(`/v1/users/${s.owner}/goals`), [s.owner]);
  const history = useLoad(() => get<{ versions: GoalVersion[] }>(`/v1/users/${s.owner}/goals/versions?limit=100`).then((r) => r.versions), [s.owner]);
  const [body, setBody] = useState("");
  const [note, setNote] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [compare, setCompare] = useState<number | null>(null);

  useEffect(() => {
    if (current.data) setBody(current.data.body ?? "");
  }, [current.data]);

  async function save() {
    setError(null);
    try {
      await api("PUT", `/v1/users/${s.owner}/goals`, { body, change_note: note || undefined }, { "if-match": `"${current.data?.version ?? 0}"` });
      setNote("");
      current.reload();
      history.reload();
    } catch (e) {
      if (e instanceof ApiError && e.status === 409) setError("Someone changed the goals since you loaded them. Reload to see the new version (your text is still here).");
      else setError(errorText(e));
    }
  }

  const versions = history.data ?? [];
  const cmp = compare != null ? versions.find((v) => v.version === compare) : null;
  const prev = cmp ? versions.find((v) => v.version === cmp.version - 1) : null;
  const dirty = body !== (current.data?.body ?? "");

  return (
    <div className="stack">
      <h1>Goals</h1>
      <Section title={current.data?.version ? `Version ${current.data.version}` : "No goals yet"}>
        <p className="small muted">
          Plain text, in your own words. Claude reads this (as data) when it reviews your log. Each save makes a new version, so tips stay linked to what you were aiming for.
        </p>
        <textarea rows={10} value={body} onChange={(e) => setBody(e.target.value)} placeholder={"e.g.\nLose 4 kg by March (≈0.4 kg/week).\nProtein ≥ 140 g a day.\nFiber ≥ 30 g.\nNo eating after 21:30 on weekdays."} />
        <input placeholder="Why I changed it (optional)" value={note} onChange={(e) => setNote(e.target.value)} />
        <ErrorLine error={error ?? current.error} />
        <button className="primary" disabled={!dirty || !body.trim()} onClick={save}>
          Save as version {(current.data?.version ?? 0) + 1}
        </button>
      </Section>
      <Section title="History">
        <ul className="list items">
          {versions.map((v) => (
            <li key={v.version} onClick={() => setCompare(compare === v.version ? null : v.version)} className={compare === v.version ? "selected" : ""}>
              <div className="grow">
                v{v.version} · {v.created_at?.slice(0, 10)} by @{v.created_by}
                {v.change_note && <small className="muted"> — {v.change_note}</small>}
              </div>
            </li>
          ))}
        </ul>
        {cmp && (
          <pre className="diff">
            {lineDiff(prev?.body ?? "", cmp.body ?? "").map((d, i) => (
              <div key={i} className={d.op === "+" ? "add" : d.op === "-" ? "del" : ""}>
                {d.op} {d.line}
              </div>
            ))}
          </pre>
        )}
      </Section>
    </div>
  );
}
