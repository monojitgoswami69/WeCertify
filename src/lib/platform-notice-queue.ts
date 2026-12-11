import { neon } from '@neondatabase/serverless';
import { formatWhen, type BatchSchedule } from './batch-schedule';
import { env } from './env';
import { mailtrapConfigured, sendPlatformMail } from './platform-mail';
import { variedNoticeRetryDelayMs } from './notice-retry';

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

export interface NoticeStore {
  query<T>(text: string, params?: unknown[]): Promise<{ rows: T[] }>;
}

interface DueNotice {
  id: string;
  to_email: string;
  subject: string;
  body: string;
  attempt_count: number;
}

const CLAIM_SQL = `
  WITH picked AS (
    SELECT id FROM platform_notices
    WHERE status = 'queued' AND next_attempt_at <= now()
    ORDER BY created_at
    FOR UPDATE SKIP LOCKED
    LIMIT 1
  )
  UPDATE platform_notices AS notice
  SET attempt_count = notice.attempt_count + 1,
      next_attempt_at = now() + interval '2 minutes',
      updated_at = now()
  FROM picked
  WHERE notice.id = picked.id
  RETURNING notice.id, notice.to_email, notice.subject, notice.body, notice.attempt_count
`;

let appStore: NoticeStore | null = null;

function applicationStore(): NoticeStore {
  if (!env.DATABASE_URL) throw new Error('DATABASE_URL is not set.');
  if (!appStore) {
    const client = neon(env.DATABASE_URL);
    appStore = {
      async query<T>(text: string, params: unknown[] = []): Promise<{ rows: T[] }> {
        const rows = await client.query(text, params);
        return { rows: rows as T[] };
      },
    };
  }
  return appStore;
}

export async function enqueuePlatformNoticeOn(store: NoticeStore, to: string, subject: string, body: string): Promise<void> {
  try {
    await store.query(
      `INSERT INTO platform_notices (to_email, subject, body) VALUES ($1, $2, $3)`,
      [to, subject, body]
    );
  } catch (error) {
    console.warn(JSON.stringify({
      tag: 'platform-mail',
      message: 'Could not queue a platform notice',
      error: error instanceof Error ? error.name : 'unknown',
    }));
  }
}

export async function enqueuePlatformNotice(to: string, subject: string, body: string): Promise<void> {
  await enqueuePlatformNoticeOn(applicationStore(), to, subject, body);
}

export async function sendAccountNotice(to: string, kind: AccountNotice): Promise<void> {
  await enqueuePlatformNotice(to, SUBJECTS[kind], accountBody(kind));
}

export async function sendBatchQueuedNotice(to: string, schedule: BatchSchedule, certificates: number): Promise<void> {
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
  const subject = 'Your WeCertify batch has started';
  const text = [
    'The worker is sending your certificates now.',
    `Certificates in this batch: ${certificates}.`,
    `Estimated completion: ${formatWhen(finishesAt)}.`,
  ].join('\n');
  if (store) await enqueuePlatformNoticeOn(store, to, subject, text);
  else await enqueuePlatformNotice(to, subject, text);
}

export async function deliverDueNotices(store: NoticeStore, limit = 5): Promise<number> {
  if (!mailtrapConfigured()) return 0;
  let sent = 0;
  for (let n = 0; n < limit; n += 1) {
    const claimed = await store.query<DueNotice>(CLAIM_SQL);
    const notice = claimed.rows[0];
    if (!notice) break;
    const ok = await sendPlatformMail(notice.to_email, notice.subject, notice.body);
    if (ok) {
      await store.query(
        `UPDATE platform_notices SET status = 'sent', sent_at = now(), last_error = null, updated_at = now() WHERE id = $1 AND status = 'queued'`,
        [notice.id]
      );
      sent += 1;
      continue;
    }
    const delayMs = variedNoticeRetryDelayMs(notice.attempt_count, 0.25);
    await store.query(
      `UPDATE platform_notices
       SET next_attempt_at = now() + ($2::int * interval '1 millisecond'),
           last_error = $3,
           updated_at = now()
       WHERE id = $1 AND status = 'queued'`,
      [notice.id, delayMs, 'Mailtrap did not accept this notice']
    );
  }
  return sent;
}
