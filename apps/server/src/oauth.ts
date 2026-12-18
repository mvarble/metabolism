// OAuth 2.1 authorization server for the MCP connector (SPEC §12.1 path A).
// Public clients only (PKCE S256), dynamic client registration (RFC 7591),
// protected-resource metadata (RFC 9728), rotating refresh tokens.
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify';
import type { Db } from '@metabolism/db';
import { uuidv7 } from '@metabolism/db';
import { AGENT_DEFAULT_SCOPES, ALL_SCOPES, ctxFromSession, createSession, newSecret, SESSION_COOKIE, SESSION_TTL_MS, safeEqual, sha256, verifyPassword } from './auth.js';
import { audit } from './audit.js';

const ACCESS_TTL_S = 3600;
const REFRESH_TTL_MS = 60 * 24 * 3600_000;
const OAUTH_SCOPES = ALL_SCOPES.filter((s) => s !== 'admin' && s !== 'account');

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

function page(title: string, body: string): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title)} · Metabolism</title>
<style>
:root{--bg:#f6f5f2;--card:#fff;--fg:#1d1d1b;--muted:#6b6a65;--accent:#2f6f4f;--border:#dedcd5}
@media (prefers-color-scheme:dark){:root{--bg:#141413;--card:#1e1e1c;--fg:#ecebe6;--muted:#a3a19a;--accent:#6fbf8f;--border:#34332f}}
body{margin:0;background:var(--bg);color:var(--fg);font:16px/1.5 system-ui,sans-serif;display:flex;justify-content:center;padding:24px 16px}
main{max-width:440px;width:100%;background:var(--card);border:1px solid var(--border);border-radius:14px;padding:24px}
h1{font-size:1.3rem;margin:0 0 8px}p{color:var(--muted)}label{display:block;margin:12px 0 4px;font-weight:600}
input[type=text],input[type=password]{width:100%;box-sizing:border-box;padding:10px;border:1px solid var(--border);border-radius:8px;background:transparent;color:inherit;font:inherit}
button{margin-top:16px;padding:10px 16px;border-radius:8px;border:1px solid var(--accent);background:var(--accent);color:#fff;font:inherit;cursor:pointer}
button.secondary{background:transparent;color:var(--fg);border-color:var(--border)}ul{padding-left:20px}code{font-size:.9em}
.err{color:#c0392b}.row{display:flex;gap:8px;flex-wrap:wrap}.opt{display:flex;gap:8px;align-items:flex-start;margin:6px 0;font-weight:400}
</style></head><body><main>${body}</main></body></html>`;
}

export function oauthMetadata(publicUrl: string) {
  return {
    issuer: publicUrl,
    authorization_endpoint: `${publicUrl}/oauth/authorize`,
    token_endpoint: `${publicUrl}/oauth/token`,
    registration_endpoint: `${publicUrl}/oauth/register`,
    revocation_endpoint: `${publicUrl}/oauth/revoke`,
    response_types_supported: ['code'],
    grant_types_supported: ['authorization_code', 'refresh_token'],
    code_challenge_methods_supported: ['S256'],
    token_endpoint_auth_methods_supported: ['none'],
    scopes_supported: OAUTH_SCOPES,
  };
}

export function resourceMetadata(publicUrl: string) {
  return {
    resource: `${publicUrl}/mcp`,
    authorization_servers: [publicUrl],
    scopes_supported: OAUTH_SCOPES,
    bearer_methods_supported: ['header'],
    resource_name: 'Metabolism',
  };
}

function validRedirect(u: string): boolean {
  try {
    const url = new URL(u);
    if (url.hash) return false;
    if (url.protocol === 'https:') return true;
    return url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  } catch {
    return false;
  }
}

interface AuthorizeParams {
  response_type: string;
  client_id: string;
  redirect_uri: string;
  code_challenge: string;
  code_challenge_method: string;
  scope?: string;
  state?: string;
  resource?: string;
}

async function checkAuthorize(db: Db, q: Partial<AuthorizeParams>) {
  if (!q.client_id) return { error: 'missing client_id' };
  const client = await db.selectFrom('oauth_client').selectAll().where('id', '=', q.client_id).executeTakeFirst();
  if (!client) return { error: 'unknown client_id' };
  if (!q.redirect_uri || !client.redirect_uris.includes(q.redirect_uri)) return { error: 'redirect_uri is not registered for this client' };
  if (q.response_type !== 'code') return { error: 'response_type must be code', client, redirect: true };
  if (!q.code_challenge || q.code_challenge_method !== 'S256') return { error: 'PKCE with S256 is required', client, redirect: true };
  return { client };
}

function redirectWith(reply: FastifyReply, uri: string, params: Record<string, string | undefined>, issuer: string) {
  const u = new URL(uri);
  for (const [k, v] of Object.entries(params)) if (v != null) u.searchParams.set(k, v);
  u.searchParams.set('iss', issuer);
  return reply.redirect(u.toString(), 302);
}

export const oauthRoutes: FastifyPluginAsync = async (app) => {
  const db = app.db;
  const pub = app.config.publicUrl;

  for (const p of ['/.well-known/oauth-authorization-server', '/.well-known/oauth-authorization-server/mcp', '/.well-known/openid-configuration']) {
    app.get(p, { schema: { hide: true } }, async () => oauthMetadata(pub));
  }
  for (const p of ['/.well-known/oauth-protected-resource', '/.well-known/oauth-protected-resource/mcp']) {
    app.get(p, { schema: { hide: true } }, async () => resourceMetadata(pub));
  }

  app.post('/oauth/register', { schema: { hide: true }, config: { rateLimit: { max: 20, timeWindow: '1 hour' } } }, async (req, reply) => {
    const b = (req.body ?? {}) as { client_name?: string; redirect_uris?: unknown; token_endpoint_auth_method?: string };
    const uris = Array.isArray(b.redirect_uris) ? b.redirect_uris.filter((u): u is string => typeof u === 'string') : [];
    if (!uris.length || !uris.every(validRedirect)) {
      return reply.code(400).send({ error: 'invalid_redirect_uri', error_description: 'redirect_uris must be https (or http on localhost)' });
    }
    if (b.token_endpoint_auth_method && b.token_endpoint_auth_method !== 'none') {
      return reply.code(400).send({ error: 'invalid_client_metadata', error_description: 'only public clients (token_endpoint_auth_method=none) are supported' });
    }
    const id = `mcp_${randomUUID()}`;
    const name = (b.client_name ?? 'MCP client').slice(0, 100);
    await db.insertInto('oauth_client').values({ id, name, redirect_uris: uris }).execute();
    await audit(db, null, null, 'oauth.client.register', id, { name, redirect_uris: uris });
    return reply.code(201).send({
      client_id: id, client_name: name, redirect_uris: uris, token_endpoint_auth_method: 'none',
      grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'], client_id_issued_at: Math.floor(Date.now() / 1000),
    });
  });

  async function sessionOf(req: FastifyRequest) {
    const sid = req.cookies[SESSION_COOKIE];
    return sid ? ctxFromSession(db, sid, req.ip) : null;
  }

  async function renderConsent(req: FastifyRequest, reply: FastifyReply, q: AuthorizeParams, error?: string) {
    const check = await checkAuthorize(db, q);
    if (check.error && !check.redirect) return reply.code(400).type('text/html').send(page('Authorization error', `<h1>Can't authorize</h1><p class="err">${esc(check.error)}</p>`));
    if (check.error) return redirectWith(reply, q.redirect_uri, { error: 'invalid_request', error_description: check.error, state: q.state }, pub);
    const s = await sessionOf(req);
    const hidden = Object.entries(q).filter(([, v]) => v != null).map(([k, v]) => `<input type="hidden" name="${esc(k)}" value="${esc(String(v))}">`).join('');
    if (!s) {
      return reply.type('text/html').send(page('Sign in', `<h1>Sign in to connect ${esc(check.client!.name)}</h1>
<p>${esc(check.client!.name)} wants access to your Metabolism data.</p>${error ? `<p class="err">${esc(error)}</p>` : ''}
<form method="post" action="/oauth/authorize/login">${hidden}
<label for="h">Handle</label><input id="h" type="text" name="handle" autocomplete="username" required>
<label for="p">Password</label><input id="p" type="password" name="password" autocomplete="current-password" required>
<button type="submit">Sign in</button></form>`));
    }
    const requested = (q.scope ?? '').split(/\s+/).filter((x) => OAUTH_SCOPES.includes(x));
    const agents = s.actor.is_admin
      ? await db.selectFrom('app_user').select(['id', 'handle', 'display_name']).where('kind', '=', 'agent').where('disabled_at', 'is', null).execute()
      : [];
    const agentScopes = requested.length ? requested.filter((x) => AGENT_DEFAULT_SCOPES.includes(x)) : AGENT_DEFAULT_SCOPES;
    const selfScopes = requested.length ? requested : AGENT_DEFAULT_SCOPES;
    const opts = [
      ...agents.map((a, i) => `<label class="opt"><input type="radio" name="act_as" value="${esc(a.id)}" ${i === 0 ? 'checked' : ''}> <span><b>@${esc(a.handle)}</b> (AI agent account). It sees only what you've granted @${esc(a.handle)} in Settings; notes show an "AI coach" badge.<br><small>Scopes: ${esc(agentScopes.join(', '))}</small></span></label>`),
      `<label class="opt"><input type="radio" name="act_as" value="self" ${agents.length ? '' : 'checked'}> <span><b>@${esc(s.actor.handle)}</b> (you). Acts with your own identity.<br><small>Scopes: ${esc(selfScopes.join(', '))}</small></span></label>`,
    ];
    return reply.type('text/html').send(page('Authorize', `<h1>Connect ${esc(check.client!.name)}?</h1>
<p>Signed in as @${esc(s.actor.handle)}. Choose which identity the connector uses. You can revoke access later under Settings → Tokens.</p>
<form method="post" action="/oauth/authorize">${hidden}<input type="hidden" name="csrf" value="${esc(s.csrf)}">
${opts.join('')}
<div class="row"><button type="submit" name="decision" value="approve">Allow</button><button class="secondary" type="submit" name="decision" value="deny">Deny</button></div></form>`));
  }

  app.get('/oauth/authorize', { schema: { hide: true } }, async (req, reply) => renderConsent(req, reply, req.query as AuthorizeParams));

  app.post('/oauth/authorize/login', { schema: { hide: true }, config: { rateLimit: { max: 30, timeWindow: '15 minutes' } } }, async (req, reply) => {
    const b = req.body as AuthorizeParams & { handle?: string; password?: string };
    const { handle, password, ...q } = b;
    const u = await db
      .selectFrom('app_user')
      .innerJoin('credential_password', 'credential_password.user_id', 'app_user.id')
      .select(['app_user.id', 'credential_password.hash'])
      .where('app_user.handle', '=', (handle ?? '').replace(/^@/, ''))
      .where('app_user.kind', '=', 'human')
      .where('app_user.disabled_at', 'is', null)
      .executeTakeFirst();
    if (!u || !(await verifyPassword(u.hash, password ?? ''))) {
      await audit(db, null, u?.id ?? null, 'auth.login_failed', handle ?? null, { via: 'oauth' });
      return renderConsent(req, reply, q, 'Wrong handle or password.');
    }
    const s = await createSession(db, u.id);
    reply.setCookie(SESSION_COOKIE, s.secret, { httpOnly: true, secure: app.config.cookieSecure, sameSite: 'lax', path: '/', maxAge: SESSION_TTL_MS / 1000 });
    const qs = new URLSearchParams(Object.entries(q).filter(([, v]) => v != null) as [string, string][]).toString();
    return reply.redirect(`/oauth/authorize?${qs}`, 303);
  });

  app.post('/oauth/authorize', { schema: { hide: true } }, async (req, reply) => {
    const b = req.body as AuthorizeParams & { csrf?: string; decision?: string; act_as?: string };
    const s = await sessionOf(req);
    if (!s || !b.csrf || !safeEqual(b.csrf, s.csrf)) return reply.code(403).type('text/html').send(page('Forbidden', '<h1>Session expired</h1><p>Start the connection again from your client.</p>'));
    const check = await checkAuthorize(db, b);
    if (check.error) return reply.code(400).type('text/html').send(page('Authorization error', `<p class="err">${esc(check.error)}</p>`));
    if (b.decision !== 'approve') return redirectWith(reply, b.redirect_uri, { error: 'access_denied', state: b.state }, pub);
    const requested = (b.scope ?? '').split(/\s+/).filter((x) => OAUTH_SCOPES.includes(x));
    let userId = s.actor.id;
    let scopes = requested.length ? requested : AGENT_DEFAULT_SCOPES;
    if (b.act_as && b.act_as !== 'self') {
      if (!s.actor.is_admin) return reply.code(403).type('text/html').send(page('Forbidden', '<p class="err">Only admins can connect as an agent account.</p>'));
      const agent = await db.selectFrom('app_user').select('id').where('id', '=', b.act_as).where('kind', '=', 'agent').executeTakeFirst();
      if (!agent) return reply.code(400).type('text/html').send(page('Error', '<p class="err">Unknown agent.</p>'));
      userId = agent.id;
      scopes = scopes.filter((x) => AGENT_DEFAULT_SCOPES.includes(x) || x === 'meals:write');
    }
    const code = randomBytes(32).toString('base64url');
    await db
      .insertInto('oauth_code')
      .values({ code_hash: sha256(code), client_id: b.client_id, user_id: userId, redirect_uri: b.redirect_uri, code_challenge: b.code_challenge, scopes, resource: b.resource ?? null, expires_at: new Date(Date.now() + 5 * 60_000) })
      .execute();
    await audit(db, { ...s, csrf: undefined } as never, userId, 'oauth.authorize', b.client_id, { scopes, approved_by: s.actor.handle });
    return redirectWith(reply, b.redirect_uri, { code, state: b.state }, pub);
  });

  async function issue(clientId: string, userId: string, scopes: string[], family: string) {
    const client = await db.selectFrom('oauth_client').select('name').where('id', '=', clientId).executeTakeFirst();
    const access = newSecret('mba');
    const refresh = newSecret('mbr');
    await db
      .insertInto('api_token')
      .values({ id: uuidv7(), user_id: userId, name: `OAuth: ${client?.name ?? clientId}`, token_hash: sha256(access), scopes, oauth_client: clientId, expires_at: new Date(Date.now() + ACCESS_TTL_S * 1000) })
      .execute();
    await db.insertInto('oauth_refresh').values({ token_hash: sha256(refresh), client_id: clientId, user_id: userId, scopes, family, expires_at: new Date(Date.now() + REFRESH_TTL_MS) }).execute();
    return { access_token: access, token_type: 'Bearer', expires_in: ACCESS_TTL_S, refresh_token: refresh, scope: scopes.join(' ') };
  }

  app.post('/oauth/token', { schema: { hide: true } }, async (req, reply) => {
    const b = (req.body ?? {}) as Record<string, string | undefined>;
    const fail = (error: string, desc: string, code = 400) => reply.code(code).header('cache-control', 'no-store').send({ error, error_description: desc });
    reply.header('cache-control', 'no-store');
    if (b.grant_type === 'authorization_code') {
      if (!b.code || !b.code_verifier || !b.client_id || !b.redirect_uri) return fail('invalid_request', 'code, code_verifier, client_id and redirect_uri are required');
      const row = await db.selectFrom('oauth_code').selectAll().where('code_hash', '=', sha256(b.code)).executeTakeFirst();
      if (!row || row.used_at || row.expires_at.getTime() < Date.now()) return fail('invalid_grant', 'code is invalid, used or expired');
      if (row.client_id !== b.client_id || row.redirect_uri !== b.redirect_uri) return fail('invalid_grant', 'client_id or redirect_uri mismatch');
      const challenge = createHash('sha256').update(b.code_verifier).digest('base64url');
      if (!safeEqual(challenge, row.code_challenge)) return fail('invalid_grant', 'PKCE verification failed');
      const r = await db.updateTable('oauth_code').set({ used_at: new Date() }).where('code_hash', '=', row.code_hash).where('used_at', 'is', null).executeTakeFirst();
      if (!Number(r.numUpdatedRows)) return fail('invalid_grant', 'code already used');
      return issue(row.client_id, row.user_id, row.scopes, uuidv7());
    }
    if (b.grant_type === 'refresh_token') {
      if (!b.refresh_token || !b.client_id) return fail('invalid_request', 'refresh_token and client_id are required');
      const row = await db.selectFrom('oauth_refresh').selectAll().where('token_hash', '=', sha256(b.refresh_token)).executeTakeFirst();
      if (!row || row.client_id !== b.client_id || row.revoked_at || row.expires_at.getTime() < Date.now()) return fail('invalid_grant', 'refresh token is invalid or expired');
      if (row.used_at) {
        // Reuse of a rotated token: revoke the whole family (OAuth 2.1 §4.3.1).
        await db.updateTable('oauth_refresh').set({ revoked_at: new Date() }).where('family', '=', row.family).execute();
        await audit(db, null, row.user_id, 'oauth.refresh_reuse', row.client_id);
        return fail('invalid_grant', 'refresh token was already used');
      }
      await db.updateTable('oauth_refresh').set({ used_at: new Date() }).where('token_hash', '=', row.token_hash).execute();
      return issue(row.client_id, row.user_id, row.scopes, row.family);
    }
    return fail('unsupported_grant_type', 'grant_type must be authorization_code or refresh_token');
  });

  app.post('/oauth/revoke', { schema: { hide: true } }, async (req, reply) => {
    const t = ((req.body ?? {}) as { token?: string }).token;
    if (t) {
      await db.updateTable('api_token').set({ revoked_at: new Date() }).where('token_hash', '=', sha256(t)).execute();
      await db.updateTable('oauth_refresh').set({ revoked_at: new Date() }).where('token_hash', '=', sha256(t)).execute();
    }
    return reply.code(200).send({});
  });
};
