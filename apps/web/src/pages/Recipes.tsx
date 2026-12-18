import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { useNavigate, useParams } from 'react-router';
import { api, type FoodDetail } from '../api';
import { Icon } from '../components/Icon';
import { FoodSearch, type PendingItem, QuantityPicker } from '../components/LogFood';
import { fmt } from '../util';

export function RecipePage() {
  const { id } = useParams();
  const nav = useNavigate();
  const qc = useQueryClient();
  const existing = useQuery({ queryKey: ['food', id], queryFn: () => api<FoodDetail>(`/v1/foods/${id}`), enabled: !!id });
  const [name, setName] = useState('');
  const [servings, setServings] = useState('');
  const [yieldG, setYieldG] = useState('');
  const [items, setItems] = useState<PendingItem[]>([]);
  const [adding, setAdding] = useState<'search' | string | null>(null);
  useEffect(() => {
    const e = existing.data;
    if (!e) return;
    setName(e.name);
    setServings(e.recipe_servings ? String(e.recipe_servings) : '');
    setItems(e.components.map((c) => ({ food: { id: c.food_id, name: c.name }, amount: c.entered.amount, unit: c.entered.unit ?? undefined, portion_id: c.entered.portion_id ?? undefined, text: `${fmt(c.entered.amount, 2)} ${c.entered.unit ?? 'portion'}${c.quantity_g != null ? ` (${fmt(c.quantity_g)} g)` : ''}`, kcal: null })));
  }, [existing.data]);
  const save = useMutation({
    mutationFn: () => {
      const body = { name, servings: servings ? Number(servings) : null, yield_g: yieldG ? Number(yieldG) : null, components: items.map((i) => ({ food_id: i.food.id, amount: i.amount, unit: i.unit, portion_id: i.portion_id })) };
      return id ? api<FoodDetail>(`/v1/users/me/recipes/${id}`, { method: 'PUT', body }) : api<FoodDetail>('/v1/users/me/recipes', { method: 'POST', body });
    },
    onSuccess: (d) => { void qc.invalidateQueries(); nav(`/foods/${d.id}`, { replace: true }); },
  });
  const kcal = items.reduce((a, i) => a + (i.kcal ?? 0), 0);
  const allKnown = items.every((i) => i.kcal != null);
  return (
    <div>
      <h1>{id ? 'Edit recipe (saves a new version)' : 'New recipe'}</h1>
      <div className="card">
        <label className="f" htmlFor="rn">Name</label>
        <input id="rn" value={name} onChange={(e) => setName(e.target.value)} placeholder="Overnight oats" />
        <div className="grid2">
          <div>
            <label className="f" htmlFor="sv">Servings</label>
            <input id="sv" inputMode="decimal" value={servings} onChange={(e) => setServings(e.target.value)} placeholder="2" />
          </div>
          <div>
            <label className="f" htmlFor="yg">Cooked weight, g (optional)</label>
            <input id="yg" inputMode="decimal" value={yieldG} onChange={(e) => setYieldG(e.target.value)} placeholder="sum of ingredients" />
          </div>
        </div>
        <p className="muted" style={{ fontSize: 12, marginTop: 6 }}>Weigh the finished dish to account for water lost or gained in cooking.</p>
      </div>
      <div className="card">
        <h2>Ingredients</h2>
        <ul className="list">
          {items.map((i, k) => (
            <li key={k} className="row between">
              <span className="grow">{i.food.name}<br /><small>{i.text}</small></span>
              <span className="num">{i.kcal != null ? `${fmt(i.kcal)} kcal` : ''}</span>
              <button className="ghost small" onClick={() => setItems(items.filter((_, j) => j !== k))} aria-label="Remove"><Icon name="trash" /></button>
            </li>
          ))}
        </ul>
        {items.length > 0 && allKnown && <p className="num" style={{ marginTop: 8 }}>Total {fmt(kcal)} kcal{servings ? ` · ${fmt(kcal / Number(servings))} kcal per serving` : ''}</p>}
        {adding === null && <button onClick={() => setAdding('search')}><Icon name="plus" /> Add ingredient</button>}
        {adding === 'search' && <div className="card flat"><FoodSearch onPick={(fid) => setAdding(fid)} autoFocus /><button className="small" style={{ marginTop: 8 }} onClick={() => setAdding(null)}>Cancel</button></div>}
        {adding && adding !== 'search' && <div className="card flat"><QuantityPicker foodId={adding} onBack={() => setAdding('search')} onAdd={(i) => { setItems([...items, i]); setAdding(null); }} addLabel="Add ingredient" /></div>}
      </div>
      {save.error && <p className="err">{(save.error as Error).message}</p>}
      <div className="row">
        <button className="primary" disabled={!name || !items.length || save.isPending} onClick={() => save.mutate()}>Save recipe</button>
        <button onClick={() => nav(-1)}>Cancel</button>
      </div>
    </div>
  );
}
