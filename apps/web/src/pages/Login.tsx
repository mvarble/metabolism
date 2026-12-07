import { useState } from "react";
import { api, setCsrf } from "../api";
import { errorText } from "../util";

export function LoginPage({ onLogin }: { onLogin: () => Promise<void> }) {
  const [handle, setHandle] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const r = await api<{ csrf_token: string }>("POST", "/v1/auth/login", { handle, password });
      setCsrf(r.csrf_token);
      await onLogin();
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="login">
      <form className="card login-card" onSubmit={submit}>
        <h1>metabolism</h1>
        <label>
          Handle
          <input autoComplete="username" value={handle} onChange={(e) => setHandle(e.target.value)} autoFocus required />
        </label>
        <label>
          Password
          <input type="password" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} required />
        </label>
        {error && <p className="error">{error}</p>}
        <button className="primary" disabled={busy}>
          {busy ? "Signing in…" : "Sign in"}
        </button>
      </form>
    </div>
  );
}
