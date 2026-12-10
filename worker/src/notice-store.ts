import type pg from 'pg';
import { deliverDueNotices, enqueuePlatformNoticeOn, type NoticeStore } from '../../src/lib/platform-notice-queue.js';

export function noticeStoreFromPool(pool: pg.Pool): NoticeStore {
  return {
    async query<T>(text: string, params: unknown[] = []): Promise<{ rows: T[] }> {
      const result = await pool.query(text, params);
      return { rows: result.rows as T[] };
    },
  };
}

export async function deliverPoolNotices(pool: pg.Pool): Promise<number> {
  return deliverDueNotices(noticeStoreFromPool(pool), 5);
}

export async function enqueuePoolNotice(pool: pg.Pool, to: string, subject: string, body: string): Promise<void> {
  await enqueuePlatformNoticeOn(noticeStoreFromPool(pool), to, subject, body);
}
