"""Offline coverage for the per-batch coordinator, including draining on a pause."""
from threading import Barrier, Event, Lock
from unittest import TestCase
from unittest.mock import Mock, patch
import io

import main
from delivery import DeliveryError


class Uploads(TestCase):
    def setUp(self):
        queue = patch.object(main, 'q').start()
        self.addCleanup(patch.stopall)
        self.queue = queue
        self.engine = main.Engine('patch')
        self.files = []

        def stage(*_):
            file = io.BytesIO()
            self.files.append(file)
            return file

        self.engine.stage = stage
        queue.batch_status.return_value = 'running'
        queue.reserve_slot.return_value = {'allowed': True}
        queue.start_send.side_effect = lambda bid, lease, item, email: item + 1
        self.batch = dict(id='batch', lease_token='lease', sender_email='issuer@example.test')
        self.done = Event()

    def run_items(self, count, upload):
        items = [dict(id=i, attempt_count=0, max_attempts=3, certificate=dict(
            recipient_email='test@example.test', render_fields={}, status='issued', mail_status='pending')) for i in range(count)]
        self.queue.claim_item.side_effect = items + [None]
        with patch.object(main, 'send_message', side_effect=upload):
            self.engine.process(self.batch, Mock(), Mock(), self.done)
        self.assertTrue(all(f.closed for f in self.files))

    def test_four_files_in_flight_and_settle_after_all_acks(self):
        gate = Barrier(4, timeout=5)
        lock = Lock()
        active = peak = 0

        def upload(*args, **kwargs):
            nonlocal active, peak
            with lock:
                active += 1
                peak = max(peak, active)
            gate.wait()
            with lock:
                active -= 1
            return {'id': 'accepted'}

        self.queue.settle.side_effect = lambda *_: self.assertEqual(self.queue.finish_item.call_count, 8)
        self.run_items(8, upload)
        self.assertEqual(peak, 4)
        self.queue.settle.assert_called_once()

    def test_throttle_and_lost_ack_drain_before_pause(self):
        gate = Barrier(4, timeout=5)

        def upload(*args, **kwargs):
            index = gate.wait()
            if index == 0:
                raise DeliveryError('rate', temporary=True, retry_after=90, status=403)
            if index == 1:
                raise DeliveryError('lost', uncertain=True)
            return {'id': 'accepted'}

        def paused(*args):
            self.assertEqual(self.queue.retry_item.call_count, 1)
            self.assertCountEqual([call.args[4] for call in self.queue.finish_item.call_args_list],
                                  ['accepted', 'accepted', 'unknown'])

        self.queue.pause_rate_limit.side_effect = paused
        self.run_items(4, upload)
        self.queue.pause_rate_limit.assert_called_once()
        self.queue.settle.assert_not_called()

    def test_shutdown_while_waiting_for_quota_closes_file(self):
        self.queue.reserve_slot.side_effect = lambda *_: (
            self.done.set() or {'allowed': False, 'retry_after': .001})
        self.run_items(1, Mock())
        self.queue.start_send.assert_not_called()
        self.queue.settle.assert_not_called()
