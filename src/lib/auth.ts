import { betterAuth } from 'better-auth';
import { drizzleAdapter } from '@better-auth/drizzle-adapter';
import { db } from './db';
import { accounts, sessions, users, verifications } from '../db/schema';
import { env, isProduction } from './env';

const DEV_AUTH_SECRET = 'certify_dev_only_insecure_jwt_secret';
const MIN_SECRET_LENGTH = 32;

let warnedInsecureDefaults = false;
function warnInsecureDefaultsOnce() {
  if (warnedInsecureDefaults) return;
  warnedInsecureDefaults = true;
  console.warn(
    '[security] BETTER_AUTH_SECRET or JWT_SECRET is not fully configured; using an insecure development default.'
  );
}

export function getAuthSecret(): string {
  const secret = env.BETTER_AUTH_SECRET || env.JWT_SECRET;
  if (secret && secret.length >= MIN_SECRET_LENGTH) return secret;
  if (isProduction()) {
    throw new Error(`BETTER_AUTH_SECRET or JWT_SECRET must be set to at least ${MIN_SECRET_LENGTH} characters in production`);
  }
  warnInsecureDefaultsOnce();
  return secret || DEV_AUTH_SECRET;
}

function createAuth() {
  return betterAuth({
    secret: getAuthSecret(),
    baseURL: env.NEXT_PUBLIC_APP_URL,
    trustedOrigins: [env.NEXT_PUBLIC_APP_URL],
    database: drizzleAdapter(db, {
      provider: 'pg',
      transaction: false,
      schema: {
        users,
        session: sessions,
        account: accounts,
        verification: verifications,
      },
    }),
    emailAndPassword: {
      enabled: false,
      disableSignUp: true,
    },
    user: {
      modelName: 'users',
      fields: {
        image: 'picture',
      },
      additionalFields: {
        role: { type: 'string', defaultValue: 'user', input: false },
        issuedByName: { type: 'string', required: false, input: false },
        googleSubject: { type: 'string', required: false, input: false },
        sessionsValidAfter: { type: 'date', required: false, input: false },
      },
    },
    session: {
      modelName: 'session',
      expiresIn: 60 * 60 * 24 * 7,
      updateAge: 60 * 60 * 24,
    },
    account: {
      modelName: 'account',
    },
    verification: {
      modelName: 'verification',
    },
    advanced: {
      useSecureCookies: isProduction(),
      database: {
        generateId: 'uuid',
      },
      cookies: {
        session_token: {
          name: 'certify_session',
        },
      },
    },
  });
}

type CertifyAuth = ReturnType<typeof createAuth>;

const globalForAuth = globalThis as unknown as {
  certifyAuth?: CertifyAuth;
  certifyAuthSecret?: string;
};

export function getAuth(): CertifyAuth {
  const secret = getAuthSecret();
  if (!globalForAuth.certifyAuth || globalForAuth.certifyAuthSecret !== secret) {
    globalForAuth.certifyAuth = createAuth();
    globalForAuth.certifyAuthSecret = secret;
  }
  return globalForAuth.certifyAuth;
}
