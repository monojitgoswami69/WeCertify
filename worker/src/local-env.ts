import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';

/** Fill keys that are not already set. Existing process env wins. */
export function loadEnvFile(file: string, env: NodeJS.ProcessEnv = process.env): void {
  if (!existsSync(file)) return;
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq < 1) continue;
    const key = trimmed.slice(0, eq).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key) || env[key] !== undefined) continue;
    let value = trimmed.slice(eq + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    env[key] = value;
  }
}

/** Prefer worker/.env when the process is started from the repo root. */
export function loadLocalWorkerEnv(env: NodeJS.ProcessEnv = process.env, cwd = process.cwd()): void {
  const dedicated = resolve(cwd, 'worker/.env');
  loadEnvFile(existsSync(dedicated) ? dedicated : resolve(cwd, '.env'), env);
}
