import { createContext, useCallback, useContext, useEffect, useMemo, useState } from "react";
import { api, get, setCsrf, setUnauthorizedHandler, type Me } from "./api";
import { BodyPage } from "./pages/Body";
import { CoachPage } from "./pages/Coach";
import { ExercisePage } from "./pages/Exercise";
import { FoodsPage } from "./pages/Foods";
import { GoalsPage } from "./pages/Goals";
import { LoginPage } from "./pages/Login";
import { SettingsPage } from "./pages/Settings";
import { StatsPage } from "./pages/Stats";
import { TodayPage } from "./pages/Today";

export interface Session {
  me: Me;
  /** whose data is shown: `me` or another owner's id (read access via grants) */
  owner: string;
  ownerLabel: string;
  ownerTz: string;
  isSelf: boolean;
  setOwner(id: string): void;
  refresh(): Promise<void>;
  logout(): Promise<void>;
}

const SessionContext = createContext<Session | null>(null);
export const useSession = () => useContext(SessionContext)!;

const ROUTES = [
  { path: "today", label: "Today", icon: "◐", el: TodayPage },
  { path: "stats", label: "Stats", icon: "▤", el: StatsPage },
  { path: "exercise", label: "Exercise", icon: "↯", el: ExercisePage },
  { path: "body", label: "Body", icon: "⚖", el: BodyPage },
  { path: "foods", label: "Foods", icon: "✚", el: FoodsPage },
  { path: "goals", label: "Goals", icon: "◎", el: GoalsPage },
  { path: "coach", label: "Coach", icon: "✦", el: CoachPage },
  { path: "settings", label: "Settings", icon: "⚙", el: SettingsPage },
] as const;

function useHashRoute(): [string, (r: string) => void] {
  const read = () => window.location.hash.replace(/^#\/?/, "").split("?")[0] || "today";
  const [route, setRoute] = useState(read);
  useEffect(() => {
    const on = () => setRoute(read());
    window.addEventListener("hashchange", on);
    return () => window.removeEventListener("hashchange", on);
  }, []);
  return [route, (r) => (window.location.hash = `/${r}`)];
}

export function App() {
  const [me, setMe] = useState<Me | null>(null);
  const [checked, setChecked] = useState(false);
  const [owner, setOwner] = useState("me");
  const [route, go] = useHashRoute();

  const refresh = useCallback(async () => {
    try {
      const m = await get<Me>("/v1/users/me");
      setCsrf(m.csrf_token);
      setMe(m);
    } catch {
      setMe(null);
    } finally {
      setChecked(true);
    }
  }, []);

  useEffect(() => {
    setUnauthorizedHandler(() => setMe(null));
    void refresh();
  }, [refresh]);

  const session = useMemo<Session | null>(() => {
    if (!me) return null;
    const other = me.accessible.find((a) => a.id === owner);
    return {
      me,
      owner: other ? other.id : "me",
      ownerLabel: other ? `@${other.handle}` : `@${me.user.handle}`,
      ownerTz: me.user.timezone,
      isSelf: !other,
      setOwner,
      refresh,
      async logout() {
        await api("POST", "/v1/auth/logout").catch(() => {});
        setCsrf(null);
        setMe(null);
      },
    };
  }, [me, owner, refresh]);

  if (!checked) return <div className="splash">metabolism</div>;
  if (!session) return <LoginPage onLogin={refresh} />;

  const current = ROUTES.find((r) => r.path === route) ?? ROUTES[0];
  const Page = current.el;
  return (
    <SessionContext.Provider value={session}>
      <div className="shell">
        <header className="topbar">
          <a className="brand" href="#/today">
            metabolism
          </a>
          {me!.accessible.length > 0 && (
            <select className="owner-select" value={session.owner} onChange={(e) => setOwner(e.target.value)} aria-label="Whose data">
              <option value="me">@{me!.user.handle} (me)</option>
              {me!.accessible.map((a) => (
                <option key={a.id} value={a.id}>
                  @{a.handle}
                </option>
              ))}
            </select>
          )}
        </header>
        <nav className="sidenav">
          {ROUTES.map((r) => (
            <a key={r.path} href={`#/${r.path}`} className={r.path === current.path ? "active" : ""}>
              <span className="icon" aria-hidden>
                {r.icon}
              </span>
              <span>{r.label}</span>
            </a>
          ))}
        </nav>
        <main className="content">
          <Page key={`${current.path}:${session.owner}`} />
        </main>
        <nav className="tabbar">
          {ROUTES.filter((r) => ["today", "stats", "exercise", "goals", "settings"].includes(r.path)).map((r) => (
            <button key={r.path} className={r.path === current.path ? "active" : ""} onClick={() => go(r.path)}>
              <span className="icon" aria-hidden>
                {r.icon}
              </span>
              <span>{r.label}</span>
            </button>
          ))}
        </nav>
      </div>
    </SessionContext.Provider>
  );
}
