"""Queue integration tests for the private Compose fixture only."""
import unittest
from concurrent.futures import ThreadPoolExecutor

import psycopg

from lab import DB, request
from queue_store import Queue, QueueAuthorizationError


class QueueIntegrity(unittest.TestCase):
    def test_batch_session_is_thread_local_and_transactions_end_between_calls(self):
        def connection():
            with self.queue._connect() as db:
                db.execute('SELECT 1')
                return db

        with self.queue.batch_connection():
            session = connection()
            self.assertEqual(session.info.transaction_status, psycopg.pq.TransactionStatus.IDLE)
            with self.assertRaises(psycopg.errors.DivisionByZero), self.queue._connect() as db:
                db.execute('SELECT 1/0')
            self.assertIs(connection(), session)
            with ThreadPoolExecutor(max_workers=1) as pool:
                other = pool.submit(connection).result()
                self.assertIsNot(other, session)
                self.assertTrue(other.closed)
        self.assertTrue(session.closed)
        self.assertTrue(connection().closed)

    def setUp(self):
        self.queue = Queue(DB)
        request('/seed', dict(kinds=['flat'], count=2, fault=None))
        self.batch = self.queue.claim_batch('test', 60)
        self.lease = self.batch['id'], self.batch['lease_token']

    def batch_row(self):
        with psycopg.connect(DB, prepare_threshold=None) as db:
            return db.execute('SELECT status, next_attempt_at > now() FROM mail_batches WHERE id=%s',
                              (self.lease[0],)).fetchone()

    def test_defer_and_rate_pause(self):
        self.assertTrue(self.queue.claim_item(*self.lease, 60))
        self.assertTrue(self.queue.defer(*self.lease, 'Provider unavailable.', 60))
        self.assertEqual(self.batch_row(), ('queued', True))
        self.assertIsNone(self.queue.claim_batch('other', 60))
        with psycopg.connect(DB, prepare_threshold=None) as db:
            db.execute('UPDATE mail_batches SET next_attempt_at=now() WHERE id=%s', (self.lease[0],))
        claimed = self.queue.claim_batch('other', 60)
        lease = claimed['id'], claimed['lease_token']
        self.assertFalse(self.queue.heartbeat(*self.lease, 60))
        self.assertTrue(self.queue.pause_rate_limit(*lease, 'Provider throttled.', 60))
        self.assertEqual(self.batch_row(), ('paused_rate_limit', True))
        self.assertEqual(self.queue.summary(self.lease[0]), {'queued': 2})

    def test_revoked_grant_cannot_send_or_record_authorization(self):
        item = self.queue.claim_item(*self.lease, 60)
        with psycopg.connect(DB, prepare_threshold=None) as db:
            db.execute('UPDATE mail_batch_oauth_handoffs SET encrypted_refresh_token=NULL WHERE id=%s',
                       (self.batch['handoff_id'],))
        with self.assertRaises(QueueAuthorizationError):
            self.queue.start_send(*self.lease, item['id'], item['certificate']['recipient_email'])
        self.assertFalse(self.queue.record_authorized(*self.lease, self.batch['handoff_expires_at'],
                                                     self.batch['handoff_id']))
        self.assertTrue(self.queue.pause_auth(*self.lease, 'Grant revoked.'))
        self.assertEqual(self.queue.summary(self.lease[0]), {'queued': 2})

    def test_cancel_waits_for_submission(self):
        item = self.queue.claim_item(*self.lease, 60)
        attempt = self.queue.start_send(*self.lease, item['id'], item['certificate']['recipient_email'])
        self.assertFalse(self.queue.cancel(*self.lease))
        self.assertTrue(self.queue.finish_item(*self.lease, item['id'], attempt, 'unknown', 'response_lost'))
        self.assertTrue(self.queue.cancel(*self.lease))
        self.assertEqual(self.queue.summary(self.lease[0]), {'unknown': 1, 'cancelled': 1})

    def test_cancel_and_quota_pause_wait_for_all_submissions(self):
        items = [self.queue.claim_item(*self.lease, 60) for _ in range(2)]
        attempts = [self.queue.start_send(*self.lease, item['id'], item['certificate']['recipient_email'])
                    for item in items]
        self.assertTrue(all(attempts))
        self.assertTrue(self.queue.retry_item(*self.lease, items[0]['id'], attempts[0], 0,
                                              'quota', preserve_attempt=True))
        self.assertFalse(self.queue.pause_rate_limit(*self.lease, 'Quota reached.', 60))
        self.assertFalse(self.queue.cancel(*self.lease))
        self.assertTrue(self.queue.finish_item(*self.lease, items[1]['id'], attempts[1], 'accepted', gmail_id='test'))
        self.assertTrue(self.queue.pause_rate_limit(*self.lease, 'Quota reached.', 60))
        self.assertEqual(self.queue.summary(self.lease[0]), {'accepted': 1, 'queued': 1})

    def set_quota(self, minute, second, attempts_sql="'{}'::timestamptz[]"):
        with psycopg.connect('postgresql://postgres@db/wecertify_worker_test', prepare_threshold=None) as db:
            db.execute('UPDATE platform_access SET mails_per_minute=%s, mails_per_second=%s, '
                       'mail_attempts=' + attempts_sql + ' WHERE email=%s',
                       (minute, second, self.batch['sender_email']))

    def test_sender_slots_are_serialized_and_spaced(self):
        self.set_quota(200, 20)
        with ThreadPoolExecutor(max_workers=8) as pool:
            slots = list(pool.map(self.queue.reserve_slot, [self.batch['sender_email']] * 8))
        self.assertEqual(sum(slot['allowed'] for slot in slots), 1)
        for slot in slots:
            if not slot['allowed']:
                self.assertGreater(slot['retry_after'], 0)
                self.assertLessEqual(slot['retry_after'], 60 / 55)

    def test_late_sender_can_recover_only_one_small_spacing_adjustment(self):
        self.set_quota(55, 20, "ARRAY[now() - interval '6 seconds', now()]")
        slot = self.queue.reserve_slot(self.batch['sender_email'])
        self.assertFalse(slot['allowed'])
        self.assertGreater(slot['retry_after'], 0.8)
        self.assertLessEqual(slot['retry_after'], 60 / 55 - 0.09)
        self.set_quota(30, 20, "ARRAY[now() - interval '6 seconds', now()]")
        slot = self.queue.reserve_slot(self.batch['sender_email'])
        self.assertFalse(slot['allowed'])
        self.assertGreater(slot['retry_after'], 1.91)

    def test_sender_minute_limit_and_lower_policy(self):
        self.set_quota(200, 20, "ARRAY(SELECT now() - n * interval '1 second' FROM generate_series(1,55) n)")
        slot = self.queue.reserve_slot(self.batch['sender_email'])
        self.assertFalse(slot['allowed'])
        self.assertGreater(slot['retry_after'], 4)
        self.assertLessEqual(slot['retry_after'], 5)
        self.set_quota(2, 20, "ARRAY[now() - interval '35 seconds', now() - interval '10 seconds']")
        slot = self.queue.reserve_slot(self.batch['sender_email'])
        self.assertFalse(slot['allowed'])
        self.assertGreater(slot['retry_after'], 24)
        self.assertLessEqual(slot['retry_after'], 25)

    def test_deferred_batch_does_not_preempt_running_batch(self):
        request('/seed', dict(kinds=['flat', 'flat'], count=1, fault=None))
        first = self.queue.claim_batch('one', 60)
        self.assertIsNotNone(first)
        lease = first['id'], first['lease_token']
        self.assertIsNone(self.queue.claim_batch('two', 60))
        self.assertTrue(self.queue.defer(*lease, 'Temporary outage.', 90))
        second = self.queue.claim_batch('two', 60)
        self.assertIsNotNone(second)
        self.assertNotEqual(first['id'], second['id'])
        with psycopg.connect('postgresql://postgres@db/wecertify_worker_test', prepare_threshold=None) as db:
            db.execute('UPDATE mail_batches SET next_attempt_at=now() WHERE id=%s', (first['id'],))
        self.assertIsNone(self.queue.claim_batch('three', 60))
        second_lease = second['id'], second['lease_token']
        item = self.queue.claim_item(*second_lease, 60)
        attempt = self.queue.start_send(*second_lease, item['id'], item['certificate']['recipient_email'])
        self.assertTrue(attempt)
        self.assertTrue(self.queue.finish_item(*second_lease, item['id'], attempt, 'accepted', gmail_id='test'))
        self.assertTrue(self.queue.settle(*second_lease))
        resumed = self.queue.claim_batch('three', 60)
        self.assertEqual(resumed['id'], first['id'])
        self.assertFalse(self.queue.heartbeat(*lease, 60))
