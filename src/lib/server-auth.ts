import crypto from 'node:crypto';
import { NextResponse } from 'next/server';
import { env, isProduction } from './env';
import { getAuth, getAuthSecret } from './auth';

const DEV_JWT_SECRET = 'certify_dev_only_insecure_jwt_secret';
const DEV_AUTH_PASSWORD = 'admin123';
const MIN_SECRET_LENGTH = 32;

let warnedInsecureDefaults = false;
function warnInsecureDefaultsOnce() {
  if (warnedInsecureDefaults) return;
  warnedInsecureDefaults = true;
  console.warn(
    '[security] JWT_SECRET or AUTH_PASSWORD is not fully configured; using an insecure development default.'
  );
}

/**
 * Resolved lazily (not at module load) so `next build` works without secrets,
 * while production requests fail closed when the secret is missing or weak.
 */
function getJwtSecret(): string {
  const secret = env.JWT_SECRET;
  if (secret && secret.length >= MIN_SECRET_LENGTH) return secret;
  if (isProduction()) {
    throw new Error(`JWT_SECRET must be set to at least ${MIN_SECRET_LENGTH} characters in production`);
  }
  warnInsecureDefaultsOnce();
  return secret || DEV_JWT_SECRET;
}

/** The one address that is the admin. Compared case-insensitively. */
export function getAdminEmail(): string | null {
  const email = env.ADMIN_EMAIL;
  if (!email || !email.includes('@')) return null;
  return email;
}

export function isAdminEmail(email: string | null | undefined): boolean {
  const admin = getAdminEmail();
  if (!admin || !email) return false;
  return email.trim().toLowerCase() === admin;
}

/**
 * Password sign-in is only for the admin address. Returns null when it is not
 * configured, and in production when the password is still the well-known default.
 */
export function getPasswordCredentials(): { email: string; password: string } | null {
  const email = getAdminEmail();
  if (!email) return null;

  const password = env.AUTH_PASSWORD;
  if (password) {
    if (isProduction() && password === DEV_AUTH_PASSWORD) return null;
    return { email, password };
  }
  if (isProduction()) return null;
  warnInsecureDefaultsOnce();
  return { email, password: DEV_AUTH_PASSWORD };
}

export interface VerifiedSession {
  userId: string;
  issuedAt: number | null;
  issuedAtMs: number | null;
  token: string;
}

export const SESSION_COOKIE_NAME = 'certify_session';
const SESSION_COOKIE_MAX_AGE = 7 * 24 * 60 * 60;

function sessionCookieNames(): string[] {
  return [SESSION_COOKIE_NAME, `__Secure-${SESSION_COOKIE_NAME}`];
}

function readCookie(request: Request, names: string[]): string | null {
  const raw = request.headers.get('cookie');
  if (!raw) return null;
  for (const part of raw.split(';')) {
    const eq = part.indexOf('=');
    if (eq === -1) continue;
    if (names.includes(part.slice(0, eq).trim())) {
      return part.slice(eq + 1).trim() || null;
    }
  }
  return null;
}

function readSessionCookie(request: Request): string | null {
  return readCookie(request, sessionCookieNames());
}

function cookieAttributes(rememberMe: boolean): string {
  const secure = isProduction() ? '; Secure' : '';
  const maxAge = rememberMe ? `; Max-Age=${SESSION_COOKIE_MAX_AGE}` : '';
  return `; Path=/; SameSite=Lax; HttpOnly${secure}${maxAge}`;
}

function activeSessionCookieName(): string {
  return isProduction() ? `__Secure-${SESSION_COOKIE_NAME}` : SESSION_COOKIE_NAME;
}

function signedSessionCookieValue(token: string): string {
  const signature = crypto.createHmac('sha256', getAuthSecret()).update(token).digest('base64');
  return encodeURIComponent(`${token}.${signature}`);
}

/** Creates a Better Auth session row and writes the signed HttpOnly cookie. */
export async function appendSessionCookie(
  response: NextResponse,
  request: Request,
  userId: string,
  rememberMe: boolean
): Promise<void> {
  const auth = getAuth();
  const ctx = await auth.$context;
  const session = await ctx.internalAdapter.createSession(userId, !rememberMe, {
    ipAddress: request.headers.get('x-forwarded-for')?.split(',')[0]?.trim() || '',
    userAgent: request.headers.get('user-agent') || '',
  });
  response.headers.append(
    'Set-Cookie',
    `${activeSessionCookieName()}=${signedSessionCookieValue(session.token)}${cookieAttributes(rememberMe)}`
  );
}

