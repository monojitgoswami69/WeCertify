import { afterEach, expect, it, vi } from 'vitest';
import { gmailConfigured } from './google-token-store';

afterEach(() => { vi.unstubAllEnvs(); });

it('requires a 32-byte hex key for browser Gmail even when Google sign-in is configured', () => {
  vi.stubEnv('GOOGLE_CLIENT_ID', undefined);
  vi.stubEnv('NEXT_PUBLIC_GOOGLE_CLIENT_ID', 'fixture.apps.googleusercontent.com');
  vi.stubEnv('GOOGLE_CLIENT_SECRET', 'fixture');
  for (const key of [undefined, '', 'a'.repeat(63), 'z'.repeat(64)]) {
    vi.stubEnv('GMAIL_TOKEN_ENCRYPTION_KEY', key);
    expect(gmailConfigured()).toBe(false);
  }
  vi.stubEnv('GMAIL_TOKEN_ENCRYPTION_KEY', 'ab'.repeat(32));
  expect(gmailConfigured()).toBe(true);
  vi.stubEnv('GOOGLE_CLIENT_SECRET', '');
  expect(gmailConfigured()).toBe(false);
});
