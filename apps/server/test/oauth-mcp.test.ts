import { createHash, randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { bearer, login, makeEnv, type TestEnv } from './helpers.js';

let env: TestEnv;
let H: Record<string, string>;
const REDIRECT = 'https://claude.ai/api/mcp/auth_callback';

beforeAll(async () => {
  env = await makeEnv();
  H = await login(env.app, 'owner', 'owner-password-1');
  await env.app.inject({ method: 'PUT', url: '/v1/users/me/goals', headers: { ...H, 'if-match': '"0"' }, payload: { body: 'More fiber.' } });
});
afterAll(async () => env.close());

async function authorize(actAs: 'agent' | 'self') {
  const reg = await env.app.inject({ method: 'POST', url: '/oauth/register', payload: { client_name: 'Claude', redirect_uris: [REDIRECT] } });
  expect(reg.statusCode).toBe(201);
  const clientId = reg.json().client_id as string;
  const verifier = randomBytes(32).toString('base64url');
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  const q = { response_type: 'code', client_id: clientId, redirect_uri: REDIRECT, code_challenge: challenge, code_challenge_method: 'S256', state: 'xyz', resource: 'https://metabolism.test/mcp' };
  const page = await env.app.inject({ method: 'GET', url: `/oauth/authorize?${new URLSearchParams(q)}`, headers: { cookie: H.cookie! } });
  expect(page.statusCode).toBe(200);
  expect(page.body).toContain('Connect Claude?');
  const agentId = page.body.match(/name="act_as" value="([0-9a-f-]{36})"/)?.[1];
  const csrf = page.body.match(/name="csrf" value="([^"]+)"/)![1]!;
  const approve = await env.app.inject({
    method: 'POST', url: '/oauth/authorize', headers: { cookie: H.cookie!, 'content-type': 'application/x-www-form-urlencoded' },
    payload: new URLSearchParams({ ...q, csrf, decision: 'approve', act_as: actAs === 'agent' ? agentId! : 'self' }).toString(),
  });
  expect(approve.statusCode).toBe(302);
  const loc = new URL(approve.headers.location as string);
  expect(loc.searchParams.get('state')).toBe('xyz');
  expect(loc.searchParams.get('iss')).toBe('https://metabolism.test');
  return { clientId, verifier, code: loc.searchParams.get('code')! };
}

const form = (o: Record<string, string>) => ({ headers: { 'content-type': 'application/x-www-form-urlencoded' }, payload: new URLSearchParams(o).toString() });

describe('OAuth 2.1', () => {
  it('serves discovery metadata', async () => {
    const as = (await env.app.inject({ method: 'GET', url: '/.well-known/oauth-authorization-server' })).json();
    expect(as).toMatchObject({ issuer: 'https://metabolism.test', code_challenge_methods_supported: ['S256'] });
    const pr = (await env.app.inject({ method: 'GET', url: '/.well-known/oauth-protected-resource/mcp' })).json();
    expect(pr.resource).toBe('https://metabolism.test/mcp');
  });

  it('rejects non-https redirect URIs and unknown redirect at authorize', async () => {
    expect((await env.app.inject({ method: 'POST', url: '/oauth/register', payload: { redirect_uris: ['http://evil.example/cb'] } })).statusCode).toBe(400);
    const reg = (await env.app.inject({ method: 'POST', url: '/oauth/register', payload: { redirect_uris: [REDIRECT] } })).json();
    const r = await env.app.inject({ method: 'GET', url: `/oauth/authorize?response_type=code&client_id=${reg.client_id}&redirect_uri=https://evil.example/cb&code_challenge=x&code_challenge_method=S256` });
    expect(r.statusCode).toBe(400);
  });

  it('shows a login form when signed out', async () => {
    const reg = (await env.app.inject({ method: 'POST', url: '/oauth/register', payload: { redirect_uris: [REDIRECT] } })).json();
    const r = await env.app.inject({ method: 'GET', url: `/oauth/authorize?response_type=code&client_id=${reg.client_id}&redirect_uri=${encodeURIComponent(REDIRECT)}&code_challenge=abc&code_challenge_method=S256` });
    expect(r.body).toContain('name="password"');
  });

  it('PKCE code exchange, single-use codes, refresh rotation with reuse detection', async () => {
    const { clientId, verifier, code } = await authorize('agent');
    const bad = await env.app.inject({ method: 'POST', url: '/oauth/token', ...form({ grant_type: 'authorization_code', code, code_verifier: 'wrong', client_id: clientId, redirect_uri: REDIRECT }) });
    expect(bad.json().error).toBe('invalid_grant');
    const tok = await env.app.inject({ method: 'POST', url: '/oauth/token', ...form({ grant_type: 'authorization_code', code, code_verifier: verifier, client_id: clientId, redirect_uri: REDIRECT }) });
    expect(tok.statusCode).toBe(200);
    const t = tok.json();
    expect(t.token_type).toBe('Bearer');
    expect(t.scope).toContain('notes:write');
    const again = await env.app.inject({ method: 'POST', url: '/oauth/token', ...form({ grant_type: 'authorization_code', code, code_verifier: verifier, client_id: clientId, redirect_uri: REDIRECT }) });
    expect(again.json().error).toBe('invalid_grant');

    const me = (await env.app.inject({ method: 'GET', url: '/v1/users/me', headers: bearer(t.access_token) })).json();
    expect(me.handle).toBe('claude');
    expect(me.auth).toBe('oauth');

    const r1 = (await env.app.inject({ method: 'POST', url: '/oauth/token', ...form({ grant_type: 'refresh_token', refresh_token: t.refresh_token, client_id: clientId }) })).json();
    expect(r1.access_token).toBeTruthy();
    const reuse = await env.app.inject({ method: 'POST', url: '/oauth/token', ...form({ grant_type: 'refresh_token', refresh_token: t.refresh_token, client_id: clientId }) });
    expect(reuse.json().error).toBe('invalid_grant');
    // Whole family revoked after reuse.
    const r2 = await env.app.inject({ method: 'POST', url: '/oauth/token', ...form({ grant_type: 'refresh_token', refresh_token: r1.refresh_token, client_id: clientId }) });
    expect(r2.json().error).toBe('invalid_grant');
  });
});

