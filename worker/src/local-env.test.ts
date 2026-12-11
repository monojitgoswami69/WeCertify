import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { loadEnvFile, loadLocalWorkerEnv } from './local-env.js';

it('loads a dedicated worker env without overriding variables already set', () => {
  const dir = mkdtempSync(join(tmpdir(), 'wecertify-worker-env-'));
  mkdirSync(join(dir, 'worker'));
  writeFileSync(join(dir, '.env'), 'FROM_APP=1\nWECERTIFY_WORKER_API_KEY=app\n');
  writeFileSync(join(dir, 'worker/.env'), 'WECERTIFY_WORKER_API_KEY=worker\nWORKER_SIZE_PORT=8081\n# comment\n');
  const env: NodeJS.ProcessEnv = { FROM_APP: '1' };
  loadLocalWorkerEnv(env, dir);
  expect(env.FROM_APP).toBe('1');
  expect(env.WECERTIFY_WORKER_API_KEY).toBe('worker');
  expect(env.WORKER_SIZE_PORT).toBe('8081');

  const local: NodeJS.ProcessEnv = {};
  loadEnvFile(join(dir, '.env'), local);
  expect(local.WECERTIFY_WORKER_API_KEY).toBe('app');
});
