/**
 * Platform notices to issuers. Certificate delivery stays on Gmail.
 * The app only inserts a durable queue row. The worker sends it through Mailtrap.
 */
import { formatWhen, type BatchSchedule } from './batch-schedule';
import type { NoticeStore } from './platform-notice-queue';

export type AccountNotice = 'access-granted' | 'issuance-enabled' | 'issuance-disabled' | 'access-removed';

const SUBJECTS: Record<AccountNotice, string> = {
  'access-granted': 'Your WeCertify account has been authorized',
  'issuance-enabled': 'Certificate sending is enabled on your WeCertify account',
  'issuance-disabled': 'Certificate sending is turned off on your WeCertify account',
  'access-removed': 'Your WeCertify access has been removed',
};

function accountBody(kind: AccountNotice): string {
  if (kind === 'access-granted') {
    return 'An administrator authorized your email address to sign in to WeCertify. You can sign in with Google using this address.';
  }
  if (kind === 'issuance-enabled') {
    return 'An administrator enabled certificate sending on your WeCertify account. You can issue certificates and send them from your Gmail account.';
  }
  if (kind === 'issuance-disabled') {
    return 'An administrator turned off certificate sending on your WeCertify account. You can still sign in. Issuing and mailing certificates is paused until an administrator enables it again.';
  }
  return 'An administrator removed your WeCertify access. You can no longer sign in with this address. Existing certificate links are unchanged.';
}

function mailtrapTarget(): { url: string; token: string; fromEmail: string; fromName: string } | null {
  const token = process.env.MAILTRAP_API_TOKEN?.trim();
  const fromEmail = process.env.MAILTRAP_FROM_EMAIL?.trim();
  if (!token || !fromEmail) return null;
  const fromName = process.env.MAILTRAP_FROM_NAME?.trim() || 'WeCertify';
  const inbox = process.env.MAILTRAP_INBOX_ID?.trim();
  const sandbox = process.env.MAILTRAP_SANDBOX === 'true';
  const url = sandbox
    ? (inbox ? `https://sandbox.api.mailtrap.io/api/send/${inbox}` : '')
    : 'https://send.api.mailtrap.io/api/send';
  if (!url) return null;
  return { url, token, fromEmail, fromName };
}

export function mailtrapConfigured(): boolean {
  return mailtrapTarget() !== null;
}

export async function sendPlatformMail(to: string, subject: string, text: string): Promise<boolean> {
  const target = mailtrapTarget();
  if (!target) return false;
  try {
    const response = await fetch(target.url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${target.token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        from: { email: target.fromEmail, name: target.fromName },
        to: [{ email: to }],
        subject,
        text,
        category: 'WeCertify',
      }),
      signal: AbortSignal.timeout(8_000),
    });
    if (!response.ok) {
      console.warn(JSON.stringify({ tag: 'platform-mail', message: 'Mailtrap rejected a notice', status: response.status }));
      return false;
    }
    return true;
  } catch (error) {
    console.warn(JSON.stringify({
      tag: 'platform-mail',
      message: 'Platform notice was not sent',
      error: error instanceof Error ? error.name : 'unknown',
    }));
    return false;
  }
}

export async function sendAccountNotice(to: string, kind: AccountNotice): Promise<void> {
  const { enqueuePlatformNotice } = await import('./platform-notice-queue.js');
  await enqueuePlatformNotice(to, SUBJECTS[kind], accountBody(kind));
}

export async function sendBatchQueuedNotice(to: string, schedule: BatchSchedule, certificates: number): Promise<void> {
  const { enqueuePlatformNotice } = await import('./platform-notice-queue.js');
  const place = schedule.startingNow
    ? 'Your batch is first in line and will start as soon as the worker picks it up.'
    : `Your batch is number ${schedule.position} in line. A batch already ahead of yours is using the worker, so this one waits.`;
  await enqueuePlatformNotice(
    to,
    schedule.startingNow ? 'Your WeCertify batch is first in line' : 'Your WeCertify batch is queued',
    [
      place,
      `Certificates in this batch: ${certificates}.`,
      `Estimated start: ${formatWhen(schedule.startsAt)}.`,
      `Estimated completion: ${formatWhen(schedule.finishesAt)}.`,
      'The estimate uses 55 certificates a minute, the steady Gmail sending pace. A Gmail pause or a very large template can make it longer.',
    ].join('\n')
  );
}

export async function sendBatchStartedNotice(to: string, finishesAt: Date, certificates: number, store?: NoticeStore): Promise<void> {
  const { enqueuePlatformNotice, enqueuePlatformNoticeOn } = await import('./platform-notice-queue.js');
  const subject = 'Your WeCertify batch has started';
  const text = [
    'The worker is sending your certificates now.',
    `Certificates in this batch: ${certificates}.`,
    `Estimated completion: ${formatWhen(finishesAt)}.`,
  ].join('\n');
  if (store) await enqueuePlatformNoticeOn(store, to, subject, text);
  else await enqueuePlatformNotice(to, subject, text);
}
