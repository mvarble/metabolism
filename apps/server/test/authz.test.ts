// SPEC §13: grant matrix — every resource × level × (owner, grantee with/without
// grant, expired grant, token without scope).
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { bearer, login, makeEnv, type TestEnv } from './helpers.js';

let env: TestEnv;
let ownerH: Record<string, string>;
let tokens: { withGrant: string; noGrant: string; expired: string; noScope: string; ownerPat: string };

const RES = ['profile', 'goals', 'meals', 'exercise', 'body', 'notes', 'foods', 'stats'] as const;

async function mkUser(handle: string) {
  const r = await env.app.inject({ method: 'POST', url: '/v1/users', headers: ownerH, payload: { handle, display_name: handle, password: `${handle}-password-1` } });
  expect(r.statusCode).toBe(201);
  return r.json().id as string;
}

async function pat(h: Record<string, string>, scopes?: string[]) {
  const r = await env.app.inject({ method: 'POST', url: '/v1/tokens', headers: h, payload: { name: 't', ...(scopes ? { scopes } : {}) } });
  expect(r.statusCode).toBe(201);
  return r.json().token as string;
}

beforeAll(async () => {
  env = await makeEnv();
  ownerH = await login(env.app, 'owner', 'owner-password-1');
  for (const h of ['granted', 'stranger', 'expired', 'scopeless']) await mkUser(h);
  const allWrite = Object.fromEntries(RES.map((r) => [r, 'write']));
  for (const g of ['granted', 'scopeless']) {
    expect((await env.app.inject({ method: 'PUT', url: `/v1/users/me/grants/@${g}`, headers: ownerH, payload: { resources: allWrite } })).statusCode).toBe(200);
  }
  expect((await env.app.inject({ method: 'PUT', url: '/v1/users/me/grants/@expired', headers: ownerH, payload: { resources: allWrite, expires_at: '2020-01-01T00:00:00Z' } })).statusCode).toBe(200);
  // A goal so PUT goals can use If-Match "1".
  await env.app.inject({ method: 'PUT', url: '/v1/users/me/goals', headers: { ...ownerH, 'if-match': '"0"' }, payload: { body: 'eat well' } });
  tokens = {
    withGrant: await pat(await login(env.app, 'granted', 'granted-password-1')),
    noGrant: await pat(await login(env.app, 'stranger', 'stranger-password-1')),
    expired: await pat(await login(env.app, 'expired', 'expired-password-1')),
    noScope: await pat(await login(env.app, 'scopeless', 'scopeless-password-1'), ['account']),
    ownerPat: await pat(ownerH, ['account']),
  };
});
afterAll(async () => env.close());

function req(resource: (typeof RES)[number], level: 'read' | 'write'): { method: 'GET' | 'POST' | 'PUT'; url: string; payload?: unknown; headers?: Record<string, string> } | null {
  const u = '/v1/users/@owner';
  const now = new Date().toISOString();
  switch (resource) {
    case 'profile': return level === 'read' ? { method: 'GET', url: `${u}/profile` } : { method: 'PUT', url: `${u}/profile`, payload: { height_cm: 180 } };
    case 'goals': return level === 'read' ? { method: 'GET', url: `${u}/goals` } : { method: 'PUT', url: `${u}/goals`, payload: { body: 'x', base_version: 999 } };
    case 'meals': return level === 'read' ? { method: 'GET', url: `${u}/meals` } : { method: 'POST', url: `${u}/meals`, payload: { occurred_at: now, items: [{ food_id: env.foods.yogurt, amount: 100, unit: 'g' }] } };
    case 'exercise': return level === 'read' ? { method: 'GET', url: `${u}/exercise` } : { method: 'POST', url: `${u}/exercise`, payload: { started_at: now, duration_s: 600, label: 'walk', energy_kcal: 40 } };
    case 'body': return level === 'read' ? { method: 'GET', url: `${u}/body` } : { method: 'POST', url: `${u}/body`, payload: { measured_at: now, metric: 'weight_kg', value: 80 } };
    case 'notes': return level === 'read' ? { method: 'GET', url: `${u}/notes` } : { method: 'POST', url: `${u}/notes`, payload: { kind: 'journal', body: 'hello' } };
    case 'foods': return level === 'read' ? { method: 'GET', url: `${u}/foods` } : { method: 'POST', url: `${u}/foods`, payload: { name: 'x', basis: 'mass', nutrients: { energy: 100 } } };
    case 'stats': return level === 'read' ? { method: 'GET', url: `${u}/stats/daily` } : null;
  }
}

