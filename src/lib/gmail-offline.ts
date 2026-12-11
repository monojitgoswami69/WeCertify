import { env, googleClientId } from './env';

export const GMAIL_SEND_SCOPE = 'https://www.googleapis.com/auth/gmail.send';
export const GMAIL_REFRESH_TTL_MS = 7 * 24 * 60 * 60 * 1000;

export interface GmailTokenEndpoints {
  tokenUrl: string;
  userinfoUrl: string;
  clientId: string;
  clientSecret: string;
}

export function gmailTokenEndpoints(): GmailTokenEndpoints {
  return {
    tokenUrl: env.NODE_ENV !== 'production' && env.WORKER_OAUTH_TOKEN_URL || 'https://oauth2.googleapis.com/token',
    userinfoUrl: env.NODE_ENV !== 'production' && env.WORKER_OAUTH_USERINFO_URL || 'https://www.googleapis.com/oauth2/v3/userinfo',
    clientId: googleClientId(),
    clientSecret: env.GOOGLE_CLIENT_SECRET ?? '',
  };
}

export type GmailGrantResult =
  | { ok: true; refreshToken: string; accessToken: string; expiresInSec: number }
  | { ok: false; message: string; temporary?: boolean };

async function readTokenResponse(response: Response): Promise<{
  accessToken: string;
  expiresInSec: number;
  refreshToken: string;
  scope: string;
} | null> {
  const body = await response.json().catch(() => null) as {
    access_token?: unknown;
    expires_in?: unknown;
    refresh_token?: unknown;
    scope?: unknown;
  } | null;
  if (!response.ok || !body) return null;
  const accessToken = typeof body.access_token === 'string' ? body.access_token : '';
  const expiresInSec = typeof body.expires_in === 'number' && body.expires_in > 0 ? body.expires_in : 0;
  const refreshToken = typeof body.refresh_token === 'string' ? body.refresh_token : '';
  const scope = typeof body.scope === 'string' ? body.scope : '';
  if (!accessToken || !expiresInSec) return null;
  return { accessToken, expiresInSec, refreshToken, scope };
}

async function identityMatches(params: GmailTokenEndpoints & { accessToken: string; expectedEmail: string; fetchImpl: typeof fetch }): Promise<boolean> {
  const response = await params.fetchImpl(params.userinfoUrl, {
    headers: { Authorization: `Bearer ${params.accessToken}` },
    redirect: 'error',
    signal: AbortSignal.timeout(10_000),
  });
  const identity = await response.json().catch(() => null) as { email?: unknown; email_verified?: unknown } | null;
  return response.ok
    && identity?.email_verified === true
    && typeof identity.email === 'string'
    && identity.email.trim().toLowerCase() === params.expectedEmail.trim().toLowerCase();
}

export async function exchangeOfflineAuthorization(params: GmailTokenEndpoints & {
  code: string;
  codeVerifier: string;
  redirectUri: string;
  expectedEmail: string;
  fetchImpl?: typeof fetch;
}): Promise<GmailGrantResult> {
  const fetchImpl = params.fetchImpl ?? fetch;
  if (!params.clientId || !params.clientSecret) {
    return { ok: false, message: 'Gmail authorization is not configured.' };
  }
  const response = await fetchImpl(params.tokenUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'authorization_code',
      client_id: params.clientId,
      client_secret: params.clientSecret,
      code: params.code,
      code_verifier: params.codeVerifier,
      redirect_uri: params.redirectUri,
    }),
    redirect: 'error',
    signal: AbortSignal.timeout(15_000),
  }).catch(() => null);
  if (!response) return { ok: false, message: 'Could not reach Google to exchange authorization. Re-authorize to resume.' };
  const token = await readTokenResponse(response);
  if (!token || !token.refreshToken || !token.scope.split(/\s+/).includes(GMAIL_SEND_SCOPE)) {
    return { ok: false, message: 'Google did not return a Gmail sending grant. Re-authorize to resume.' };
  }
  const matches = await identityMatches({ ...params, accessToken: token.accessToken, fetchImpl }).catch(() => false);
  if (!matches) {
    return { ok: false, message: `Authorized Google account did not match issuer account ${params.expectedEmail}. Re-authorize with that account.` };
  }
  return { ok: true, refreshToken: token.refreshToken, accessToken: token.accessToken, expiresInSec: token.expiresInSec };
}

export async function refreshOfflineAccess(params: GmailTokenEndpoints & {
  refreshToken: string;
  fetchImpl?: typeof fetch;
}): Promise<GmailGrantResult> {
  const fetchImpl = params.fetchImpl ?? fetch;
  const response = await fetchImpl(params.tokenUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'refresh_token',
      client_id: params.clientId,
      client_secret: params.clientSecret,
      refresh_token: params.refreshToken,
    }),
    redirect: 'error',
    signal: AbortSignal.timeout(15_000),
  }).catch(() => null);
  if (!response || response.status >= 500 || response.status === 429 || response.status === 408) {
    await response?.body?.cancel().catch(() => {});
    return { ok: false, temporary: true, message: 'Google authorization is temporarily unavailable. The worker will retry.' };
  }
  const token = await readTokenResponse(response);
  if (!token) return { ok: false, message: 'Gmail refresh grant is no longer valid. Re-authorize to resume.' };
  return {
    ok: true,
    refreshToken: token.refreshToken || params.refreshToken,
    accessToken: token.accessToken,
    expiresInSec: token.expiresInSec,
  };
}
