import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router';
import { api, type FoodDetail, type FoodHit } from '../api';
import { useMe } from '../App';
import { BarcodeInput } from '../components/Barcode';
import { Icon } from '../components/Icon';
import { FoodSearch, kcalLabel, QuantityPicker } from '../components/LogFood';
import { fmt, rfc3339 } from '../util';

export function FoodsPage() {
  const nav = useNavigate();
  const mine = useQuery({ queryKey: ['myfoods'], queryFn: () => api<(FoodHit & { recipe_servings: number | null })[]>('/v1/users/me/foods') });
  return (
    <div>
      <div className="row between">
        <h1>Foods</h1>
        <span className="row">
          <Link className="btn" to="/foods/new"><Icon name="plus" /> Custom food</Link>
          <Link className="btn" to="/recipes/new"><Icon name="plus" /> Recipe</Link>
        </span>
      </div>
      <div className="card"><FoodSearch onPick={(id) => nav(`/foods/${id}`)} /></div>
      <div className="card">
        <h2>Your foods and recipes</h2>
        {mine.data?.length === 0 && <p className="muted">None yet. Create one from a nutrition label or build a recipe.</p>}
        <ul className="list">
          {mine.data?.map((f) => (
            <li key={f.id}>
              <Link to={f.kind === 'recipe' ? `/recipes/${f.id}` : `/foods/${f.id}`} className="row between" style={{ color: 'inherit', textDecoration: 'none' }}>
                <span>{f.name} {f.kind === 'recipe' && <span className="badge">recipe</span>}</span>
                <small>{kcalLabel(f)}</small>
              </Link>
            </li>
          ))}
        </ul>
      </div>
      <p className="muted" style={{ fontSize: 12 }}>Food composition data: U.S. Department of Agriculture, Agricultural Research Service. FoodData Central (CC0). Barcode data may come from Open Food Facts (ODbL).</p>
    </div>
  );
}

