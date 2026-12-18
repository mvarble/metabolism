import { matchPortion, parseQuantityText } from '@metabolism/nutrition';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router';
import { api, ApiError, type FoodDetail, type FoodHit } from '../api';
import { useMe } from '../App';
import { cap, fmt, rfc3339, SLOTS } from '../util';
import { Icon } from './Icon';
import { BarcodeInput } from './Barcode';

export interface PendingItem {
  food: { id: string; name: string };
  amount: number;
  unit?: string;
  portion_id?: string;
  text: string;
  kcal: number | null;
}

function useDebounced<T>(v: T, ms = 250): T {
  const [d, setD] = useState(v);
  useEffect(() => {
    const t = setTimeout(() => setD(v), ms);
    return () => clearTimeout(t);
  }, [v, ms]);
  return d;
}

export function kcalLabel(f: { reported_basis: string; energy_kcal_per_100g: number | null; energy_kcal_per_100ml: number | null }) {
  if (f.reported_basis === 'volume') return f.energy_kcal_per_100ml != null ? `${fmt(f.energy_kcal_per_100ml)} kcal/100 mL` : 'kcal unknown';
  return f.energy_kcal_per_100g != null ? `${fmt(f.energy_kcal_per_100g)} kcal/100 g` : 'kcal unknown';
}

/** Turn free text into the API's {amount, unit|portion_id}. */
export function toQuantity(text: string, food: Pick<FoodDetail, 'portions' | 'reported_basis'>): { amount: number; unit?: string; portion_id?: string } | null {
  const pq = parseQuantityText(text);
  if (!pq) return null;
  if (pq.word) {
    const p = matchPortion(food.portions, pq.word);
    return p ? { amount: pq.amount, portion_id: p.id } : null;
  }
  return { amount: pq.amount, unit: pq.unit ?? (food.reported_basis === 'volume' ? 'ml' : 'g') };
}

/** Food search with recents first; returns a chosen food id. */
export function FoodSearch({ onPick, autoFocus }: { onPick: (id: string) => void; autoFocus?: boolean }) {
  const [q, setQ] = useState('');
  const dq = useDebounced(q.trim());
  const [scan, setScan] = useState(false);
  const recent = useQuery({ queryKey: ['recent'], queryFn: () => api<{ food: FoodHit; last: { amount: number; unit: string; portion_label: string | null } }[]>('/v1/users/me/foods/recent?limit=15') });
  const results = useQuery({ queryKey: ['foods', dq], queryFn: () => api<{ items: FoodHit[] }>(`/v1/foods?q=${encodeURIComponent(dq)}&limit=25`), enabled: dq.length >= 2 });
  const [barcodeMsg, setBarcodeMsg] = useState<{ gtin: string; text: string } | null>(null);

  async function lookup(gtin: string) {
    setScan(false);
    setBarcodeMsg({ gtin, text: 'Looking up…' });
    try {
      const f = await api<FoodDetail>(`/v1/foods/barcode/${gtin}`);
      setBarcodeMsg(null);
      onPick(f.id);
    } catch (e) {
      setBarcodeMsg({ gtin, text: e instanceof ApiError && e.status === 404 ? 'Not found in USDA or Open Food Facts.' : e instanceof Error ? e.message : 'Lookup failed' });
    }
  }

  return (
    <div>
      <div className="row">
        <input className="grow" type="search" placeholder="Search foods (e.g. greek yog)" value={q} onChange={(e) => setQ(e.target.value)} autoFocus={autoFocus} aria-label="Search foods" />
        <button type="button" onClick={() => setScan((s) => !s)} aria-label="Barcode"><Icon name="barcode" /></button>
      </div>
      {scan && <BarcodeInput onCode={lookup} onCancel={() => setScan(false)} />}
      {barcodeMsg && (
        <p className="muted" style={{ marginTop: 8 }}>
          {barcodeMsg.text}{' '}
          {barcodeMsg.text.startsWith('Not found') && <Link to={`/foods/new?gtin=${barcodeMsg.gtin}`}>Create it from the label</Link>}
        </p>
      )}
      <ul className="list" style={{ marginTop: 6 }}>
        {dq.length < 2 &&
          recent.data?.map((r) => (
            <li key={r.food.id} style={{ padding: 0 }}>
              <button className="item" type="button" onClick={() => onPick(r.food.id)}>
                <span className="grow">{r.food.name}<br /><small>last: {fmt(r.last.amount, 2)} {r.last.portion_label ?? r.last.unit}</small></span>
                <small>{kcalLabel(r.food)}</small>
              </button>
            </li>
          ))}
        {dq.length < 2 && recent.data?.length === 0 && <li className="muted">Type at least two letters to search USDA FoodData Central and your own foods.</li>}
        {dq.length >= 2 && results.isLoading && <li className="muted">Searching…</li>}
        {dq.length >= 2 && results.data?.items.length === 0 && <li className="muted">No matches. <Link to="/foods/new">Create a custom food</Link></li>}
        {dq.length >= 2 &&
          results.data?.items.map((f) => (
            <li key={f.id} style={{ padding: 0 }}>
              <button className="item" type="button" onClick={() => onPick(f.id)}>
                <span className="grow">
                  {f.name}
                  {f.brand && <small> · {f.brand}</small>}
                  <br />
                  <small>{f.owner_id ? (f.kind === 'recipe' ? 'your recipe' : 'your food') : f.kind === 'survey' ? 'FNDDS (as eaten)' : f.source_id === 'fdc' ? 'USDA' : f.source_id.toUpperCase()}{f.uses ? ` · used ${f.uses}×` : ''}</small>
                </span>
                <small>{kcalLabel(f)}</small>
              </button>
            </li>
          ))}
      </ul>
    </div>
  );
}

