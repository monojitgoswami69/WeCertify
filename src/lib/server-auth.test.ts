import { describe, it, expect, vi } from 'vitest';
import {
  buildSignedTemplateAssetUrl,
  getSessionFromRequest,
  mutationAllowed,
  signTemplateAssetParams,
  templateImageDigestHex,
  verifyTemplateAssetParams,
} from './server-auth';

const USER_ID = '00000000-0000-4000-8000-000000000001';

vi.mock('./auth', () => ({
  getAuthSecret: () => 'certify_dev_only_insecure_jwt_secret',
  getAuth: () => ({
    api: {
      getSession: async ({ headers }: { headers: Headers }) => {
        const cookie = headers.get('cookie') || '';
        if (cookie.includes('certify_session=valid-session')) {
          return {
            user: { id: USER_ID },
            session: { token: 'valid-session', createdAt: new Date('2026-01-01T00:00:00.000Z') },
          };
        }
        return null;
      },
    },
  }),
}));

vi.mock('./env', async () => {
  const actual = await vi.importActual<typeof import('./env')>('./env');
  return {
    ...actual,
    env: new Proxy(actual.env, {
      get(target, key, receiver) {
        if (key === 'DATABASE_URL') return 'postgres://test';
        return Reflect.get(target, key, receiver);
      },
    }),
  };
});

function requestWith(headers: Record<string, string>): Request {
  return new Request('https://app.example/api/x', { headers });
}

describe('session transport', () => {
  it('reads a Better Auth session from the HttpOnly session cookie', async () => {
    const session = await getSessionFromRequest(
      requestWith({ cookie: `other=x; certify_session=valid-session; more=y` })
    );
    expect(session?.userId).toBe(USER_ID);
  });

  it('returns null with no credential, a garbage cookie, or a foreign cookie', async () => {
    expect(await getSessionFromRequest(requestWith({}))).toBeNull();
    expect(await getSessionFromRequest(requestWith({ cookie: 'certify_session=not-a-session' }))).toBeNull();
    expect(await getSessionFromRequest(requestWith({ cookie: 'session=abc' }))).toBeNull();
  });
});

describe('mutationAllowed (CSRF guard)', () => {
  it('allows requests carrying the custom anti-CSRF header', () => {
    expect(mutationAllowed(requestWith({ 'x-certify-request': '1' }))).toBe(true);
  });

  it('allows bearer-authenticated callers (no ambient credential to forge)', () => {
    expect(mutationAllowed(requestWith({ Authorization: 'Bearer abc' }))).toBe(true);
  });

  it('rejects plain cross-site requests with no marker', () => {
    expect(mutationAllowed(requestWith({ cookie: 'certify_session=stolen-by-csrf' }))).toBe(false);
    expect(mutationAllowed(requestWith({
      cookie: 'certify_session=valid-cookie',
      Authorization: 'Bearer invalid-token',
    }))).toBe(false);
    expect(mutationAllowed(requestWith({ cookie: '__Secure-certify_session=stolen-by-csrf' }))).toBe(false);
    expect(mutationAllowed(requestWith({}))).toBe(false);
    expect(mutationAllowed(requestWith({ 'x-certify-request': '0' }))).toBe(false);
  });
});

describe('signed CDN template asset URLs', () => {
  const EVENT_UUID = '11111111-1111-4111-8111-111111111111';
  const digest = templateImageDigestHex('data:image/webp;base64,UklGRg==');

  it('builds verifiable signed URLs and rejects tampered parameters', () => {
    const url = buildSignedTemplateAssetUrl(EVENT_UUID, 'preview', digest);
    const parsed = new URL(`https://app.example${url}`);
    const sig = parsed.searchParams.get('sig') ?? '';

    expect(parsed.pathname).toBe(`/api/verify/template/${EVENT_UUID}`);
    expect(parsed.searchParams.get('kind')).toBe('preview');
    expect(parsed.searchParams.get('v')).toBe(digest);
    expect(verifyTemplateAssetParams(EVENT_UUID, 'preview', digest, sig)).toBe(true);

    expect(verifyTemplateAssetParams(EVENT_UUID, 'full', digest, sig)).toBe(false);
    expect(verifyTemplateAssetParams('22222222-2222-4222-8222-222222222222', 'preview', digest, sig)).toBe(false);
    expect(verifyTemplateAssetParams(EVENT_UUID, 'preview', '0'.repeat(32), sig)).toBe(false);
    expect(verifyTemplateAssetParams(EVENT_UUID, 'preview', digest, '0'.repeat(64))).toBe(false);
    expect(verifyTemplateAssetParams(EVENT_UUID, 'preview', 'bad', sig)).toBe(false);
    expect(sig).toBe(signTemplateAssetParams(EVENT_UUID, 'preview', digest));
  });
});
