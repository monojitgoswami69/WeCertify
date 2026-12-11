import { z } from 'zod';

export function configuredValues(raw: NodeJS.ProcessEnv, keys: string[]) {
  return Object.fromEntries(keys.map((key) => [key, raw[key]?.trim() ? raw[key] : undefined]));
}

export const serviceOrigin = z.url().refine((value) => {
  const url = new URL(value);
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  return (url.protocol === 'https:' || (local && url.protocol === 'http:')) &&
    !url.username && !url.password && !url.search && !url.hash && url.pathname === '/';
}, 'Use an HTTPS origin without credentials, path, query, or fragment (HTTP is allowed on loopback).').transform(value => new URL(value).origin);