/** Quantity entry with live preview, portions and the needs_density flow. */
export function QuantityPicker({ foodId, initialText, onAdd, onBack, addLabel = 'Add' }: { foodId: string; initialText?: string; onAdd: (i: PendingItem) => void; onBack?: () => void; addLabel?: string }) {
  const food = useQuery({ queryKey: ['food', foodId], queryFn: () => api<FoodDetail>(`/v1/foods/${foodId}`) });
  const [text, setText] = useState(initialText ?? '');
  useEffect(() => {
    if (!food.data || text) return;
    const f = food.data;
    if (f.default_serving_g || f.default_serving_ml) setText('1 serving');
    else if (f.portions[0]) setText(`1 ${f.portions[0].label.replace(/^1\s+/, '')}`);
    else setText(f.reported_basis === 'volume' ? '250 ml' : '100 g');
  }, [food.data, text]);
  const dt = useDebounced(text, 200);
  const qty = useMemo(() => (food.data ? toQuantity(dt, food.data) : null), [dt, food.data]);
  const basis = qty ? (qty.portion_id ? `portion:${qty.portion_id}` : `amount:${qty.amount}${qty.unit}`) : null;
  const preview = useQuery({
    queryKey: ['preview', foodId, basis, qty?.amount],
    queryFn: async () => {
      if (qty?.portion_id) {
        const one = await api<{ quantity: { mass_g: number | null; volume_ml: number | null }; nutrients: { code: string; amount: number | null; unit: string }[] }>(`/v1/foods/${foodId}/nutrients?basis=${encodeURIComponent(basis!)}`);
        return { ...one, nutrients: one.nutrients.map((n) => ({ ...n, amount: n.amount == null ? null : n.amount * qty.amount })), quantity: { mass_g: one.quantity.mass_g && one.quantity.mass_g * qty.amount, volume_ml: one.quantity.volume_ml && one.quantity.volume_ml * qty.amount } };
      }
      return api<{ quantity: { mass_g: number | null; volume_ml: number | null }; nutrients: { code: string; amount: number | null; unit: string }[] }>(`/v1/foods/${foodId}/nutrients?basis=${encodeURIComponent(basis!)}`);
    },
    enabled: !!basis,
    retry: false,
  });
  if (!food.data) return <p className="muted">Loading…</p>;
  const f = food.data;
  const n = (c: string) => preview.data?.nutrients.find((x) => x.code === c)?.amount ?? null;
  const err = preview.error as ApiError | null;
  const needsDensity = err?.slug === 'needs_density';
  const servingText = f.default_serving_g || f.default_serving_ml;
  return (
    <div>
      <div className="row between">
        <div className="grow">
          <h2 style={{ marginBottom: 2 }}>{f.name}</h2>
          <small>{kcalLabel(f)} · measured per 100 {f.reported_basis === 'volume' ? 'mL' : 'g'}{f.density_g_per_ml ? ` · density ${fmt(f.density_g_per_ml, 3)} g/mL` : ''}</small>
        </div>
        {onBack && <button type="button" className="ghost small" onClick={onBack}>Change</button>}
      </div>
      <label className="f" htmlFor="qty">Amount</label>
      <input id="qty" value={text} onChange={(e) => setText(e.target.value)} placeholder='e.g. "170 g", "3/4 cup", "2 slices"' inputMode="text" autoFocus />
      <div className="chips" style={{ marginTop: 8 }}>
        {servingText ? <button type="button" className="chip" onClick={() => setText('1 serving')}>1 serving{f.serving_label ? ` (${f.serving_label})` : ''}</button> : null}
        {f.portions.slice(0, 8).map((p) => (
          <button type="button" key={p.id} className="chip" onClick={() => setText(`1 ${p.label.replace(/^1\s+/, '')}`)}>
            {p.label}{p.gram_weight ? ` · ${fmt(p.gram_weight)} g` : p.volume_ml ? ` · ${fmt(p.volume_ml)} mL` : ''}
          </button>
        ))}
      </div>
      <div className="card flat" style={{ marginTop: 12, background: 'var(--surface-2)' }}>
        {!qty && <p className="muted">Enter an amount like "170 g", "1 cup" or a portion name.</p>}
        {needsDensity && (
          <p className="err">
            This food is measured per 100 {f.reported_basis === 'volume' ? 'mL' : 'g'} and its density is unknown, so {f.reported_basis === 'volume' ? 'a weight' : 'a volume'} can't be converted. Enter {f.reported_basis === 'volume' ? 'mL, cups or fl oz' : 'grams or ounces'}, or pick a portion above.
          </p>
        )}
        {err && !needsDensity && <p className="err">{err.message}</p>}
        {qty && preview.data && (
          <div className="row" style={{ gap: 16 }}>
            <span><b className="num">{fmt(n('energy'))}</b> kcal</span>
            <span className="num">P {fmt(n('protein'), 1)} g</span>
            <span className="num">F {fmt(n('fat'), 1)} g</span>
            <span className="num">C {fmt(n('carb'), 1)} g</span>
            <span className="num">Fiber {fmt(n('fiber'), 1)} g</span>
            <small className="muted">= {preview.data.quantity.mass_g != null ? `${fmt(preview.data.quantity.mass_g)} g` : ''}{preview.data.quantity.mass_g != null && preview.data.quantity.volume_ml != null ? ' / ' : ''}{preview.data.quantity.volume_ml != null ? `${fmt(preview.data.quantity.volume_ml)} mL` : ''}</small>
          </div>
        )}
      </div>
      <button className="primary" style={{ marginTop: 12, width: '100%' }} disabled={!qty || !!err || !preview.data}
        onClick={() => qty && onAdd({ food: { id: f.id, name: f.name }, ...qty, text, kcal: n('energy') })}>
        {addLabel}
      </button>
    </div>
  );
}

