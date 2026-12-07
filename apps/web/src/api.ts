/**
 * Thin fetch wrapper: session cookie + X-CSRF-Token, problem+json errors,
 * and an Idempotency-Key on every write so retries never double-log.
 */

export interface Problem {
  type: string;
  title: string;
  status: number;
  detail?: string;
  errors?: { path: string; message: string }[];
  [k: string]: unknown;
}

export class ApiError extends Error {
  constructor(public status: number, public problem: Problem) {
    super(problem.detail ?? problem.title);
  }
  get slug(): string {
    return this.problem.type.replace(/^.*\/errors\//, "");
  }
}

let csrfToken: string | null = null;
export function setCsrf(t: string | null) {
  csrfToken = t;
}

let onUnauthorized: () => void = () => {};
export function setUnauthorizedHandler(fn: () => void) {
  onUnauthorized = fn;
}

export async function api<T = any>(method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<T> {
  const h: Record<string, string> = { accept: "application/json", ...headers };
  const unsafe = method !== "GET" && method !== "HEAD";
  if (body !== undefined) h["content-type"] = "application/json";
  if (unsafe && csrfToken) h["x-csrf-token"] = csrfToken;
  if (unsafe && method === "POST" && !h["idempotency-key"]) h["idempotency-key"] = crypto.randomUUID();
  const res = await fetch(path, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body), credentials: "same-origin" });
  if (res.status === 204) return undefined as T;
  const type = res.headers.get("content-type") ?? "";
  const data = type.includes("json") ? await res.json() : await res.text();
  if (!res.ok) {
    if (res.status === 401 && path !== "/v1/auth/login") onUnauthorized();
    const p: Problem = typeof data === "object" && data ? data : { type: "/errors/http", title: res.statusText, status: res.status, detail: String(data) };
    throw new ApiError(res.status, p);
  }
  return data as T;
}

export const get = <T = any>(path: string) => api<T>("GET", path);

export function qs(o: Record<string, string | number | boolean | null | undefined>): string {
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries(o)) if (v != null && v !== "") p.set(k, String(v));
  const s = p.toString();
  return s ? `?${s}` : "";
}

// ---- shared response types -------------------------------------------------------------

export interface User {
  id: string;
  handle: string;
  display_name: string;
  kind: "human" | "agent" | "system";
  timezone: string;
  is_admin: boolean;
}

export interface Me {
  user: User;
  via: "session" | "token";
  scopes: string[];
  csrf_token: string | null;
  accessible: { id: string; handle: string; display_name: string; resources: Record<string, "read" | "write"> }[];
}

export interface FoodHit {
  id: string;
  name: string;
  brand: string | null;
  kind: string;
  source: string;
  dataset: string | null;
  reported_basis: "mass" | "volume";
  density_g_per_ml: number | null;
  energy_kcal_per_100g: number | null;
  energy_kcal_per_100ml: number | null;
  own: boolean;
  recent_uses: number;
}

export interface BasisValue {
  value: number;
  derived: boolean;
}

export interface FoodDetail {
  id: string;
  kind: string;
  name: string;
  brand: string | null;
  reported_basis: "mass" | "volume";
  density_g_per_ml: number | null;
  density_source: string | null;
  energy_method: string | null;
  is_current: boolean;
  superseded_by: string | null;
  flags: string[];
  nutrients: { code: string; name: string; unit: string; per_100g: BasisValue | null; per_100ml: BasisValue | null; coverage?: number }[];
  portions: { id: string; label: string; amount: number; unit: string | null; gram_weight: number | null; volume_ml: number | null }[];
  provenance: { source: string; release: string | null; licence: string | null };
  default_serving: { g: number | null; ml: number | null; label: string | null } | null;
}

export interface MealItem {
  id: string;
  position: number;
  food: { id: string; name: string; brand: string | null; kind: string; source: string };
  entered: { amount: number; unit: string | null; portion_id: string | null; portion_label: string | null };
  mass_g: number | null;
  volume_ml: number | null;
  energy_kcal: number | null;
  protein_g: number | null;
  fat_g: number | null;
  carb_g: number | null;
  fiber_g: number | null;
}

export interface Totals {
  energy_kcal: number | null;
  protein_g: number | null;
  fat_g: number | null;
  carb_g: number | null;
  fiber_g: number | null;
  alcohol_g: number | null;
  coverage: Record<string, number>;
}

export interface Meal {
  id: string;
  occurred_at: string;
  local_date: string;
  tz: string;
  slot: "breakfast" | "lunch" | "dinner" | "snack" | "other";
  note: string | null;
  source: string;
  created_by: string;
  items: MealItem[];
  totals: Totals;
}

export interface Covered {
  value: number | null;
  coverage: number | null;
}

export interface DailyRow {
  date: string;
  logged: boolean;
  complete: boolean;
  complete_source: "user" | "heuristic" | null;
  meals: number;
  intake?: Record<string, Covered>;
  macro_split_pct?: { protein: number | null; fat: number | null; carb: number | null; alcohol: number | null } | null;
  protein_g_per_kg?: number | null;
  exercise?: { sessions: number; minutes: number; energy_kcal_gross: number; energy_kcal_net: number };
  weight_kg?: number | null;
  weight_trend_kg?: number | null;
  bmr_kcal?: number | null;
  tdee_static_kcal?: number | null;
  first_meal_local?: string | null;
  last_meal_local?: string | null;
  eating_window_h?: number | null;
}

export interface Note {
  id: string;
  kind: "tip" | "observation" | "question" | "journal";
  title: string | null;
  body: string;
  goal_version: number | null;
  period_start: string | null;
  period_end: string | null;
  created_at: string;
  acknowledged_at: string | null;
  feedback: -1 | 0 | 1 | null;
  author: string;
  author_kind: "human" | "agent" | "system";
}
