import { env } from './env';
import type { MailAttachmentOption } from './mail-formats';

export interface MailFormatReport {
  option: MailAttachmentOption;
  pngBytes: number;
  pdfBytes: number;
  combinedBytes: number;
  limitBytes: number;
  exportScale: number;
  hasQr: boolean;
}

function workerOrigin(): string | null {
  if (!env.WORKER_URL) return null;
  return new URL(env.WORKER_URL).origin;
}

export function mailFormatCheckConfigured(): boolean {
  return Boolean(workerOrigin() && env.WECERTIFY_WORKER_API_KEY);
}

export async function requestMailFormat(eventId: string, userId: string): Promise<MailFormatReport> {
  const origin = workerOrigin();
  if (!origin || !env.WECERTIFY_WORKER_API_KEY) {
    throw new Error('Attachment sizing is not configured.');
  }
  const response = await fetch(`${origin}/internal/mail-format`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${env.WECERTIFY_WORKER_API_KEY}`,
    },
    body: JSON.stringify({ eventId, userId }),
    signal: AbortSignal.timeout(60_000),
  });
  const body = await response.json().catch(() => null) as MailFormatReport & { detail?: string } | null;
  if (!response.ok || !body || typeof body.option !== 'string') {
    throw new Error(body?.detail || 'Could not measure this certificate.');
  }
  return body;
}
