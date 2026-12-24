/**
 * Server-side environment contract.
 *
 * Single source of truth for every configuration value the server reads.
 * Each value is validated when its feature reads it. Blank optional settings
 * are treated as absent and unrelated configuration cannot break public reads.
 *
 * Server-only. Client code keeps reading process.env.NEXT_PUBLIC_* directly
 * (those are inlined at build time and must not pull this module into the
 * browser bundle).
 */
import { z } from 'zod';
import { serviceOrigin } from './env-values';

const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),

  // Core infrastructure
  DATABASE_URL: z.string().min(1).optional(),
  JWT_SECRET: z.string().optional(),
  BETTER_AUTH_SECRET: z.string().optional(),
  ADMIN_EMAIL: z.string().trim().toLowerCase().pipe(z.string().email()).optional(),
  AUTH_PASSWORD: z.string().optional(),

  // Google OAuth
  GOOGLE_CLIENT_ID: z.string().optional(),
  GOOGLE_CLIENT_SECRET: z.string().optional(),
  WORKER_OAUTH_TOKEN_URL: z.url().optional(),
  WORKER_OAUTH_USERINFO_URL: z.url().optional(),
  GMAIL_TOKEN_ENCRYPTION_KEY: z.string().optional(),
  NEXT_PUBLIC_GOOGLE_CLIENT_ID: z.string().optional(),

  // Networking
  TRUSTED_PROXY_COUNT: z.coerce.number().int().min(0).default(1),

  // Branding
  ISSUED_BY: z.string().optional(),
  NEXT_PUBLIC_ISSUED_BY: z.string().optional(),
  NEXT_PUBLIC_APP_URL: serviceOrigin.default(process.env.NODE_ENV === 'production' ? 'https://wecertify.tech' : 'http://localhost:3000'),
  VERIFY_MAINTENANCE: z.enum(['true', 'false']).default('false').transform((value) => value === 'true'),

  // Cloudflare R2 object storage (optional; falls back to inline Postgres data URLs <= 3 MB when unset)
  R2_ACCOUNT_ID: z.string().min(1).optional(),
  R2_BUCKET: z.string().min(1).optional(),
  R2_PUBLIC_BASE_URL: z.string().url().optional(),
  R2_PREVIOUS_PUBLIC_BASE_URL: z.url().optional(),
  R2_PRIVATE_READS: z.enum(['true','false']).default('false').transform(v => v === 'true'),
  R2_ACCESS_KEY_ID: z.string().min(1).optional(),
  R2_SECRET_ACCESS_KEY: z.string().min(1).optional(),

  // Background mail worker rollout (explicit opt-in; shared worker API key)
  ENABLE_BACKGROUND_MAIL_WORKER: z.enum(['true', 'false']).default('false').transform((value) => value === 'true'),
  WECERTIFY_WORKER_API_KEY: z.string().optional(),
  // Origin of the worker listener, with no path. Unset skips calls to the worker.
  WORKER_URL: serviceOrigin.optional(),
  WORKER_PUBLIC_URL: serviceOrigin.optional(),
  WECERTIFY_HANDOFF_KEY: z.string().regex(/^[\da-f]{64}$/i).optional(),
  WECERTIFY_PREVIOUS_HANDOFF_KEY: z.string().regex(/^[\da-f]{64}$/i).optional(),
});

export type Env = z.infer<typeof envSchema>;

const values = new Map<string, { raw: string | undefined; value: unknown }>();

/**
 * Validated environment. Throws a descriptive error on first access when the
 * configuration is invalid — routes surface this as a 500 with the reason.
 */
export const env: Env = new Proxy({} as Env, {
  get(_target, key: keyof Env) {
    if (!Object.hasOwn(envSchema.shape, key)) return undefined;
    const raw = process.env[key];
    const cached = values.get(key);
    if (cached && cached.raw === raw) return cached.value;
    const parsed = envSchema.shape[key].safeParse(raw?.trim() ? raw : undefined);
    if (!parsed.success) throw new Error(`Invalid configuration for ${key}. Check the environment example.`);
    values.set(key, { raw, value: parsed.data });
    return parsed.data;
  },
});

export function isProduction(): boolean {
  return env.NODE_ENV === 'production';
}

export function isDevelopment(): boolean {
  return env.NODE_ENV === 'development';
}

/** The Google OAuth client id, accepting either the public or server-only name. */
export function googleClientId(): string {
  if (env.GOOGLE_CLIENT_ID && env.NEXT_PUBLIC_GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_ID !== env.NEXT_PUBLIC_GOOGLE_CLIENT_ID) throw new Error('Google client IDs must match.');
  return env.GOOGLE_CLIENT_ID || env.NEXT_PUBLIC_GOOGLE_CLIENT_ID || '';
}

/**
 * Production startup assertions. Called lazily by the features that need each
 * variable, so a missing optional feature (e.g. Gmail) degrades gracefully
 * while a truly broken required setup fails loudly with one message.
 */
export function assertProductionConfig(): void {
  if (!isProduction()) return;
  const problems: string[] = [];
  if (!env.JWT_SECRET || env.JWT_SECRET.length < 32) {
    problems.push('JWT_SECRET must be set to at least 32 characters in production');
  }
  if (env.BETTER_AUTH_SECRET !== undefined && env.BETTER_AUTH_SECRET.length < 32) {
    problems.push('BETTER_AUTH_SECRET must be set to at least 32 characters when configured in production');
  }
  if (!env.DATABASE_URL) problems.push('DATABASE_URL must be set in production');
  if (problems.length > 0) {
    throw new Error(`Refusing to run with an insecure production configuration:\n  ${problems.join('\n  ')}`);
  }
}
