export interface Config {
  databaseUrl: string;
  port: number;
  host: string;
  /** externally visible base URL, e.g. https://metabolism.example.com */
  publicUrl: string;
  /** Secure cookies (true unless PUBLIC_URL is plain http) */
  cookieSecure: boolean;
  /** USDA FDC API key for barcode lookups; optional (the proxy may inject it) */
  fdcApiKey: string | null;
  /** allow outbound barcode lookups (FDC API, Open Food Facts) */
  enableLookups: boolean;
  sessionTtlDays: number;
  logLevel: string;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const databaseUrl = env.DATABASE_URL;
  if (!databaseUrl) throw new Error("DATABASE_URL is required");
  const publicUrl = (env.PUBLIC_URL ?? "http://localhost:8080").replace(/\/$/, "");
  return {
    databaseUrl,
    port: Number(env.PORT ?? 8080),
    host: env.HOST ?? "0.0.0.0",
    publicUrl,
    cookieSecure: env.COOKIE_SECURE ? env.COOKIE_SECURE === "true" : publicUrl.startsWith("https://"),
    fdcApiKey: env.FDC_API_KEY || null,
    enableLookups: (env.ENABLE_LOOKUPS ?? "true") === "true",
    sessionTtlDays: Number(env.SESSION_TTL_DAYS ?? 30),
    logLevel: env.LOG_LEVEL ?? "info",
  };
}