const ok = (s: number) => s >= 200 && s < 300;
// goals write with a stale base version passes authorization then fails with 409: that still proves access.
const allowed = (s: number) => ok(s) || s === 409;

describe('authorization matrix', () => {
  for (const resource of RES) {
    for (const level of ['read', 'write'] as const) {
      if (resource === 'stats' && level === 'write') continue;
      it(`${resource}:${level}`, async () => {
        const r = req(resource, level)!;
        const call = (headers: Record<string, string>) => env.app.inject({ ...r, headers: { ...headers, ...(r.headers ?? {}) } } as never);
        expect(allowed((await call(ownerH)).statusCode), 'owner session').toBe(true);
        expect(allowed((await call(bearer(tokens.withGrant))).statusCode), 'grantee with grant').toBe(true);
        expect((await call(bearer(tokens.noGrant))).statusCode, 'grantee without grant').toBe(403);
        expect((await call(bearer(tokens.expired))).statusCode, 'expired grant').toBe(403);
        expect((await call(bearer(tokens.noScope))).statusCode, 'token without scope').toBe(403);
        expect((await call(bearer(tokens.ownerPat))).statusCode, 'owner token without scope').toBe(403);
      });
    }
  }

  it('read grant does not allow write', async () => {
    await env.app.inject({ method: 'PUT', url: '/v1/users/me/grants/@granted', headers: ownerH, payload: { resources: { meals: 'read' } } });
    const w = req('meals', 'write')!;
    expect((await env.app.inject({ ...w, headers: bearer(tokens.withGrant) } as never)).statusCode).toBe(403);
    const rd = req('meals', 'read')!;
    expect((await env.app.inject({ ...rd, headers: bearer(tokens.withGrant) } as never)).statusCode).toBe(200);
  });

  it('stats exclude resources the caller cannot read', async () => {
    await env.app.inject({ method: 'PUT', url: '/v1/users/me/grants/@granted', headers: ownerH, payload: { resources: { stats: 'read', meals: 'read' } } });
    const r = await env.app.inject({ method: 'GET', url: '/v1/users/@owner/stats/daily', headers: bearer(tokens.withGrant) });
    expect(r.statusCode).toBe(200);
    expect(r.json().omitted).toEqual(expect.arrayContaining(['body', 'exercise', 'profile']));
    expect(r.json().days[0].weight_trend_kg).toBeNull();
  });

  it('only the owner manages grants and sees audit', async () => {
    expect((await env.app.inject({ method: 'GET', url: '/v1/users/@owner/grants', headers: bearer(tokens.withGrant) })).statusCode).toBe(403);
    expect((await env.app.inject({ method: 'GET', url: '/v1/users/@owner/audit', headers: bearer(tokens.withGrant) })).statusCode).toBe(403);
    const audit = await env.app.inject({ method: 'GET', url: '/v1/users/me/audit', headers: ownerH });
    const actions = audit.json().map((a: { action: string }) => a.action);
    expect(actions).toEqual(expect.arrayContaining(['grant.set', 'meal.create']));
  });

  it('session writes require the CSRF header', async () => {
    const { cookie } = ownerH;
    const r = await env.app.inject({ method: 'POST', url: '/v1/users/me/body', headers: { cookie }, payload: { measured_at: new Date().toISOString(), metric: 'weight_kg', value: 80 } });
    expect(r.statusCode).toBe(403);
  });

  it('rejects unknown and revoked tokens', async () => {
    expect((await env.app.inject({ method: 'GET', url: '/v1/users/me', headers: bearer('mbp_nope') })).statusCode).toBe(401);
    const list = (await env.app.inject({ method: 'GET', url: '/v1/tokens', headers: ownerH })).json();
    await env.app.inject({ method: 'DELETE', url: `/v1/tokens/${list[0].id}`, headers: ownerH });
    expect((await env.app.inject({ method: 'GET', url: '/v1/users/me', headers: bearer(tokens.ownerPat) })).statusCode).toBe(401);
  });

  it('agent PATs are capped at 90 days and default to the §12.2 scopes', async () => {
    const r = await env.app.inject({ method: 'POST', url: '/v1/tokens', headers: ownerH, payload: { name: 'claude', user: '@claude', expires_in_days: 365 } });
    expect(r.statusCode).toBe(201);
    const days = (Date.parse(r.json().expires_at) - Date.now()) / 86400000;
    expect(days).toBeLessThanOrEqual(90.01);
    expect(r.json().scopes).toContain('notes:write');
    expect(r.json().scopes).not.toContain('meals:write');
  });
});
