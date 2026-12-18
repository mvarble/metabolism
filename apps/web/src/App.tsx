import { useQuery, useQueryClient } from '@tanstack/react-query';
import { createContext, useContext, useState, type FormEvent, type ReactNode } from 'react';
import { NavLink, Navigate, Route, Routes } from 'react-router';
import { api, ApiError, type Me, setCsrf } from './api';
import { Icon } from './components/Icon';
import { BodyPage } from './pages/Body';
import { CoachPage } from './pages/Coach';
import { ExercisePage } from './pages/Exercise';
import { FoodsPage, FoodDetailPage, NewFoodPage } from './pages/Foods';
import { GoalsPage } from './pages/Goals';
import { RecipePage } from './pages/Recipes';
import { SettingsPage } from './pages/Settings';
import { StatsPage } from './pages/Stats';
import { TodayPage } from './pages/Today';

const MeCtx = createContext<Me | null>(null);
export function useMe(): Me {
  const me = useContext(MeCtx);
  if (!me) throw new Error('not signed in');
  return me;
}

function Login() {
  const qc = useQueryClient();
  const [handle, setHandle] = useState('');
  const [password, setPassword] = useState('');
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setErr(null);
    try {
      const r = await api<{ csrf_token: string }>('/v1/auth/login', { method: 'POST', body: { handle, password } });
      setCsrf(r.csrf_token);
      await qc.invalidateQueries();
    } catch (x) {
      setErr(x instanceof ApiError ? x.message : 'Sign-in failed');
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="content" style={{ maxWidth: 400, paddingTop: '12vh' }}>
      <div className="card">
        <h1>Metabolism</h1>
        <p className="muted">Sign in to log meals, exercise and weight.</p>
        <form onSubmit={submit}>
          <label className="f" htmlFor="h">Handle</label>
          <input id="h" autoComplete="username" value={handle} onChange={(e) => setHandle(e.target.value)} required />
          <label className="f" htmlFor="p">Password</label>
          <input id="p" type="password" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} required />
          {err && <p className="err" role="alert" style={{ marginTop: 8 }}>{err}</p>}
          <button className="primary" style={{ marginTop: 14, width: '100%' }} disabled={busy}>Sign in</button>
        </form>
      </div>
    </div>
  );
}

const NAV: { to: string; label: string; icon: Parameters<typeof Icon>[0]['name']; desk?: boolean }[] = [
  { to: '/', label: 'Today', icon: 'today' },
  { to: '/foods', label: 'Foods', icon: 'food' },
  { to: '/exercise', label: 'Exercise', icon: 'run' },
  { to: '/body', label: 'Body', icon: 'scale', desk: true },
  { to: '/stats', label: 'Stats', icon: 'chart' },
  { to: '/goals', label: 'Goals', icon: 'flag', desk: true },
  { to: '/coach', label: 'Coach', icon: 'spark' },
  { to: '/settings', label: 'Settings', icon: 'gear', desk: true },
];

function Shell({ children }: { children: ReactNode }) {
  return (
    <div className="shell">
      <nav className="nav" aria-label="Main">
        <span className="brand">Metabolism</span>
        {NAV.map((n) => (
          <NavLink key={n.to} to={n.to} end={n.to === '/'} className={n.desk ? 'desk' : undefined}>
            <Icon name={n.icon} />
            <span>{n.label}</span>
          </NavLink>
        ))}
        <NavLink to="/more" className="mobile-only">
          <Icon name="more" />
          <span>More</span>
        </NavLink>
      </nav>
      <main className="content">{children}</main>
    </div>
  );
}

function MoreMenu() {
  return (
    <div>
      <h1>More</h1>
      <div className="card flat">
        <ul className="list">
          {NAV.filter((n) => n.desk).map((n) => (
            <li key={n.to}>
              <NavLink to={n.to} className="row" style={{ textDecoration: 'none', color: 'inherit' }}>
                <Icon name={n.icon} /> {n.label}
              </NavLink>
            </li>
          ))}
        </ul>
      </div>
    </div>
  );
}

export function App() {
  const me = useQuery({
    queryKey: ['me'],
    queryFn: async () => {
      try {
        const m = await api<Me>('/v1/users/me');
        setCsrf(m.csrf_token);
        return m;
      } catch (e) {
        if (e instanceof ApiError && e.status === 401) return null;
        throw e;
      }
    },
    staleTime: 5 * 60_000,
  });
  if (me.isLoading) return <div className="content muted">Loading…</div>;
  if (me.isError) return <div className="content err">Can't reach the server: {(me.error as Error).message}</div>;
  if (!me.data) return <Login />;
  return (
    <MeCtx.Provider value={me.data}>
      <Shell>
        <Routes>
          <Route path="/" element={<TodayPage />} />
          <Route path="/day/:date" element={<TodayPage />} />
          <Route path="/foods" element={<FoodsPage />} />
          <Route path="/foods/new" element={<NewFoodPage />} />
          <Route path="/foods/:id" element={<FoodDetailPage />} />
          <Route path="/recipes/new" element={<RecipePage />} />
          <Route path="/recipes/:id" element={<RecipePage />} />
          <Route path="/exercise" element={<ExercisePage />} />
          <Route path="/body" element={<BodyPage />} />
          <Route path="/stats" element={<StatsPage />} />
          <Route path="/goals" element={<GoalsPage />} />
          <Route path="/coach" element={<CoachPage />} />
          <Route path="/settings" element={<SettingsPage />} />
          <Route path="/more" element={<MoreMenu />} />
          <Route path="*" element={<Navigate to="/" replace />} />
        </Routes>
      </Shell>
    </MeCtx.Provider>
  );
}