export function clearSessionCookie(response: NextResponse): void {
  for (const name of sessionCookieNames()) {
    const secure = name.startsWith('__Secure-') || isProduction() ? '; Secure' : '';
    response.headers.append(
      'Set-Cookie',
      `${name}=; Path=/; SameSite=Lax; HttpOnly${secure}; Max-Age=0`
    );
  }
}

/** Loads the Better Auth session for this request. Profile data comes from the database. */
export async function getSessionFromRequest(request: Request): Promise<VerifiedSession | null> {
  if (!readSessionCookie(request) || !env.DATABASE_URL) return null;
  try {
    const result = await getAuth().api.getSession({ headers: request.headers });
    if (!result?.user?.id || !result.session?.token) return null;
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(result.user.id)) {
      return null;
    }
    const createdAt = result.session.createdAt ? new Date(result.session.createdAt).getTime() : null;
    return {
      userId: result.user.id,
      issuedAt: createdAt === null ? null : Math.floor(createdAt / 1000),
      issuedAtMs: createdAt,
      token: result.session.token,
    };
  } catch {
    return null;
  }
}

export async function deleteSessionsForUser(userId: string): Promise<void> {
  const ctx = await getAuth().$context;
  await ctx.internalAdapter.deleteUserSessions(userId);
}

/**
 * CSRF guard for state-changing requests. Browser callers send the
 * `X-Certify-Request` custom header, which cross-site pages cannot add
 * without a CORS preflight this app never grants. Bearer-authenticated
 * callers carry no ambient credential, so they are inherently CSRF-safe.
 */
export function mutationAllowed(request: Request): boolean {
  if (request.headers.get('x-certify-request') === '1') return true;
  return !readSessionCookie(request) && Boolean(request.headers.get('authorization')?.match(/^bearer\s+\S+$/i));
}

export function forbiddenCsrfResponse(): NextResponse {
  return NextResponse.json({ detail: 'Missing anti-CSRF request header' }, { status: 403 });
}

export function unauthorizedResponse(message = 'Unauthorized'): NextResponse {
  return NextResponse.json({ detail: message }, { status: 401 });
}

export type TemplateAssetKind = 'preview' | 'full';

/** Computes a 32-char lowercase hex content-version digest matching Postgres `md5()`. */
export function templateImageDigestHex(dataUrl: string): string {
  return crypto.createHash('md5').update(dataUrl).digest('hex');
}

export function signTemplateAssetParams(
  eventId: string,
  kind: TemplateAssetKind,
  versionHex: string
): string {
  return crypto
    .createHmac('sha256', getJwtSecret())
    .update(`verify-template:v1:${eventId.toLowerCase()}:${kind}:${versionHex.toLowerCase()}`)
    .digest('hex');
}

export function verifyTemplateAssetParams(
  eventId: string,
  kind: TemplateAssetKind,
  versionHex: string,
  sig: string
): boolean {
  if (!/^[0-9a-f]{32}$/i.test(versionHex) || !/^[0-9a-f]{64}$/i.test(sig)) {
    return false;
  }
  const expected = signTemplateAssetParams(eventId, kind, versionHex);
  return crypto.timingSafeEqual(Buffer.from(expected, 'hex'), Buffer.from(sig, 'hex'));
}

export function buildSignedTemplateAssetUrl(
  eventId: string,
  kind: TemplateAssetKind,
  versionHex: string
): string {
  const normalizedEventId = eventId.toLowerCase();
  const normalizedVersion = versionHex.toLowerCase();
  const sig = signTemplateAssetParams(normalizedEventId, kind, normalizedVersion);
  return `/api/verify/template/${encodeURIComponent(normalizedEventId)}?kind=${kind}&v=${normalizedVersion}&sig=${sig}`;
}
export function changedAccountResponse(request: Request, userId: string) {
  const expected = request.headers.get('X-Certify-Account');
  return expected && expected !== userId
    ? NextResponse.json({ detail: 'Your signed-in account changed. Reload this workspace.' }, { status: 409 }) : null;
}
