import type pg from 'pg';
import { mailtrapConfigured, sendPlatformMail } from '../../src/lib/platform-mail.js';
import { variedNoticeRetryDelayMs } from '../../src/lib/notice-retry.js';

export async function deliverPoolNotices(pool: pg.Pool): Promise<number> {
  if (!mailtrapConfigured()) return 0;
  let delivered = 0;
  for (let i = 0; i < 5; i++) {
    const { rows: [notice] } = await pool.query<{
      id: string; to_email: string; subject: string; body: string; attempt_count: number;
    }>(`WITH picked AS (
      SELECT id FROM platform_notices WHERE status='queued' AND next_attempt_at <= now()
      ORDER BY created_at,id FOR UPDATE SKIP LOCKED LIMIT 1
    ) UPDATE platform_notices n SET attempt_count=n.attempt_count+1,
      next_attempt_at=now()+interval '2 minutes', updated_at=now()
      FROM picked WHERE picked.id=n.id RETURNING n.id,n.to_email,n.subject,n.body,n.attempt_count`);
    if (!notice) break;
    const ok = await sendPlatformMail(notice.to_email, notice.subject, notice.body);
    if (ok) {
      await pool.query(`UPDATE platform_notices SET status='sent',body='',sent_at=now(),last_error=null,updated_at=now()
        WHERE id=$1 AND attempt_count=$2 AND status='queued'`, [notice.id, notice.attempt_count]);
      delivered++;
    } else {
      await pool.query(`UPDATE platform_notices SET next_attempt_at=now()+$3::int * interval '1 millisecond',
        last_error='Mailtrap did not accept this notice',updated_at=now() WHERE id=$1 AND attempt_count=$2 AND status='queued'`,
        [notice.id, notice.attempt_count, variedNoticeRetryDelayMs(notice.attempt_count, 0.25)]);
    }
  }
  return delivered;
}
