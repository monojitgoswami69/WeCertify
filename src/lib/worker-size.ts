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

export class WorkerBusyError extends Error {}

export function mailFormatCheckConfigured(): boolean {
  return Boolean(env.WORKER_URL && env.WECERTIFY_WORKER_API_KEY);
}

export async function requestMailFormat(eventId: string, userId: string): Promise<MailFormatReport> {
  const origin = env.WORKER_URL;
  if (!origin || !env.WECERTIFY_WORKER_API_KEY) {
    throw new Error('Attachment sizing is not configured.');
  }
  const response = await fetch(`${origin}/internal/mail-format`, {
    method: 'POST',
    redirect: 'error',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${env.WECERTIFY_WORKER_API_KEY}`,
    },
    body: JSON.stringify({ eventId, userId }),
    signal: AbortSignal.timeout(60_000),
  });
  const body = await response.json().catch(() => null) as MailFormatReport & { detail?: string } | null;
  if (response.status === 503 && response.headers.get('X-WeCertify-Render-Busy') === '1') throw new WorkerBusyError('The worker is currently rendering another certificate.');
  if (!response.ok || !body || typeof body.option !== 'string') {
    throw new Error(body?.detail || 'Could not measure this certificate.');
  }
  return body;
}
