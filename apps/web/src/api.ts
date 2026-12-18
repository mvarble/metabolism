// Thin fetch wrapper: same-origin session cookie + CSRF header on writes,
// RFC 9457 problems surfaced as ApiError.
export class ApiError extends Error {
  constructor(
    public status: number,
    public type: string,
    message: string,
    public body: Record<string, unknown> = {},
  ) {
    super(message);
  }
  get slug() {
    return this.type.split('/').pop() ?? '';
  }
}

let csrf: string | null = null;
export function setCsrf(t: string | null) {
  csrf = t;
}

export async function api<T = unknown>(path: string, init: { method?: string; body?: unknown; headers?: Record<string, string>; idempotent?: boolean } = {}): Promise<T> {
  const method = init.method ?? 'GET';
  const headers: Record<string, string> = { accept: 'application/json', ...(init.headers ?? {}) };
  if (init.body !== undefined) headers['content-type'] = 'application/json';
  if (method !== 'GET' && csrf) headers['x-csrf-token'] = csrf;
  if (init.idempotent && method !== 'GET') headers['idempotency-key'] = crypto.randomUUID();
  const res = await fetch(path, { method, headers, body: init.body !== undefined ? JSON.stringify(init.body) : undefined, credentials: 'same-origin' });
  if (res.status === 204) return undefined as T;
  const ct = res.headers.get('content-type') ?? '';
  const data = ct.includes('json') ? await res.json() : await res.text();
  if (!res.ok) {
    const b = (typeof data === 'object' && data ? data : {}) as Record<string, unknown>;
    throw new ApiError(res.status, String(b.type ?? 'error'), String(b.detail ?? b.title ?? res.statusText), b);
  }
  return data as T;
}

// ---- types (subset of the API) ------------------------------------------------

export interface Me {
  id: string;
  handle: string;
  display_name: string;
  kind: string;
  timezone: string;
  is_admin: boolean;
  scopes: string[];
  csrf_token: string | null;
  accessible: { id: string; handle: string; display_name: string; resources: Record<string, string> }[];
}

export interface Valued {
  value: number | null;
  coverage: number;
}

export interface FoodHit {
  id: string;
  name: string;
  brand: string | null;
  kind: string;
  source_id: string;
  reported_basis: 'mass' | 'volume';
  density_g_per_ml: number | null;
  energy_kcal_per_100g: number | null;
  energy_kcal_per_100ml: number | null;
  default_serving_g: number | null;
  default_serving_ml: number | null;
  serving_label: string | null;
  owner_id: string | null;
  category: string | null;
  uses: number;
}

export interface Portion {
  id: string;
  label: string;
  amount: number;
  unit: string | null;
  gram_weight: number | null;
  volume_ml: number | null;
}

export interface FoodNutrient {
  code: string;
  name: string;
  unit: string;
  is_core: boolean;
  per_100g: { value: number; derived: boolean } | null;
  per_100ml: { value: number; derived: boolean } | null;
  derivation: string | null;
  covered_fraction?: number;
}

export interface FoodDetail extends Omit<FoodHit, 'uses' | 'source_id'> {
  energy_method: string | null;
  density_source: string | null;
  is_current: boolean;
  superseded_by: string | null;
  supersedes_id: string | null;
  recipe_yield_g: number | null;
  recipe_servings: number | null;
  flags: string[];
  nutrients: FoodNutrient[];
  portions: Portion[];
  aliases: { kind: string; value: string; is_primary: boolean }[];
  components: { position: number; food_id: string; name: string; quantity_g: number | null; quantity_ml: number | null; entered: { amount: number; unit: string | null; portion_id: string | null } }[];
  provenance: { source: string; source_name: string; release: string | null; fdc_id: string | null; licence: string; attribution: string | null };
}

export interface MealItem {
  id: string;
  food: { id: string; name: string; brand: string | null; source: string; kind: string };
  entered: { amount: number; unit: string; portion_id?: string; portion_label?: string };
  mass_g: number | null;
  volume_ml: number | null;
  energy_kcal: number | null;
  protein_g: number | null;
  fat_g: number | null;
  carb_g: number | null;
  fiber_g: number | null;
  alcohol_g: number | null;
}

export interface Meal {
  id: string;
  occurred_at: string;
  local_date: string;
  tz: string;
  slot: 'breakfast' | 'lunch' | 'dinner' | 'snack' | 'other';
  note: string | null;
  source: string;
  created_by: string;
  items: MealItem[];
  totals: Record<string, number | null> & { coverage: Record<string, number> };
}

export interface DayRow {
  date: string;
  logged: boolean;
  complete: boolean;
  meals: number;
  intake: Record<string, Valued>;
  macro_split_pct: { protein: number; fat: number; carb: number; alcohol: number } | null;
  protein_g_per_kg: number | null;
  exercise: { sessions: number; minutes: number; energy_kcal_gross: number; energy_kcal_net: number };
  weight_kg: number | null;
  weight_trend_kg: number | null;
  bmr_kcal: number | null;
  tdee_static_kcal: number | null;
  first_meal_local: string | null;
  last_meal_local: string | null;
  eating_window_h: number | null;
}

export interface Note {
  id: string;
  kind: string;
  title: string | null;
  body: string;
  goal_version: number | null;
  period_start: string | null;
  period_end: string | null;
  created_at: string;
  acknowledged_at: string | null;
  feedback: -1 | 0 | 1 | null;
  author_handle: string;
  author_kind: string;
  ai_coach: boolean;
}