export function FoodDetailPage() {
  const { id } = useParams();
  const me = useMe();
  const qc = useQueryClient();
  const nav = useNavigate();
  const [basis, setBasis] = useState<'100g' | '100ml'>('100g');
  const [logging, setLogging] = useState(false);
  const f = useQuery({ queryKey: ['food', id], queryFn: () => api<FoodDetail>(`/v1/foods/${id}`) });
  const withdraw = useMutation({ mutationFn: () => api(`/v1/users/me/foods/${id}`, { method: 'DELETE' }), onSuccess: () => { void qc.invalidateQueries(); nav('/foods'); } });
  if (!f.data) return <p className="muted">{f.error ? (f.error as Error).message : 'Loading…'}</p>;
  const d = f.data;
  const b = d.reported_basis === 'volume' && basis === '100g' && !d.density_g_per_ml ? '100ml' : basis;
  const mine = d.owner_id === me.id;
  const core = d.nutrients.filter((n) => n.is_core);
  const other = d.nutrients.filter((n) => !n.is_core);
  const cell = (n: FoodDetail['nutrients'][number]) => {
    const v = b === '100g' ? n.per_100g : n.per_100ml;
    if (!v) return <span className="muted">–</span>;
    return <>{fmt(v.value, v.value < 10 ? 2 : 1)} {n.unit}{v.derived && <small title="Converted with the food's density"> *</small>}{n.covered_fraction != null && n.covered_fraction < 0.999 && <small title="Some recipe components lack this nutrient"> (partial {Math.round(n.covered_fraction * 100)}%)</small>}</>;
  };
  return (
    <div>
      {!d.is_current && (
        <div className="card flat" style={{ borderColor: 'var(--warn)' }}>
          This is an older version kept for past logs. {d.superseded_by && <Link to={`/foods/${d.superseded_by}`}>Open the current version</Link>}
        </div>
      )}
      <h1>{d.name}</h1>
      <p className="muted">
        {d.brand && <>{d.brand} · </>}{d.category && <>{d.category} · </>}
        measured per 100 {d.reported_basis === 'volume' ? 'mL' : 'g'}
        {d.density_g_per_ml ? ` · density ${fmt(d.density_g_per_ml, 3)} g/mL (${d.density_source})` : ' · density unknown'}
        {d.flags.includes('suspect_unit') && <> · <span className="badge warn">label unit suspect</span></>}
      </p>
      <div className="row" style={{ marginBottom: 12 }}>
        <button className="primary" onClick={() => setLogging(true)}><Icon name="plus" /> Log this</button>
        {mine && d.kind === 'custom' && d.is_current && <Link className="btn" to={`/foods/new?edit=${d.id}`}>Edit (new version)</Link>}
        {mine && d.kind === 'recipe' && <Link className="btn" to={`/recipes/${d.id}`}>Edit recipe</Link>}
        {mine && d.is_current && <button className="danger" onClick={() => confirm('Hide this food from search? Past logs keep it.') && withdraw.mutate()}>Remove</button>}
      </div>
      <div className="card">
        <div className="row between">
          <h2 style={{ margin: 0 }}>Nutrients</h2>
          <span className="seg">
            <button className={b === '100g' ? 'on' : ''} onClick={() => setBasis('100g')} disabled={d.reported_basis === 'volume' && !d.density_g_per_ml}>per 100 g</button>
            <button className={b === '100ml' ? 'on' : ''} onClick={() => setBasis('100ml')} disabled={d.reported_basis === 'mass' && !d.density_g_per_ml}>per 100 mL</button>
          </span>
        </div>
        <table style={{ marginTop: 8 }}>
          <tbody>
            {core.map((n) => <tr key={n.code}><td>{n.name}</td><td>{cell(n)}</td></tr>)}
          </tbody>
        </table>
        {other.length > 0 && (
          <details style={{ marginTop: 8 }}>
            <summary>More nutrients ({other.length})</summary>
            <table><tbody>{other.map((n) => <tr key={n.code}><td>{n.name}</td><td>{cell(n)}</td></tr>)}</tbody></table>
          </details>
        )}
        <p className="muted" style={{ fontSize: 12, marginTop: 8 }}>Missing values are unknown, not zero. * converted using density. Energy: {d.energy_method ?? 'unknown'}.</p>
      </div>
      {d.portions.length > 0 && (
        <div className="card">
          <h2>Portions</h2>
          <table><tbody>{d.portions.map((p) => <tr key={p.id}><td>{p.label}</td><td>{p.gram_weight != null ? `${fmt(p.gram_weight, 1)} g` : ''}</td><td>{p.volume_ml != null ? `${fmt(p.volume_ml, 1)} mL` : ''}</td></tr>)}</tbody></table>
        </div>
      )}
      {d.components.length > 0 && (
        <div className="card">
          <h2>Ingredients</h2>
          <ul className="list">{d.components.map((c) => <li key={c.position}><Link to={`/foods/${c.food_id}`}>{c.name}</Link> <small>{fmt(c.entered.amount, 2)} {c.entered.unit ?? 'portion'}{c.quantity_g != null ? ` · ${fmt(c.quantity_g)} g` : ''}</small></li>)}</ul>
          <p className="muted">Yield {fmt(d.recipe_yield_g)} g{d.recipe_servings ? ` · ${d.recipe_servings} servings` : ''}</p>
        </div>
      )}
      <div className="card flat">
        <h3>Provenance</h3>
        <p className="muted" style={{ fontSize: 13 }}>
          {d.provenance.source_name}{d.provenance.release ? ` · ${d.provenance.release}` : ''}{d.provenance.fdc_id ? ` · FDC ${d.provenance.fdc_id}` : ''} · licence {d.provenance.licence}
          {d.provenance.attribution && <><br />{d.provenance.attribution}</>}
          {d.aliases.filter((a) => a.kind !== 'fdc_id').map((a) => <span key={a.kind + a.value}><br />{a.kind}: {a.value}</span>)}
        </p>
      </div>
      {logging && <QuickLogSheet foodId={d.id} tz={me.timezone} onClose={() => setLogging(false)} />}
    </div>
  );
}

function QuickLogSheet({ foodId, tz, onClose }: { foodId: string; tz: string; onClose: () => void }) {
  const qc = useQueryClient();
  const [err, setErr] = useState<string | null>(null);
  return (
    <div className="backdrop" onClick={onClose}>
      <div className="sheet" onClick={(e) => e.stopPropagation()} role="dialog" aria-label="Log food">
        <QuantityPicker
          foodId={foodId}
          addLabel="Log now"
          onAdd={async (i) => {
            try {
              await api('/v1/users/me/meals:quick', { method: 'POST', idempotent: true, body: { food_id: i.food.id, amount: i.amount, unit: i.unit, portion_id: i.portion_id, tz, occurred_at: rfc3339(tz) } });
              await qc.invalidateQueries();
              onClose();
            } catch (e) {
              setErr((e as Error).message);
            }
          }}
        />
        {err && <p className="err">{err}</p>}
      </div>
    </div>
  );
}

