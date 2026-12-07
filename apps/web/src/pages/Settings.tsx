import { useEffect, useState } from "react";
import { api, get } from "../api";
import { useSession } from "../App";
import { ErrorLine, Section } from "../components/ui";
import { errorText, useLoad } from "../util";

const RESOURCES = ["profile", "goals", "meals", "exercise", "body", "notes", "foods", "stats"] as const;
const CLAUDE_DEFAULT: Record<string, "read" | "write"> = { profile: "read", goals: "read", meals: "read", exercise: "read", body: "read", stats: "read", notes: "write" };

export function SettingsPage() {
  const s = useSession();
  if (!s.isSelf) return <p className="banner">Switch back to your own account to change settings.</p>;
  return (
    <div className="stack">
      <h1>Settings</h1>
      <AccountSection />
      <ProfileSection />
      <GrantsSection />
      <TokensSection />
      <Section title="Export">
        <p className="small muted">Everything you own: meals, items, exercise, body, goals, notes, custom foods, grants.</p>
        <div className="row">
          <a className="button" href="/v1/export?format=json">
            JSON
          </a>
          <a className="button" href="/v1/export?format=csv">
            Meal items CSV
          </a>
        </div>
      </Section>
      <PasswordSection />
      <button onClick={() => s.logout()}>Sign out</button>
    </div>
  );
}

function AccountSection() {
  const s = useSession();
  const [name, setName] = useState(s.me.user.display_name);
  const [tz, setTz] = useState(s.me.user.timezone);
  const [error, setError] = useState<string | null>(null);
  const [ok, setOk] = useState(false);
  const zones = (Intl as unknown as { supportedValuesOf?: (k: string) => string[] }).supportedValuesOf?.("timeZone") ?? [tz];
  async function save(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    try {
      await api("PATCH", "/v1/users/me", { display_name: name, timezone: tz });
      await s.refresh();
      setOk(true);
    } catch (err) {
      setError(errorText(err));
    }
  }
  return (
    <Section title={`@${s.me.user.handle}`}>
      <form className="stack" onSubmit={save}>
        <label>
          Display name
          <input value={name} onChange={(e) => setName(e.target.value)} />
        </label>
        <label>
          Time zone (days are bucketed in this zone)
          <select value={tz} onChange={(e) => setTz(e.target.value)}>
            {zones.map((z) => (
              <option key={z}>{z}</option>
            ))}
          </select>
        </label>
        <button type="button" className="link" onClick={() => setTz(Intl.DateTimeFormat().resolvedOptions().timeZone)}>
          use this device's zone ({Intl.DateTimeFormat().resolvedOptions().timeZone})
        </button>
        <ErrorLine error={error} />
        {ok && <p className="ok small">Saved.</p>}
        <button className="primary">Save</button>
      </form>
    </Section>
  );
}

