import { sql } from 'drizzle-orm';
import { db } from './db';
import { describeBatchSchedule, type BatchSchedule } from './batch-schedule';

export async function scheduleForQueuedBatch(batchId: string): Promise<(BatchSchedule & { certificates: number; email: string }) | null> {
  const result = await db.execute(sql`
    WITH mine AS (
      SELECT id, created_at, total_items, sender_email
      FROM mail_batches WHERE id = ${batchId}::uuid
    ),
    running AS (
      SELECT b.id
      FROM mail_batches b
      WHERE b.status = 'running' AND b.lease_expires_at > now()
    )
    SELECT
      mine.total_items AS certificates,
      mine.sender_email AS email,
      EXISTS (SELECT 1 FROM running) AS running,
      (
        SELECT count(*)::int FROM mail_batches other, mine
        WHERE other.status = 'queued'
          AND other.id <> mine.id
          AND (other.created_at, other.id) < (mine.created_at, mine.id)
      ) AS queued_ahead,
      (
        SELECT coalesce(sum(other.total_items), 0)::int FROM mail_batches other, mine
        WHERE other.status = 'queued'
          AND other.id <> mine.id
          AND (other.created_at, other.id) < (mine.created_at, mine.id)
      ) AS ahead_certificates,
      (
        SELECT count(*)::int FROM mail_batch_items i
        JOIN running r ON r.id = i.batch_id
        WHERE i.status IN ('queued', 'rendering', 'sending')
      ) AS running_certificates
    FROM mine
  `);
  const row = result.rows[0] as {
    certificates: number;
    email: string;
    running: boolean | string;
    queued_ahead: number;
    ahead_certificates: number;
    running_certificates: number;
  } | undefined;
  if (!row?.email) return null;
  return {
    ...describeBatchSchedule({
      queuedAhead: Number(row.queued_ahead ?? 0),
      aheadCertificates: Number(row.ahead_certificates ?? 0),
      running: row.running === true || row.running === 't' || row.running === 'true',
      runningCertificates: Number(row.running_certificates ?? 0),
      ownCertificates: Number(row.certificates ?? 0),
    }),
    certificates: Number(row.certificates ?? 0),
    email: row.email,
  };
}