const CORE_FIELDS: [string, string, string][] = [
  ['energy', 'Calories', 'kcal'], ['fat', 'Total fat', 'g'], ['sat_fat', 'Saturated fat', 'g'], ['trans_fat', 'Trans fat', 'g'],
  ['cholesterol', 'Cholesterol', 'mg'], ['sodium', 'Sodium', 'mg'], ['carb', 'Total carbohydrate', 'g'], ['fiber', 'Dietary fiber', 'g'],
  ['sugars', 'Total sugars', 'g'], ['added_sugars', 'Added sugars', 'g'], ['protein', 'Protein', 'g'],
];
const EXTRA_FIELDS: [string, string, string][] = [
  ['vit_d', 'Vitamin D', 'µg'], ['calcium', 'Calcium', 'mg'], ['iron', 'Iron', 'mg'], ['potassium', 'Potassium', 'mg'], ['caffeine', 'Caffeine', 'mg'], ['alcohol', 'Alcohol', 'g'],
];

export function NewFoodPage() {
  const me = useMe();
  const [sp] = useSearchParams();
  const editId = sp.get('edit');
  const nav = useNavigate();
  const qc = useQueryClient();
  const existing = useQuery({ queryKey: ['food', editId], queryFn: () => api<FoodDetail>(`/v1/foods/${editId}`), enabled: !!editId });
  const [form, setForm] = useState<{ name: string; brand: string; basis: 'mass' | 'volume'; per: '100' | 'serving'; serving: string; servingLabel: string; density: string; gtin: string; values: Record<string, string>; portions: { label: string; grams: string }[] } | null>(null);
  const [scan, setScan] = useState(false);
  const save = useMutation({
    mutationFn: async (f: NonNullable<typeof form>) => {
      // Cleared fields are sent as null so an edit can make a value unknown again.
      const nutrients: Record<string, number | null> = {};
      for (const [k, v] of Object.entries(f.values)) nutrients[k] = v.trim() !== '' && Number.isFinite(Number(v)) ? Number(v) : null;
      const body = {
        name: f.name, brand: f.brand || null, basis: f.basis, nutrients_per: f.per, serving_size: f.serving ? Number(f.serving) : null, serving_label: f.servingLabel || null,
        nutrients, density_g_per_ml: f.density ? Number(f.density) : null,
        portions: f.portions.filter((p) => p.label && Number(p.grams) > 0).map((p) => ({ label: p.label, gram_weight: Number(p.grams) })),
        gtin: f.gtin ? f.gtin.replace(/\D/g, '').padStart(14, '0') : null,
      };
      return editId ? api<FoodDetail>(`/v1/users/me/foods/${editId}`, { method: 'PATCH', body }) : api<FoodDetail>('/v1/users/me/foods', { method: 'POST', body });
    },
    onSuccess: (d) => { void qc.invalidateQueries(); nav(`/foods/${d.id}`, { replace: true }); },
  });
  if (editId && !existing.data) return <p className="muted">Loading…</p>;
  const f = form ?? (() => {
    const e = existing.data;
    const values: Record<string, string> = {};
    if (e) for (const n of e.nutrients) { const v = e.reported_basis === 'volume' ? n.per_100ml : n.per_100g; if (v && !v.derived) values[n.code] = String(Math.round(v.value * 1000) / 1000); }
    return {
      name: e?.name ?? '', brand: e?.brand ?? '', basis: e?.reported_basis ?? 'mass', per: '100' as const,
      serving: String(e?.default_serving_g ?? e?.default_serving_ml ?? ''), servingLabel: e?.serving_label ?? '',
      density: e?.density_g_per_ml ? String(e.density_g_per_ml) : '', gtin: sp.get('gtin') ?? e?.aliases.find((a) => a.kind === 'gtin14')?.value ?? '',
      values, portions: e?.portions.map((p) => ({ label: p.label, grams: String(p.gram_weight ?? '') })) ?? [],
    };
  })();
  const set = (patch: Partial<typeof f>) => setForm({ ...f, ...patch });
  const unit = f.basis === 'volume' ? 'mL' : 'g';
  return (
    <div>
      <h1>{editId ? 'Edit food (saves a new version)' : 'New custom food'}</h1>
      <form className="card" onSubmit={(e) => { e.preventDefault(); save.mutate(f); }}>
        <label className="f" htmlFor="n">Name</label>
        <input id="n" value={f.name} onChange={(e) => set({ name: e.target.value })} required />
        <label className="f" htmlFor="b">Brand (optional)</label>
        <input id="b" value={f.brand} onChange={(e) => set({ brand: e.target.value })} />
        <label className="f">Barcode (optional)</label>
        <div className="row">
          <input className="grow" inputMode="numeric" value={f.gtin} onChange={(e) => set({ gtin: e.target.value })} placeholder="UPC / EAN" aria-label="Barcode" />
          <button type="button" onClick={() => setScan(!scan)} aria-label="Scan"><Icon name="barcode" /></button>
        </div>
        {scan && <BarcodeInput onCode={(c) => { set({ gtin: c }); setScan(false); }} onCancel={() => setScan(false)} />}
        <hr />
        <div className="row">
          <span className="seg">
            <button type="button" className={f.basis === 'mass' ? 'on' : ''} onClick={() => set({ basis: 'mass' })}>Solid (g)</button>
            <button type="button" className={f.basis === 'volume' ? 'on' : ''} onClick={() => set({ basis: 'volume' })}>Liquid (mL)</button>
          </span>
          <span className="seg">
            <button type="button" className={f.per === 'serving' ? 'on' : ''} onClick={() => set({ per: 'serving' })}>Per serving</button>
            <button type="button" className={f.per === '100' ? 'on' : ''} onClick={() => set({ per: '100' })}>Per 100 {unit}</button>
          </span>
        </div>
        <div className="grid2">
          <div>
            <label className="f" htmlFor="ss">Serving size ({unit}){f.per === 'serving' ? '' : ' (optional)'}</label>
            <input id="ss" inputMode="decimal" value={f.serving} onChange={(e) => set({ serving: e.target.value })} required={f.per === 'serving'} />
          </div>
          <div>
            <label className="f" htmlFor="sl">Serving label</label>
            <input id="sl" value={f.servingLabel} onChange={(e) => set({ servingLabel: e.target.value })} placeholder="1 bar" />
          </div>
        </div>
        <h3 style={{ marginTop: 14 }}>Nutrition facts {f.per === 'serving' ? 'per serving' : `per 100 ${unit}`}</h3>
        <p className="muted" style={{ fontSize: 12 }}>Leave unknown values empty (they're stored as unknown, not zero). Calories are computed from protein/fat/carbs if left empty.</p>
        <table>
          <tbody>
            {[...CORE_FIELDS, ...EXTRA_FIELDS].map(([code, label, u]) => (
              <tr key={code}>
                <td><label htmlFor={`n-${code}`}>{label}</label></td>
                <td style={{ width: 140 }}><input id={`n-${code}`} inputMode="decimal" value={f.values[code] ?? ''} onChange={(e) => set({ values: { ...f.values, [code]: e.target.value.replace(',', '.') } })} style={{ textAlign: 'right' }} /></td>
                <td style={{ width: 30 }}><small>{u}</small></td>
              </tr>
            ))}
          </tbody>
        </table>
        <label className="f" htmlFor="d">Density g/mL (optional; lets you log {f.basis === 'mass' ? 'cups/spoons' : 'grams'})</label>
        <input id="d" inputMode="decimal" value={f.density} onChange={(e) => set({ density: e.target.value })} />
        <h3 style={{ marginTop: 14 }}>Portions (optional)</h3>
        {f.portions.map((p, i) => (
          <div className="row" key={i} style={{ marginBottom: 6 }}>
            <input className="grow" placeholder="1 slice" value={p.label} onChange={(e) => set({ portions: f.portions.map((x, j) => (j === i ? { ...x, label: e.target.value } : x)) })} aria-label="Portion label" />
            <input style={{ width: 100 }} inputMode="decimal" placeholder="grams" value={p.grams} onChange={(e) => set({ portions: f.portions.map((x, j) => (j === i ? { ...x, grams: e.target.value } : x)) })} aria-label="Portion grams" />
            <button type="button" className="ghost small" onClick={() => set({ portions: f.portions.filter((_, j) => j !== i) })} aria-label="Remove portion"><Icon name="trash" /></button>
          </div>
        ))}
        <button type="button" className="small" onClick={() => set({ portions: [...f.portions, { label: '', grams: '' }] })}><Icon name="plus" /> Portion</button>
        {save.error && <p className="err" style={{ marginTop: 8 }}>{(save.error as Error).message}</p>}
        <div className="row" style={{ marginTop: 16 }}>
          <button className="primary" disabled={save.isPending}>Save</button>
          <button type="button" onClick={() => nav(-1)}>Cancel</button>
        </div>
        <p className="muted" style={{ fontSize: 12, marginTop: 8 }}>Owner: @{me.handle}. Only you (and people you grant food access) can see this food.</p>
      </form>
    </div>
  );
}