function ProfileSection() {
  const p = useLoad(() => get<any>("/v1/users/me/profile"), []);
  const [form, setForm] = useState({ sex_for_bmr: "", birth_date: "", height_cm: "", activity_level: "" });
  const [error, setError] = useState<string | null>(null);
  const [ok, setOk] = useState(false);
  useEffect(() => {
    if (p.data) setForm({ sex_for_bmr: p.data.sex_for_bmr ?? "", birth_date: p.data.birth_date ?? "", height_cm: p.data.height_cm?.toString() ?? "", activity_level: p.data.activity_level ?? "" });
  }, [p.data]);
  async function save(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    try {
      let h = form.height_cm.trim();
      const ftin = /^(\d)'\s*(\d{1,2})/.exec(h);
      const height = ftin ? (+ftin[1]! * 12 + +ftin[2]!) * 2.54 : h ? parseFloat(h) : null;
      await api("PUT", "/v1/users/me/profile", {
        sex_for_bmr: form.sex_for_bmr || null,
        birth_date: form.birth_date || null,
        height_cm: height ? Math.round(height * 10) / 10 : null,
        activity_level: form.activity_level || null,
      });
      setOk(true);
      p.reload();
    } catch (err) {
      setError(errorText(err));
    }
  }
  return (
    <Section title="Profile (for BMR / TDEE)">
      <form className="row wrap" onSubmit={save}>
        <label>
          Sex for BMR equation
          <select value={form.sex_for_bmr} onChange={(e) => setForm({ ...form, sex_for_bmr: e.target.value })}>
            <option value="">—</option>
            <option value="male">male</option>
            <option value="female">female</option>
          </select>
        </label>
        <label>
          Birth date
          <input type="date" value={form.birth_date} onChange={(e) => setForm({ ...form, birth_date: e.target.value })} />
        </label>
        <label>
          Height (cm, or 5'11")
          <input value={form.height_cm} onChange={(e) => setForm({ ...form, height_cm: e.target.value })} size={6} />
        </label>
        <label>
          Daily activity outside exercise
          <select value={form.activity_level} onChange={(e) => setForm({ ...form, activity_level: e.target.value })}>
            <option value="">—</option>
            <option value="sedentary">sedentary (desk, little walking)</option>
            <option value="light">light</option>
            <option value="moderate">moderate</option>
            <option value="active">active</option>
            <option value="very_active">very active (physical job)</option>
          </select>
        </label>
        <button className="primary">Save</button>
      </form>
      <ErrorLine error={error} />
      {ok && <p className="ok small">Saved.</p>}
    </Section>
  );
}

function GrantsSection() {
  const s = useSession();
  const grants = useLoad(() => get<{ grants: { grantee: { id: string; handle: string; kind: string }; resources: Record<string, string>; expires_at: string | null }[] }>("/v1/users/me/grants").then((r) => r.grants), []);
  const [handle, setHandle] = useState("");
  const [error, setError] = useState<string | null>(null);

  async function setLevel(grantee: string, current: Record<string, string>, r: string, level: string) {
    setError(null);
    try {
      const resources: Record<string, string | null> = { ...current, [r]: level || null };
      await api("PUT", `/v1/users/me/grants/@${grantee}`, { resources, expires_at: null });
      grants.reload();
    } catch (e) {
      setError(errorText(e));
    }
  }
  async function add(e: React.FormEvent) {
    e.preventDefault();
    const h = handle.replace(/^@/, "").trim();
    if (!h) return;
    try {
      await api("PUT", `/v1/users/me/grants/@${h}`, { resources: h === "claude" ? CLAUDE_DEFAULT : { stats: "read" }, expires_at: null });
      setHandle("");
      grants.reload();
    } catch (err) {
      setError(errorText(err));
    }
  }
  async function revoke(h: string) {
    if (!confirm(`Revoke all of @${h}'s access?`)) return;
    await api("DELETE", `/v1/users/me/grants/@${h}`).catch((e) => setError(errorText(e)));
    grants.reload();
  }
  void s;
  return (
    <Section title="Sharing">
      <p className="small muted">Who can read or write your data. Claude's default is read-only access plus writing notes; give it meals:write only if you want to dictate meals through it.</p>
      <div className="table-wrap">
        <table className="table grants">
          <thead>
            <tr>
              <th />
              {RESOURCES.map((r) => (
                <th key={r}>{r}</th>
              ))}
              <th />
            </tr>
          </thead>
          <tbody>
            {(grants.data ?? []).map((g) => (
              <tr key={g.grantee.id}>
                <td>
                  @{g.grantee.handle}
                  {g.grantee.kind === "agent" && <span className="chip ai">agent</span>}
                </td>
                {RESOURCES.map((r) => (
                  <td key={r}>
                    <select value={g.resources[r] ?? ""} onChange={(e) => setLevel(g.grantee.handle, g.resources, r, e.target.value)} aria-label={`${g.grantee.handle} ${r}`}>
                      <option value="">—</option>
                      <option value="read">read</option>
                      <option value="write">write</option>
                    </select>
                  </td>
                ))}
                <td>
                  <button className="ghost small" onClick={() => revoke(g.grantee.handle)}>
                    revoke
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <form className="row" onSubmit={add}>
        <input className="grow" placeholder="@handle to share with (e.g. @claude)" value={handle} onChange={(e) => setHandle(e.target.value)} />
        <button>Add</button>
      </form>
      <ErrorLine error={error} />
    </Section>
  );
}

function TokensSection() {
  const s = useSession();
  const tokens = useLoad(() => get<{ tokens: any[] }>("/v1/tokens").then((r) => r.tokens), []);
  const [name, setName] = useState("");
  const [scopes, setScopes] = useState<string[]>(["meals:read", "stats:read"]);
  const [forAgent, setForAgent] = useState("");
  const [secret, setSecret] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function create(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    try {
      const body: Record<string, unknown> = { name, scopes, expires_in_days: 90 };
      if (forAgent.trim()) body.user = forAgent.trim().startsWith("@") ? forAgent.trim() : `@${forAgent.trim()}`;
      const t = await api<{ secret: string }>("POST", "/v1/tokens", body);
      setSecret(t.secret);
      setName("");
      tokens.reload();
    } catch (err) {
      setError(errorText(err));
    }
  }
  async function revoke(id: string) {
    await api("DELETE", `/v1/tokens/${id}`).catch((e) => setError(errorText(e)));
    tokens.reload();
  }
  const soon = (d: string | null) => d && Date.parse(d) - Date.now() < 14 * 86400_000;
  return (
    <Section title="Access tokens">
      <ul className="list items">
        {(tokens.data ?? [])
          .filter((t) => !t.revoked_at)
          .map((t) => (
            <li key={t.id}>
              <div className="grow">
                {t.name}
                <small className="muted">
                  {" "}
                  · {t.scopes.join(" ")} · {t.expires_at ? `expires ${t.expires_at.slice(0, 10)}` : "no expiry"}
                  {t.last_used_at && ` · used ${t.last_used_at.slice(0, 10)}`}
                </small>
                {soon(t.expires_at) && <span className="chip warn">rotate soon</span>}
              </div>
              <button className="ghost small" onClick={() => revoke(t.id)}>
                revoke
              </button>
            </li>
          ))}
      </ul>
      <form className="stack" onSubmit={create}>
        <input placeholder="Token name (e.g. shortcut on phone)" value={name} onChange={(e) => setName(e.target.value)} required />
        <div className="scope-grid">
          {RESOURCES.flatMap((r) => [`${r}:read`, `${r}:write`]).map((sc) => (
            <label key={sc} className="inline small">
              <input type="checkbox" checked={scopes.includes(sc)} onChange={(e) => setScopes(e.target.checked ? [...scopes, sc] : scopes.filter((x) => x !== sc))} /> {sc}
            </label>
          ))}
        </div>
        {s.me.user.is_admin && <input placeholder="For agent user (admin): @claude — leave empty for yourself" value={forAgent} onChange={(e) => setForAgent(e.target.value)} />}
        <ErrorLine error={error} />
        <button className="primary">Create token (90 days)</button>
      </form>
      {secret && (
        <div className="secret">
          <p className="small">Copy it now; it won't be shown again:</p>
          <code>{secret}</code>
          <button onClick={() => navigator.clipboard.writeText(secret)}>Copy</button>
        </div>
      )}
    </Section>
  );
}

function PasswordSection() {
  const [cur, setCur] = useState("");
  const [next, setNext] = useState("");
  const [msg, setMsg] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  async function save(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    try {
      await api("PUT", "/v1/auth/password", { current_password: cur, new_password: next });
      setMsg("Password changed; other sessions were signed out.");
      setCur("");
      setNext("");
    } catch (err) {
      setError(errorText(err));
    }
  }
  return (
    <Section title="Password">
      <form className="row wrap" onSubmit={save}>
        <input type="password" autoComplete="current-password" placeholder="current" value={cur} onChange={(e) => setCur(e.target.value)} />
        <input type="password" autoComplete="new-password" placeholder="new (10+ chars)" value={next} onChange={(e) => setNext(e.target.value)} minLength={10} />
        <button>Change</button>
      </form>
      <ErrorLine error={error} />
      {msg && <p className="ok small">{msg}</p>}
    </Section>
  );
}
