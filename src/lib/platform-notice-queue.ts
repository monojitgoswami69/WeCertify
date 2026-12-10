import { neon } from '@neondatabase/serverless';
import { env } from './env';
import { mailtrapConfigured, sendPlatformMail } from './platform-mail';
import { variedNoticeRetryDelayMs } from './notice-retry';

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
    await deliverDueNotices(store, 5);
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