/** The "Log food" sheet: build a meal from one or more items. */
export function LogFoodSheet({ date, defaultSlot, mealId, onClose }: { date: string; defaultSlot?: string; mealId?: string; onClose: () => void }) {
  const me = useMe();
  const qc = useQueryClient();
  const [items, setItems] = useState<PendingItem[]>([]);
  const [picking, setPicking] = useState<string | null>(null);
  const [slot, setSlot] = useState(defaultSlot ?? '');
  const [time, setTime] = useState(() => new Intl.DateTimeFormat('en-GB', { timeZone: me.timezone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(new Date()));
  const save = useMutation({
    mutationFn: async () => {
      if (mealId) {
        for (const i of items) await api(`/v1/users/me/meals/${mealId}/items`, { method: 'POST', body: { food_id: i.food.id, amount: i.amount, unit: i.unit, portion_id: i.portion_id }, idempotent: true });
        return;
      }
      await api('/v1/users/me/meals', {
        method: 'POST',
        idempotent: true,
        body: { occurred_at: rfc3339(me.timezone, date, time), tz: me.timezone, ...(slot ? { slot } : {}), items: items.map((i) => ({ food_id: i.food.id, amount: i.amount, unit: i.unit, portion_id: i.portion_id })) },
      });
    },
    onSuccess: async () => {
      await qc.invalidateQueries();
      onClose();
    },
  });
  return (
    <div className="backdrop" onClick={onClose}>
      <div className="sheet" onClick={(e) => e.stopPropagation()} role="dialog" aria-label="Log food">
        <div className="row between" style={{ marginBottom: 8 }}>
          <h2 style={{ margin: 0 }}>{mealId ? 'Add to meal' : 'Log food'}</h2>
          <button className="ghost small" onClick={onClose} aria-label="Close"><Icon name="x" /></button>
        </div>
        {items.length > 0 && (
          <div className="card flat">
            <ul className="list">
              {items.map((i, k) => (
                <li key={k} className="row between">
                  <span className="grow">{i.food.name}<br /><small>{i.text}</small></span>
                  <span className="num">{fmt(i.kcal)} kcal</span>
                  <button className="ghost small" onClick={() => setItems(items.filter((_, j) => j !== k))} aria-label="Remove"><Icon name="trash" /></button>
                </li>
              ))}
            </ul>
            {!mealId && (
              <div className="row" style={{ marginTop: 8 }}>
                <select value={slot} onChange={(e) => setSlot(e.target.value)} aria-label="Meal" style={{ width: 'auto' }}>
                  <option value="">Meal: auto</option>
                  {SLOTS.map((s) => <option key={s} value={s}>{cap(s)}</option>)}
                </select>
                <input type="time" value={time} onChange={(e) => setTime(e.target.value)} style={{ width: 'auto' }} aria-label="Time" />
              </div>
            )}
            {save.error && <p className="err">{(save.error as Error).message}</p>}
            <button className="primary" style={{ marginTop: 10, width: '100%' }} disabled={save.isPending} onClick={() => save.mutate()}>
              Save {items.length} item{items.length > 1 ? 's' : ''} · {fmt(items.reduce((a, i) => a + (i.kcal ?? 0), 0))} kcal
            </button>
          </div>
        )}
        {picking ? (
          <QuantityPicker foodId={picking} onBack={() => setPicking(null)} onAdd={(i) => { setItems([...items, i]); setPicking(null); }} addLabel={items.length ? 'Add another item' : 'Add item'} />
        ) : (
          <FoodSearch onPick={setPicking} autoFocus />
        )}
      </div>
    </div>
  );
}
