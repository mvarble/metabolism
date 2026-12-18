export interface Config {
  databaseUrl: string;
  port: number;
  host: string;
  /** Public origin, e.g. https://metabolism.example.org (OAuth redirects, MCP metadata, cookies). */
  publicUrl: string;
  /** Directory of the built web client to serve at `/`, if any. */
  webDist: string | null;
  fdcApiKey: string | null;
  /** Contact URL/email for the Open Food Facts User-Agent. */
  offUserAgent: string;
  cookieSecure: boolean;
  /** Initial admin, created on first start if no users exist. */
  bootstrap: { handle: string; password: string | null; timezone: string } | null;
  logLevel: string;
  /** Disable outbound lookups (tests). */
  offline: boolean;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const databaseUrl = env.DATABASE_URL;
  if (!databaseUrl) throw new Error('DATABASE_URL is required');
  const publicUrl = (env.PUBLIC_URL ?? 'http://localhost:3000').replace(/\/+$/, '');
  return {
    databaseUrl,
    port: Number(env.PORT ?? 3000),
    host: env.HOST ?? '0.0.0.0',
    publicUrl,
    webDist: env.WEB_DIST ?? null,
    fdcApiKey: env.FDC_API_KEY || null,
    offUserAgent: env.OFF_USER_AGENT ?? 'metabolism/0.1 (self-hosted nutrition log)',
    cookieSecure: env.COOKIE_SECURE ? env.COOKIE_SECURE === 'true' : publicUrl.startsWith('https://'),
    bootstrap: env.BOOTSTRAP_HANDLE
      ? { handle: env.BOOTSTRAP_HANDLE.replace(/^@/, ''), password: env.BOOTSTRAP_PASSWORD || null, timezone: env.BOOTSTRAP_TIMEZONE ?? env.TZ ?? 'UTC' }
      : null,
    logLevel: env.LOG_LEVEL ?? 'info',
    offline: env.OFFLINE === 'true',
  };
}
