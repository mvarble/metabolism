import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { api, ApiError, setCsrf } from '../api';
import { useMe } from '../App';

const RESOURCES = ['profile', 'goals', 'meals', 'exercise', 'body', 'notes', 'foods', 'stats'] as const;
const AGENT_SCOPES = ['profile:read', 'goals:read', 'meals:read', 'exercise:read', 'body:read', 'stats:read', 'notes:write', 'foods:read'];

interface Profile { sex_for_bmr: string | null; birth_date: string | null; height_cm: number | null; activity_level: string | null; default_weight_kg: number | null }
interface Token { id: string; name: string; scopes: string[]; oauth_client: string | null; expires_at: string | null; last_used_at: string | null; created_at: string; acting_as: string }
interface Grant { grantee: { id: string; handle: string; display_name: string; kind: string }; resources: Record<string, string>; expires_at: string | null }

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return <section className="card"><h2>{title}</h2>{children}</section>;
}

function ProfileForm() {
  const me = useMe();
  const qc = useQueryClient();
  const p = useQuery({ queryKey: ['profile'], queryFn: () => api<Profile>('/v1/users/me/profile') });
  const [f, setF] = useState<Profile | null>(null);
  const [name, setName] = useState(me.display_name);
  const [tz, setTz] = useState(me.timezone);
  useEffect(() => { if (p.data && !f) setF(p.data); }, [p.data, f]);
  const save = useMutation({
    mutationFn: async () => {
      await api('/v1/users/me', { method: 'PATCH', body: { display_name: name, timezone: tz } });
      await api('/v1/users/me/profile', { method: 'PUT', body: { ...f, height_cm: f?.height_cm ? Number(f.height_cm) : null, default_weight_kg: f?.default_weight_kg ? Number(f.default_weight_kg) : null, birth_date: f?.birth_date || null, sex_for_bmr: f?.sex_for_bmr || null, activity_level: f?.activity_level || null } });
    },
    onSuccess: () => qc.invalidateQueries(),
  });
  if (!f) return null;
  const set = (k: keyof Profile, v: string) => setF({ ...f, [k]: v as never });
  const zones = (Intl as unknown as { supportedValuesOf?: (k: string) => string[] }).supportedValuesOf?.('timeZone') ?? [tz];
  return (
    <Section title="Profile">
      <p className="muted" style={{ fontSize: 13 }}>Used for BMR (Mifflin–St Jeor), TDEE and exercise kcal. Leave blank what you'd rather not share; those numbers will just be unavailable.</p>
      <div className="grid2">
        <div><label className="f" htmlFor="dn">Display name</label><input id="dn" value={name} onChange={(e) => setName(e.target.value)} /></div>
        <div><label className="f" htmlFor="tz">Time zone</label><select id="tz" value={tz} onChange={(e) => setTz(e.target.value)}>{zones.map((z) => <option key={z}>{z}</option>)}</select></div>
        <div><label className="f" htmlFor="sx">Sex (for BMR equation)</label><select id="sx" value={f.sex_for_bmr ?? ''} onChange={(e) => set('sex_for_bmr', e.target.value)}><option value="">–</option><option value="male">male</option><option value="female">female</option></select></div>
        <div><label className="f" htmlFor="bd">Birth date</label><input id="bd" type="date" value={f.birth_date ?? ''} onChange={(e) => set('birth_date', e.target.value)} /></div>
        <div><label className="f" htmlFor="hc">Height (cm)</label><input id="hc" inputMode="decimal" value={f.height_cm ?? ''} onChange={(e) => set('height_cm', e.target.value)} /></div>
        <div><label className="f" htmlFor="al">Activity level</label><select id="al" value={f.activity_level ?? ''} onChange={(e) => set('activity_level', e.target.value)}><option value="">–</option>{['sedentary', 'light', 'moderate', 'active', 'very_active'].map((a) => <option key={a} value={a}>{a.replace('_', ' ')}</option>)}</select></div>
        <div><label className="f" htmlFor="dw">Default weight (kg, if you don't weigh in)</label><input id="dw" inputMode="decimal" value={f.default_weight_kg ?? ''} onChange={(e) => set('default_weight_kg', e.target.value)} /></div>
      </div>
      {save.error && <p className="err">{(save.error as Error).message}</p>}
      <button className="primary" style={{ marginTop: 12 }} onClick={() => save.mutate()} disabled={save.isPending}>{save.isSuccess ? 'Saved' : 'Save profile'}</button>
    </Section>
  );
}

function CoachSetup() {
  const me = useMe();
  const qc = useQueryClient();
  const origin = window.location.origin;
  const [secret, setSecret] = useState<string | null>(null);
  const mint = useMutation({
    mutationFn: () => api<{ token: string }>('/v1/tokens', { method: 'POST', body: { name: 'Claude (scheduled task)', user: '@claude', scopes: AGENT_SCOPES, expires_in_days: 90 } }),
    onSuccess: (r) => { setSecret(r.token); void qc.invalidateQueries({ queryKey: ['tokens'] }); },
  });
  return (
    <Section title="AI coach (Claude)">
      <p style={{ fontSize: 14 }}>
        <b>Option A, custom connector (recommended):</b> in Claude, add a custom connector with this URL. You'll be asked to sign in here and approve access{me.is_admin ? '; choose "@claude" so notes are badged and access is limited to what you grant @claude below' : ''}.
      </p>
      <p><code style={{ userSelect: 'all', fontSize: 13 }}>{origin}/mcp</code></p>
      <p style={{ fontSize: 14 }}>
        <b>Option B, token:</b> for a scheduled Claude task or script, create a token acting as @claude (read access + notes, 90-day expiry) and call the API or MCP with <code>Authorization: Bearer …</code>. Ask it to run the <code>weekly_review</code> prompt.
      </p>
      {me.is_admin && <button onClick={() => mint.mutate()} disabled={mint.isPending}>Create @claude token</button>}
      {mint.error && <p className="err">{(mint.error as Error).message}</p>}
      {secret && <p className="card flat" style={{ marginTop: 8 }}>Copy now (shown once):<br /><code style={{ userSelect: 'all', wordBreak: 'break-all' }}>{secret}</code></p>}
    </Section>
  );
}

function Tokens() {
  const qc = useQueryClient();
  const t = useQuery({ queryKey: ['tokens'], queryFn: () => api<Token[]>('/v1/tokens') });
  const [name, setName] = useState('');
  const [secret, setSecret] = useState<string | null>(null);
  const create = useMutation({ mutationFn: () => api<{ token: string }>('/v1/tokens', { method: 'POST', body: { name } }), onSuccess: (r) => { setSecret(r.token); setName(''); void qc.invalidateQueries({ queryKey: ['tokens'] }); } });
  const revoke = useMutation({ mutationFn: (id: string) => api(`/v1/tokens/${id}`, { method: 'DELETE' }), onSuccess: () => qc.invalidateQueries({ queryKey: ['tokens'] }) });
  const soon = (d: string | null) => d && Date.parse(d) - Date.now() < 14 * 86400_000;
  return (
    <Section title="Access tokens">
      <div className="scroll-x">
        <table>
          <thead><tr><th>name</th><th>acts as</th><th>scopes</th><th>expires</th><th>last used</th><th></th></tr></thead>
          <tbody>
            {t.data?.map((k) => (
              <tr key={k.id}>
                <td>{k.name}</td>
                <td>@{k.acting_as}</td>
                <td style={{ whiteSpace: 'normal', maxWidth: 240 }}><small>{k.scopes.length > 6 ? `${k.scopes.length} scopes` : k.scopes.join(', ')}</small></td>
                <td className={soon(k.expires_at) ? 'err' : undefined}>{k.expires_at ? new Date(k.expires_at).toLocaleDateString() : 'never'}{soon(k.expires_at) && !k.oauth_client ? ' · rotate soon' : ''}</td>
                <td>{k.last_used_at ? new Date(k.last_used_at).toLocaleDateString() : '–'}</td>
                <td><button className="small danger" onClick={() => confirm(`Revoke "${k.name}"?`) && revoke.mutate(k.id)}>Revoke</button></td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <form className="row" style={{ marginTop: 10 }} onSubmit={(e) => { e.preventDefault(); if (name) create.mutate(); }}>
        <input className="grow" placeholder="New personal token name (full access to your data)" value={name} onChange={(e) => setName(e.target.value)} aria-label="Token name" />
        <button disabled={!name}>Create</button>
      </form>
      {secret && <p className="card flat" style={{ marginTop: 8 }}>Copy now (shown once):<br /><code style={{ userSelect: 'all', wordBreak: 'break-all' }}>{secret}</code></p>}
    </Section>
  );
}

function Grants() {
  const qc = useQueryClient();
  const g = useQuery({ queryKey: ['grants'], queryFn: () => api<Grant[]>('/v1/users/me/grants') });
  const users = useQuery({ queryKey: ['users'], queryFn: () => api<{ id: string; handle: string; display_name: string; kind: string }[]>('/v1/users') });
  const me = useMe();
  const [add, setAdd] = useState('');
  const put = useMutation({
    mutationFn: ({ grantee, resources }: { grantee: string; resources: Record<string, string | null> }) => api(`/v1/users/me/grants/@${grantee}`, { method: 'PUT', body: { resources } }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['grants'] }),
  });
  const others = (users.data ?? []).filter((u) => u.id !== me.id && !g.data?.some((x) => x.grantee.id === u.id));
  return (
    <Section title="Who can see my data">
      <p className="muted" style={{ fontSize: 13 }}>Write includes read. Stats only include what the person can read.</p>
      <div className="scroll-x">
        <table>
          <thead><tr><th>grantee</th>{RESOURCES.map((r) => <th key={r}>{r}</th>)}</tr></thead>
          <tbody>
            {g.data?.map((row) => (
              <tr key={row.grantee.id}>
                <td>@{row.grantee.handle}{row.grantee.kind === 'agent' && <> <span className="badge ai">AI</span></>}</td>
                {RESOURCES.map((r) => (
                  <td key={r}>
                    <select style={{ minHeight: 30, padding: '2px 4px', width: 'auto' }} value={row.resources[r] ?? ''} aria-label={`${row.grantee.handle} ${r}`}
                      onChange={(e) => put.mutate({ grantee: row.grantee.handle, resources: { ...row.resources, [r]: e.target.value || null } })}>
                      <option value="">–</option><option value="read">read</option>{r !== 'stats' && <option value="write">write</option>}
                    </select>
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {others.length > 0 && (
        <form className="row" style={{ marginTop: 10 }} onSubmit={(e) => { e.preventDefault(); if (add) put.mutate({ grantee: add, resources: { stats: 'read', meals: 'read' } }); setAdd(''); }}>
          <select className="grow" value={add} onChange={(e) => setAdd(e.target.value)} aria-label="Add grantee"><option value="">Give someone access…</option>{others.map((u) => <option key={u.id} value={u.handle}>@{u.handle} ({u.display_name})</option>)}</select>
          <button disabled={!add}>Add</button>
        </form>
      )}
      {put.error && <p className="err">{(put.error as Error).message}</p>}
    </Section>
  );
}

function Account() {
  const me = useMe();
  const qc = useQueryClient();
  const [cur, setCur] = useState('');
  const [next, setNext] = useState('');
  const pw = useMutation({ mutationFn: () => api('/v1/users/me/password', { method: 'PUT', body: { current_password: cur, new_password: next } }), onSuccess: () => { setCur(''); setNext(''); } });
  const [theme, setTheme] = useState(() => { try { return localStorage.getItem('theme') ?? ''; } catch { return ''; } });
  useEffect(() => {
    if (theme) document.documentElement.setAttribute('data-theme', theme);
    else document.documentElement.removeAttribute('data-theme');
    try { if (theme) localStorage.setItem('theme', theme); else localStorage.removeItem('theme'); } catch { /* ignore */ }
  }, [theme]);
  const logout = async () => { await api('/v1/auth/logout', { method: 'POST' }); setCsrf(null); await qc.invalidateQueries(); window.location.href = '/'; };
  const [newUser, setNewUser] = useState({ handle: '', display_name: '', password: '', kind: 'human' });
  const mkUser = useMutation({ mutationFn: () => api('/v1/users', { method: 'POST', body: { ...newUser, timezone: me.timezone, password: newUser.kind === 'human' ? newUser.password : undefined } }), onSuccess: () => { setNewUser({ handle: '', display_name: '', password: '', kind: 'human' }); void qc.invalidateQueries({ queryKey: ['users'] }); } });
  return (
    <>
      <Section title="Account">
        <p>Signed in as <b>@{me.handle}</b>{me.is_admin && <> <span className="badge">admin</span></>}</p>
        <div className="row" style={{ marginBottom: 10 }}>
          <span className="seg">{[['', 'Auto'], ['light', 'Light'], ['dark', 'Dark']].map(([v, l]) => <button key={v} className={theme === v ? 'on' : ''} onClick={() => setTheme(v!)}>{l}</button>)}</span>
          <button onClick={logout}>Sign out</button>
        </div>
        <form className="grid2" onSubmit={(e) => { e.preventDefault(); pw.mutate(); }}>
          <div><label className="f" htmlFor="cp">Current password</label><input id="cp" type="password" autoComplete="current-password" value={cur} onChange={(e) => setCur(e.target.value)} /></div>
          <div><label className="f" htmlFor="np">New password (10+ characters)</label><input id="np" type="password" autoComplete="new-password" minLength={10} value={next} onChange={(e) => setNext(e.target.value)} /></div>
          <div><button disabled={next.length < 10 || pw.isPending}>{pw.isSuccess ? 'Changed' : 'Change password'}</button>{pw.error && <p className="err">{(pw.error as ApiError).message}</p>}</div>
        </form>
      </Section>
      <Section title="Export">
        <p className="muted" style={{ fontSize: 13 }}>Everything you own: meals, items, exercise, body, goals, notes, custom foods and recipes.</p>
        <div className="row">
          <a className="btn" href="/v1/export?format=json">Download JSON</a>
          {['meal_items', 'meals', 'exercise', 'body', 'notes', 'goals'].map((t) => <a key={t} className="btn" href={`/v1/export?format=csv&table=${t}`}>{t}.csv</a>)}
        </div>
      </Section>
      {me.is_admin && (
        <Section title="Users (admin)">
          <form className="grid2" onSubmit={(e) => { e.preventDefault(); mkUser.mutate(); }}>
            <div><label className="f" htmlFor="uh">Handle</label><input id="uh" value={newUser.handle} onChange={(e) => setNewUser({ ...newUser, handle: e.target.value })} required /></div>
            <div><label className="f" htmlFor="un">Display name</label><input id="un" value={newUser.display_name} onChange={(e) => setNewUser({ ...newUser, display_name: e.target.value })} required /></div>
            <div><label className="f" htmlFor="uk">Kind</label><select id="uk" value={newUser.kind} onChange={(e) => setNewUser({ ...newUser, kind: e.target.value })}><option value="human">human</option><option value="agent">AI agent</option></select></div>
            {newUser.kind === 'human' && <div><label className="f" htmlFor="up">Initial password</label><input id="up" type="password" minLength={10} value={newUser.password} onChange={(e) => setNewUser({ ...newUser, password: e.target.value })} required /></div>}
            <div><button className="primary" disabled={mkUser.isPending}>Create user</button>{mkUser.error && <p className="err">{(mkUser.error as Error).message}</p>}</div>
          </form>
        </Section>
      )}
    </>
  );
}

export function SettingsPage() {
  return (
    <div>
      <h1>Settings</h1>
      <ProfileForm />
      <CoachSetup />
      <Grants />
      <Tokens />
      <Account />
    </div>
  );
}
