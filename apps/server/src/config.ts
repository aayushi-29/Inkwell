import { randomUUID } from 'node:crypto';
import { z } from 'zod';

const schema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().default(4000),
  HOST: z.string().default('0.0.0.0'),
  DATABASE_URL: z.string().default('postgres://inkwell:inkwell@localhost:5432/inkwell'),
  REDIS_URL: z.string().default('redis://localhost:6379'),
  JWT_SECRET: z.string().min(32).default('dev-only-secret-change-me-dev-only-secret'),
  CORS_ORIGIN: z.string().default('http://localhost:5173'),
  NODE_ID: z.string().default(() => `node-${randomUUID().slice(0, 8)}`),
  LOG_LEVEL: z.string().default('info'),
  /** Group commit: flush a document's buffered updates at least this often. */
  FLUSH_INTERVAL_MS: z.coerce.number().int().default(100),
  FLUSH_MAX_UPDATES: z.coerce.number().int().default(200),
  /** Compact a document once its log has more rows than this. */
  COMPACT_THRESHOLD: z.coerce.number().int().default(100),
  /** Keep a document in memory this long after its last client leaves. */
  UNLOAD_AFTER_MS: z.coerce.number().int().default(30_000),
  PING_INTERVAL_MS: z.coerce.number().int().default(30_000),
  /** Requests per minute per IP on sign up and log in. */
  AUTH_RATE_LIMIT: z.coerce.number().int().default(20),
  /** Failed sign ins per account (any IP) before the account is locked. */
  LOGIN_MAX_FAILS: z.coerce.number().int().default(5),
  LOGIN_LOCK_SECONDS: z.coerce.number().int().default(900),
  /** Comma separated emails that become admins when they sign up. */
  ADMIN_EMAILS: z.string().default(''),
  /** How long a server may reuse an account's session check. Revocations clear it at once via Redis. */
  SESSION_CACHE_MS: z.coerce.number().int().min(0).default(5000),
  /** Browser origins allowed to open a WebSocket. Defaults to CORS_ORIGIN. */
  WS_ALLOWED_ORIGINS: z.string().optional(),
  /**
   * When set, the server also serves the built web app (apps/web/dist) from
   * this directory, so one process can answer the API, the WebSocket and the
   * static site on one port. Used for single-instance hosts (Render, Fly)
   * that don't run the Nginx gateway in deploy/nginx. Unset by default, so
   * the docker-compose / Kubernetes path (web served by Nginx) is unchanged.
   */
  STATIC_DIR: z.string().optional(),
  /**
   * Which proxies may set X-Forwarded-For (Fastify trustProxy). Default: only
   * private and loopback addresses, i.e. our own gateway. Never "true", which
   * would let any client pick its own IP and dodge per-IP rate limits.
   */
  TRUST_PROXY: z.string().default('loopback,linklocal,uniquelocal'),
  /**
   * Resend (https://resend.com) API key for sending password-reset emails.
   * When unset, no email is sent: the forgot-password endpoint instead hands
   * the reset link back in its response, so the feature still works end to
   * end without any email provider configured.
   */
  RESEND_API_KEY: z.string().optional(),
  MAIL_FROM: z.string().default('Inkwell <onboarding@resend.dev>'),
  /** Base URL used to build links in emails (reset-password, etc). Defaults to the first CORS origin. */
  APP_ORIGIN: z.string().optional(),
});

export type Config = z.infer<typeof schema>;

export function loadConfig(env: NodeJS.ProcessEnv = process.env, overrides: Partial<Config> = {}): Config {
  const cfg = { ...schema.parse(env), ...overrides };
  if (cfg.NODE_ENV === 'production' && cfg.JWT_SECRET.startsWith('dev-only')) {
    throw new Error('JWT_SECRET must be set in production');
  }
  return cfg;
}

export function listOf(s: string | undefined): string[] {
  return (s ?? '').split(',').map((x) => x.trim()).filter(Boolean);
}

/** Where to send someone for a link in an email: APP_ORIGIN, else the first allowed CORS origin. */
export function appOrigin(cfg: Config): string {
  return (cfg.APP_ORIGIN || listOf(cfg.CORS_ORIGIN)[0] || 'http://localhost:5173').replace(/\/+$/, '');
}