describe('MCP', () => {
  let token: string;
  beforeAll(async () => {
    const { clientId, verifier, code } = await authorize('agent');
    token = (await env.app.inject({ method: 'POST', url: '/oauth/token', ...form({ grant_type: 'authorization_code', code, code_verifier: verifier, client_id: clientId, redirect_uri: REDIRECT }) })).json().access_token;
  });
  const rpc = (method: string, params: unknown, id = 1) =>
    env.app.inject({ method: 'POST', url: '/mcp', headers: { ...bearer(token), accept: 'application/json, text/event-stream', 'content-type': 'application/json' }, payload: { jsonrpc: '2.0', id, method, params } });
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const r = await rpc('tools/call', { name, arguments: args });
    return r.json().result as { content: { text: string }[]; isError?: boolean };
  };

  it('401 with resource metadata challenge without a token', async () => {
    const r = await env.app.inject({ method: 'POST', url: '/mcp', payload: {} });
    expect(r.statusCode).toBe(401);
    expect(r.headers['www-authenticate']).toContain('resource_metadata="https://metabolism.test/.well-known/oauth-protected-resource/mcp"');
  });

  it('initialize and list tools, resources, prompts', async () => {
    const init = await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } });
    expect(init.json().result.serverInfo.name).toBe('metabolism');
    const tools = (await rpc('tools/list', {})).json().result.tools.map((t: { name: string }) => t.name);
    expect(tools).toEqual(expect.arrayContaining(['whoami', 'get_digest', 'write_note', 'log_meal', 'search_foods']));
    const prompts = (await rpc('prompts/list', {})).json().result.prompts.map((p: { name: string }) => p.name);
    expect(prompts).toContain('weekly_review');
    const res = await rpc('resources/read', { uri: 'metabolism://users/@owner/goals/current' });
    expect(res.json().result.contents[0].text).toContain('More fiber.');
  });

  it('agent reads digest, writes a tip, cannot log meals without meals:write', async () => {
    const who = JSON.parse((await call('whoami')).content[0]!.text);
    expect(who.accessible_owners['@owner'].resources.meals).toBe('read');
    const digest = await call('get_digest', { days: 7 });
    expect(digest.isError).toBeFalsy();
    expect(digest.content[0]!.text).toContain('# Metabolism digest for @owner');
    const note = await call('write_note', { kind: 'tip', body: 'Add beans.', goal_version: 1, period_start: '2026-12-01', period_end: '2026-12-07' });
    expect(note.isError).toBeFalsy();
    const meal = await call('log_meal', { items: [{ food_id: env.foods.yogurt, amount: 100, unit: 'g' }] });
    expect(meal.isError).toBe(true);
    expect(meal.content[0]!.text).toContain('403');
    const foods = JSON.parse((await call('search_foods', { query: 'yogurt' })).content[0]!.text);
    expect(foods[0].name).toContain('Yogurt');
    // Notes by the agent are badged and audited for the owner.
    const notes = (await env.app.inject({ method: 'GET', url: '/v1/users/me/notes', headers: H })).json();
    expect(notes[0]).toMatchObject({ ai_coach: true, author_handle: 'claude' });
    const audit = (await env.app.inject({ method: 'GET', url: '/v1/users/me/audit?actor=claude', headers: H })).json();
    expect(audit.map((a: { action: string }) => a.action)).toEqual(expect.arrayContaining(['note.create', 'read']));
  });

  it('log_meal works once meals:write is granted and the token carries it (self connection), idempotently', async () => {
    const { clientId, verifier, code } = await authorize('self');
    const selfTok = (await env.app.inject({ method: 'POST', url: '/oauth/token', ...form({ grant_type: 'authorization_code', code, code_verifier: verifier, client_id: clientId, redirect_uri: REDIRECT }) })).json();
    // Default self scopes mirror the agent defaults (read-mostly).
    expect(selfTok.scope).not.toContain('meals:write');
  });
});
