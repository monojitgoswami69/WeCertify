"""Postgres queue operations for the background worker."""
from uuid import uuid4
import resource
from contextlib import contextmanager
from threading import local

import psycopg
from psycopg.rows import dict_row


class QueueAuthorizationError(PermissionError):
    pass


class Queue:
    def __init__(self, dsn):
        self.dsn = dsn
        self._session = local()

    def _open(self):
        return psycopg.connect(self.dsn, row_factory=dict_row, prepare_threshold=None, autocommit=True)

    @contextmanager
    def batch_connection(self):
        # Only the coordinator reuses a session. Uploads and heartbeats run on other threads.
        with self._open() as db:
            self._session.db = db
            try:
                yield
            finally:
                del self._session.db

    @contextmanager
    def _connect(self):
        db = getattr(self._session, 'db', None)
        if db is None:
            with self._open() as db, db.transaction():
                yield db
        else:
            with db.transaction():
                yield db

    def recover(self):
        with self._connect() as db:
            batches = db.execute("""
                SELECT id, status FROM mail_batches
                WHERE status IN ('running', 'cancelling')
                  AND (lease_expires_at IS NULL OR lease_expires_at < now())
                FOR UPDATE SKIP LOCKED
            """).fetchall()
            for batch in batches:
                bid = batch["id"]
                db.execute("""
                    WITH lost AS (
                      UPDATE mail_batch_items
                      SET status = 'unknown', error_code = 'worker_crash_unconfirmed',
                          error_detail = 'Worker stopped after starting Gmail submission. Review Gmail Sent before retrying.',
                          locked_by = NULL, locked_at = NULL, lease_expires_at = NULL,
                          completed_at = now(), updated_at = now()
                      WHERE batch_id = %s AND status = 'sending'
                      RETURNING certificate_id, user_id, dispatch_attempt_id, submitted_to_gmail_at
                    )
                    UPDATE certificates c SET mail_status = 'unknown', mail_updated_at = now(),
                      mail_detail = 'Background worker stopped during Gmail submission. Check Gmail Sent before retrying.'
                    FROM lost i WHERE c.id = i.certificate_id AND c.user_id = i.user_id
                      AND c.mail_status = 'sending'
                      AND (c.mail_attempt_id = i.dispatch_attempt_id OR
                        (i.dispatch_attempt_id IS NULL AND c.mail_updated_at = i.submitted_to_gmail_at))
                """, (bid,))
                cancelled = batch["status"] == "cancelling"
                db.execute("""
                    UPDATE mail_batch_items SET status = %s, locked_by = NULL,
                      locked_at = NULL, lease_expires_at = NULL, dispatch_attempt_id = NULL,
                      completed_at = CASE WHEN %s THEN now() ELSE NULL END, updated_at = now()
                    WHERE batch_id = %s AND
                      (status = 'rendering' OR (%s AND status = 'queued'))
                """, ("cancelled" if cancelled else "queued", cancelled, bid, cancelled))
                pending = db.execute("""
                    SELECT EXISTS(SELECT 1 FROM mail_batch_items WHERE batch_id = %s AND status = 'queued') AS pending
                """, (bid,)).fetchone()["pending"]
                status = "cancelled" if cancelled else "paused_auth" if pending else "completed"
                reason = ("Cancelled after worker shutdown." if cancelled else
                          "Worker restarted or lease timed out. Re-authorize Gmail sending to resume." if pending else
                          "Worker recovered after interruption. Review the delivery results below.")
                db.execute("""
                    UPDATE mail_batches SET status = %s, lease_owner = NULL, lease_token = NULL,
                      lease_expires_at = NULL, auth_expires_at = NULL, status_reason = %s,
                      completed_at = CASE WHEN %s THEN NULL ELSE now() END, updated_at = now()
                    WHERE id = %s
                """, (status, reason, status == "paused_auth", bid))
            return len(batches)

    def claim_batch(self, worker_id, lease_seconds):
        token = str(uuid4())
        with self._connect() as db:
            db.execute("SELECT pg_advisory_xact_lock(872341001)")
            active = db.execute("""
                SELECT count(*) AS count FROM mail_batches WHERE status IN ('running', 'cancelling')
                  AND lease_expires_at > now()
            """).fetchone()["count"]
            if active:
                return None
            batch = db.execute("""
                SELECT * FROM mail_batches b WHERE status = 'queued' AND next_attempt_at <= now()
                  AND (lease_expires_at IS NULL OR lease_expires_at < now())
                ORDER BY created_at, id FOR UPDATE SKIP LOCKED LIMIT 1
            """).fetchone()
            if not batch:
                return None
            bid = batch["id"]
            pending = db.execute("""
                SELECT EXISTS(SELECT 1 FROM mail_batch_items
                  WHERE batch_id = %s AND status IN ('queued', 'rendering', 'sending')) AS pending
            """, (bid,)).fetchone()["pending"]
            if not pending:
                db.execute("""
                    UPDATE mail_batches SET status = 'completed', completed_at = now(),
                      status_reason = 'No deliveries remain.', updated_at = now() WHERE id = %s
                """, (bid,))
                return None
            handoff = db.execute("""
                SELECT id, encrypted_refresh_token, expires_at FROM mail_batch_oauth_handoffs
                WHERE batch_id = %s AND user_id = %s AND id = coalesce(%s::uuid, id)
                  AND claimed_at IS NULL AND callback_received_at IS NOT NULL
                  AND expires_at > now() AND encrypted_refresh_token IS NOT NULL
                ORDER BY created_at DESC FOR UPDATE SKIP LOCKED LIMIT 1
            """, (bid, batch["user_id"], batch["authorization_id"])).fetchone()
            if not handoff:
                db.execute("""
                    UPDATE mail_batches SET status = 'paused_auth', lease_owner = NULL, lease_token = NULL,
                      lease_expires_at = NULL, status_reason = 'Gmail authorization expired before the worker started this batch. Re-authorize to resume.',
                      updated_at = now() WHERE id = %s
                """, (bid,))
                return None
            event = db.execute("""
                SELECT issued_design FROM events WHERE id = %s AND user_id = %s
            """, (batch["event_id"], batch["user_id"])).fetchone()
            if not event or not event["issued_design"]:
                db.execute("""
                    UPDATE mail_batch_items SET status = 'failed', error_code = 'batch_terminal_error',
                      error_detail = 'Locked event artwork is unavailable.', completed_at = now(), updated_at = now()
                    WHERE batch_id = %s AND status IN ('queued', 'rendering')
                """, (bid,))
                db.execute("""
                    UPDATE mail_batches SET status = 'failed', completed_at = now(),
                      status_reason = 'Locked event artwork is unavailable.', updated_at = now() WHERE id = %s
                """, (bid,))
                return None
            batch = db.execute("""
                UPDATE mail_batches SET status = 'running', lease_owner = %s, lease_token = %s,
                  lease_expires_at = now() + %s * interval '1 second', attempt_count = attempt_count + 1,
                  status_reason = 'Claimed by worker; verifying Gmail authorization.', updated_at = now()
                WHERE id = %s RETURNING *
            """, (worker_id, token, lease_seconds, bid)).fetchone()
            batch.update(handoff_id=handoff["id"], encrypted_refresh_token=handoff["encrypted_refresh_token"],
                         handoff_expires_at=handoff["expires_at"], design=event["issued_design"])
            return batch

    def heartbeat(self, batch_id, lease_token, lease_seconds):
        with self._connect() as db:
            return bool(db.execute("""
                UPDATE mail_batches SET lease_expires_at = now() + %s * interval '1 second', updated_at = now()
                WHERE id = %s AND lease_token = %s AND lease_expires_at > now()
                  AND status IN ('running', 'cancelling') RETURNING id
            """, (lease_seconds, batch_id, lease_token)).fetchone())

    def batch_status(self, batch_id, lease_token):
        with self._connect() as db:
            row = db.execute("""
                SELECT status FROM mail_batches WHERE id = %s AND lease_token = %s AND lease_expires_at > now()
            """, (batch_id, lease_token)).fetchone()
            return row["status"] if row else None

    def record_authorized(self, batch_id, lease_token, auth_expires_at, handoff_id=None, encrypted_refresh_token=None):
        with self._connect() as db:
            batch = db.execute("""
                SELECT user_id, authorization_id FROM mail_batches WHERE id = %s AND lease_token = %s
                  AND status = 'running' AND lease_expires_at > now() FOR UPDATE
            """, (batch_id, lease_token)).fetchone()
            if not batch or not self._lock_grant(db, batch_id, batch, handoff_id):
                return False
            row = db.execute("""
                UPDATE mail_batches SET auth_expires_at = %s, started_at = coalesce(started_at, now()),
                  status_reason = 'Sending certificates in background…', updated_at = now()
                WHERE id = %s AND lease_token = %s AND status = 'running' AND lease_expires_at > now()
                RETURNING id
            """, (auth_expires_at, batch_id, lease_token)).fetchone()
            if not row:
                return False
            if encrypted_refresh_token is not None:
                saved = db.execute("""
                    UPDATE mail_batch_oauth_handoffs SET encrypted_refresh_token = %s
                    WHERE id = %s AND batch_id = %s AND expires_at > now() RETURNING id
                """, (encrypted_refresh_token, handoff_id, batch_id)).fetchone()
                if not saved:
                    raise ValueError("The stored Gmail grant expired.")
            return True

    @staticmethod
    def _lock_grant(db, batch_id, batch, handoff_id=None):
        return db.execute("""
            SELECT id FROM mail_batch_oauth_handoffs
            WHERE batch_id = %s AND user_id = %s
              AND (%s::uuid IS NULL OR id = %s::uuid)
              AND (%s::uuid IS NULL OR id = %s::uuid)
              AND claimed_at IS NULL AND callback_received_at IS NOT NULL
              AND expires_at > now() AND encrypted_refresh_token IS NOT NULL
            ORDER BY created_at DESC LIMIT 1 FOR UPDATE
        """, (batch_id, batch["user_id"], batch["authorization_id"], batch["authorization_id"],
              handoff_id, handoff_id)).fetchone()

    def claim_item(self, batch_id, lease_token, lease_seconds):
        with self._connect() as db:
            batch = db.execute("""
                SELECT user_id, event_id FROM mail_batches WHERE id = %s AND lease_token = %s
                  AND status = 'running' AND lease_expires_at > now() FOR UPDATE
            """, (batch_id, lease_token)).fetchone()
            if not batch:
                return None
            item = db.execute("""
                WITH picked AS (
                  SELECT id FROM mail_batch_items WHERE batch_id = %s AND status = 'queued'
                    AND next_attempt_at <= now()
                  ORDER BY recipient_order, id FOR UPDATE SKIP LOCKED LIMIT 1
                )
                UPDATE mail_batch_items i SET status = 'rendering', locked_by = %s,
                  locked_at = now(), lease_expires_at = now() + %s * interval '1 second',
                  started_at = coalesce(i.started_at, now()), updated_at = now()
                FROM picked WHERE i.id = picked.id RETURNING i.*
            """, (batch_id, str(lease_token), lease_seconds)).fetchone()
            if not item:
                return None
            cert = db.execute("""
                SELECT id, status, recipient_name, recipient_email, render_fields, row_data,
                  CASE WHEN mail_status = 'sending' AND
                    (mail_updated_at IS NULL OR mail_updated_at < now() - interval '2 minutes')
                    THEN 'unknown' ELSE mail_status END AS mail_status, mail_attempt_id
                FROM certificates WHERE id = %s AND user_id = %s AND event_id = %s
            """, (item["certificate_id"], batch["user_id"], batch["event_id"])).fetchone()
            if not cert:
                db.execute("""
                    UPDATE mail_batch_items SET status = 'skipped', error_code = 'cert_not_found',
                      error_detail = 'Certificate record no longer exists.', locked_by = NULL, locked_at = NULL,
                      lease_expires_at = NULL, completed_at = now(), updated_at = now() WHERE id = %s
                """, (item["id"],))
                return None
            item["certificate"] = cert
            return item

    def reserve_slot(self, sender_email):
        with self._connect() as db:
            row = db.execute("""
                WITH locked AS MATERIALIZED (
                  SELECT email, mails_per_minute, mails_per_second, mail_attempts
                  FROM platform_access WHERE email = %s AND can_issue_certificates FOR UPDATE
                ), timed AS MATERIALIZED (
                  SELECT *, clock_timestamp() AS ts FROM locked
                ), recent AS (
                  SELECT *, ARRAY(SELECT stamp FROM unnest(mail_attempts) AS stamp
                    WHERE stamp > ts - interval '60 seconds' ORDER BY stamp) AS attempts FROM timed
                ), windows AS (
                  SELECT *, (60.0 / least(mails_per_minute, 55)) * interval '1 second' AS spacing,
                    ARRAY(SELECT stamp FROM unnest(attempts) AS stamp
                    WHERE stamp > ts - interval '1 second' ORDER BY stamp) AS burst FROM recent
                ), decision AS MATERIALIZED (
                  SELECT *, greatest(
                    extract(epoch FROM attempts[cardinality(attempts) - least(mails_per_minute, 55) + 1] + interval '60 seconds' - ts),
                    extract(epoch FROM burst[cardinality(burst) - mails_per_second + 1] + interval '1 second' - ts),
                    -- Absorb small scheduling delays without accumulating burst credit.
                    extract(epoch FROM attempts[cardinality(attempts)] + spacing - ts -
                      CASE WHEN mails_per_minute >= 55 THEN least(interval '90 milliseconds',
                        greatest(interval '0 seconds', attempts[cardinality(attempts)] -
                          attempts[1] - (cardinality(attempts) - 1) * spacing))
                      ELSE interval '0 seconds' END),
                    0) AS wait FROM windows
                ), reservation AS (
                  UPDATE platform_access p SET mail_attempts = array_append(d.attempts, d.ts)
                  FROM decision d WHERE p.email = d.email AND d.wait = 0 RETURNING p.email
                )
                SELECT CASE WHEN wait > 0 THEN wait::double precision END AS retry_after,
                  EXISTS(SELECT 1 FROM reservation) AS reserved FROM decision
            """, (sender_email,)).fetchone()
            return {"allowed": bool(row and row["reserved"]), "retry_after": row["retry_after"] if row else None}

    def start_send(self, batch_id, lease_token, item_id, email=None):
        attempt = str(uuid4())
        with self._connect() as db:
            batch = db.execute("""
                SELECT user_id, sender_email, authorization_id FROM mail_batches WHERE id = %s AND lease_token = %s
                  AND status = 'running' AND lease_expires_at > now() FOR UPDATE
            """, (batch_id, lease_token)).fetchone()
            if not batch:
                return None
            if not self._lock_grant(db, batch_id, batch):
                raise QueueAuthorizationError('Gmail authorization expired or was replaced.')
            access = db.execute("""
                SELECT can_issue_certificates FROM platform_access WHERE email = %s FOR UPDATE
            """, (batch["sender_email"],)).fetchone()
            if not access or not access["can_issue_certificates"]:
                raise QueueAuthorizationError('Issuance authorization was revoked.')
            item = db.execute("""
                SELECT certificate_id, resend_version FROM mail_batch_items WHERE id = %s AND batch_id = %s
                  AND locked_by = %s AND status = 'rendering' AND user_id = %s FOR UPDATE
            """, (item_id, batch_id, str(lease_token), batch["user_id"])).fetchone()
            if not item:
                return None
            cert = db.execute("""
                UPDATE certificates SET mail_status = 'sending', mail_attempt_id = %s, mail_updated_at = now(),
                  mail_prior_accepted = %s, mail_detail = NULL
                WHERE id = %s AND user_id = %s AND event_id = (SELECT event_id FROM mail_batches WHERE id = %s)
                  AND status IN ('issued', 'static') AND recipient_email IS NOT NULL
                  AND btrim(recipient_email) <> '' AND mail_attempt_id IS DISTINCT FROM %s::uuid
                  AND (%s::text IS NULL OR lower(btrim(recipient_email)) = lower(%s::text))
                  AND ((%s::uuid IS NULL AND mail_status IN ('pending', 'failed'))
                    OR (%s::uuid IS NOT NULL AND mail_status = 'accepted' AND mail_attempt_id = %s::uuid))
                RETURNING id
            """, (attempt, item["resend_version"] is not None, item["certificate_id"], batch["user_id"],
                  batch_id, attempt, email, email, item["resend_version"], item["resend_version"], item["resend_version"])).fetchone()
            if not cert:
                return None
            db.execute("""
                UPDATE mail_batch_items SET status = 'sending', submitted_to_gmail_at = now(),
                  dispatch_attempt_id = %s, attempt_count = attempt_count + 1, updated_at = now()
                WHERE id = %s
            """, (attempt, item_id))
            return attempt

    def finish_item(self, batch_id, lease_token, item_id, attempt_id, status, error_code=None,
                    error_detail=None, gmail_id=None):
        if status not in ("accepted", "failed", "unknown"):
            raise ValueError("Invalid dispatch status")
        with self._connect() as db:
            batch = db.execute("""
                SELECT user_id FROM mail_batches WHERE id = %s AND lease_token = %s FOR UPDATE
            """, (batch_id, lease_token)).fetchone()
            if not batch:
                return False
            item = db.execute("""
                SELECT * FROM mail_batch_items WHERE id = %s AND batch_id = %s AND dispatch_attempt_id = %s
                FOR UPDATE
            """, (item_id, batch_id, attempt_id)).fetchone()
            if not item:
                return False
            if item["status"] != "sending":
                return status == "accepted" and item["status"] == "accepted"
            resend = item["resend_version"] is not None
            preserve = resend and status == "failed"
            unresolved = resend and status == "unknown"
            updated = db.execute("""
                UPDATE certificates SET mail_status = %s, mail_updated_at = now(), mail_detail = %s,
                  mail_prior_accepted = %s, mail_gmail_id = CASE WHEN %s THEN mail_gmail_id ELSE %s END
                WHERE id = %s AND user_id = %s AND mail_status = 'sending' AND mail_attempt_id = %s
                RETURNING id
            """, ("accepted" if preserve else status, error_detail, unresolved, preserve or unresolved,
                  gmail_id, item["certificate_id"], batch["user_id"], attempt_id)).fetchone()
            self._terminal(db, item_id, "unknown" if not updated else status,
                           "dispatch_state_changed" if not updated else error_code,
                           "Delivery state changed after submission. Check Gmail Sent." if not updated else error_detail,
                           gmail_id if updated else None)
            return bool(updated)

    @staticmethod
    def _terminal(db, item_id, status, code, detail, gmail_id=None):
        db.execute("""
            UPDATE mail_batch_items SET status = %s, error_code = %s, error_detail = %s, gmail_message_id = %s,
              locked_by = NULL, locked_at = NULL, lease_expires_at = NULL, completed_at = now(), updated_at = now()
            WHERE id = %s
        """, (status, code, detail, gmail_id, item_id))

    def skip_item(self, batch_id, lease_token, item_id, error_code=None, error_detail=None):
        return self._end_render(batch_id, lease_token, item_id, "skipped", error_code, error_detail)

    def fail_render(self, batch_id, lease_token, item_id, error_code, error_detail):
        return self._end_render(batch_id, lease_token, item_id, "failed", error_code, error_detail)

    def _end_render(self, batch_id, lease_token, item_id, status, code, detail):
        with self._connect() as db:
            batch = db.execute("""
                SELECT id, status FROM mail_batches WHERE id = %s AND lease_token = %s
                  AND lease_expires_at > now() AND status IN ('running', 'cancelling') FOR UPDATE
            """, (batch_id, lease_token)).fetchone()
            if not batch:
                return False
            item = db.execute("""
                SELECT id FROM mail_batch_items WHERE id = %s AND batch_id = %s
                  AND locked_by = %s AND status = 'rendering' FOR UPDATE
            """, (item_id, batch_id, str(lease_token))).fetchone()
            if not item:
                return False
            self._terminal(db, item_id, "cancelled" if batch["status"] == "cancelling" else status, code, detail)
            return True

    def retry_item(self, batch_id, lease_token, item_id, attempt_id, delay_seconds,
                   error_code=None, error_detail=None, preserve_attempt=False):
        with self._connect() as db:
            batch = db.execute("""
                SELECT user_id FROM mail_batches WHERE id = %s AND lease_token = %s FOR UPDATE
            """, (batch_id, lease_token)).fetchone()
            if not batch:
                return False
            item = db.execute("""
                SELECT * FROM mail_batch_items WHERE id = %s AND batch_id = %s AND locked_by = %s
                  AND status = 'sending' AND dispatch_attempt_id = %s FOR UPDATE
            """, (item_id, batch_id, str(lease_token), attempt_id)).fetchone()
            if not item:
                return False
            # A definitive rejection can be retried; an ambiguous submission must use finish_item('unknown').
            saved = db.execute("""
                UPDATE certificates SET mail_status = %s, mail_updated_at = now(), mail_detail = %s,
                  mail_prior_accepted = false, mail_gmail_id = CASE WHEN %s THEN mail_gmail_id ELSE NULL END
                WHERE id = %s AND user_id = %s AND mail_status = 'sending' AND mail_attempt_id = %s RETURNING id
            """, ("accepted" if item["resend_version"] else "pending", error_detail,
                  bool(item["resend_version"]), item["certificate_id"], batch["user_id"], attempt_id)).fetchone()
            if not saved:
                self._terminal(db, item_id, "unknown", "dispatch_state_changed",
                               "Delivery state changed after submission. Check Gmail Sent.")
                return False
            db.execute("""
                UPDATE mail_batch_items SET status = 'queued',
                  attempt_count = greatest(0, attempt_count - %s),
                  next_attempt_at = now() + %s * interval '1 second', error_code = %s, error_detail = %s,
                  resend_version = CASE WHEN resend_version IS NOT NULL THEN %s::uuid ELSE NULL END,
                  locked_by = NULL, locked_at = NULL, lease_expires_at = NULL, submitted_to_gmail_at = NULL,
                  dispatch_attempt_id = NULL, updated_at = now() WHERE id = %s
            """, (int(preserve_attempt), max(0, delay_seconds), error_code, error_detail, attempt_id, item_id))
            return True

    def summary(self, batch_id):
        with self._connect() as db:
            rows = db.execute("""
                SELECT status, count(*)::int AS count FROM mail_batch_items WHERE batch_id = %s GROUP BY status
            """, (batch_id,)).fetchall()
            return {r["status"]: r["count"] for r in rows}

    def settle(self, batch_id, lease_token):
        return self._finalize(batch_id, lease_token)

    def fail_batch(self, batch_id, lease_token, reason):
        return self._finalize(batch_id, lease_token, failure_reason=reason) is not None

    def pause_auth(self, batch_id, lease_token, reason):
        return self._finalize(batch_id, lease_token, pause_reason=reason) is not None

    def pause_rate_limit(self, batch_id, lease_token, reason, retry_after=None):
        return self._finalize(batch_id, lease_token, rate_reason=reason,
                              delay_seconds=retry_after) is not None

    def defer(self, batch_id, lease_token, reason, delay_seconds):
        return self._finalize(batch_id, lease_token, defer_reason=reason,
                              delay_seconds=delay_seconds) is not None

    def cancel(self, batch_id, lease_token):
        return self._finalize(batch_id, lease_token, cancel=True) is not None

    def _finalize(self, batch_id, lease_token, pause_reason=None, cancel=False,
                  rate_reason=None, defer_reason=None, delay_seconds=None, failure_reason=None):
        with self._connect() as db:
            batch = db.execute("""
                SELECT status FROM mail_batches WHERE id = %s AND lease_token = %s
                  AND lease_expires_at > now() FOR UPDATE
            """, (batch_id, lease_token)).fetchone()
            if not batch:
                return None
            counts = {r["status"]: r["count"] for r in db.execute("""
                SELECT status, count(*)::int AS count FROM mail_batch_items WHERE batch_id = %s GROUP BY status
            """, (batch_id,)).fetchall()}
            if counts.get("sending"):
                return None
            cancelled = cancel or batch["status"] == "cancelling"
            pending = counts.get("queued", 0) + counts.get("rendering", 0)
            if cancelled:
                status, reason, retry = "cancelled", "Cancelled after worker shutdown.", None
            elif failure_reason:
                status, reason, retry = "failed", failure_reason, None
            elif pending and rate_reason:
                status, reason, retry = "paused_rate_limit", rate_reason, None
            elif pending and not cancelled and defer_reason:
                status, reason, retry = "queued", defer_reason, None
            elif pending and not cancelled and not pause_reason:
                retry = db.execute("""
                    SELECT min(next_attempt_at) AS next_at FROM mail_batch_items WHERE batch_id = %s AND status = 'queued'
                """, (batch_id,)).fetchone()["next_at"]
                if counts.get("rendering") or not retry:
                    return None
                status, reason = "queued", "Waiting to retry delivery."
            elif pending:
                status, reason, retry = "paused_auth", pause_reason, None
            else:
                status, retry = "completed", None
                reason = (f"Completed: {counts.get('accepted', 0)} accepted by Gmail, "
                          f"{counts.get('failed', 0)} failed, {counts.get('unknown', 0)} unconfirmed, "
                          f"{counts.get('skipped', 0)} skipped.")
            if pending:
                db.execute("""
                    UPDATE mail_batch_items SET status = %s, locked_by = NULL, locked_at = NULL,
                      lease_expires_at = NULL, dispatch_attempt_id = NULL, submitted_to_gmail_at = NULL,
                      error_code = CASE WHEN %s THEN 'batch_terminal_error' ELSE error_code END,
                      error_detail = CASE WHEN %s THEN %s ELSE error_detail END,
                      completed_at = CASE WHEN %s THEN now() ELSE NULL END, updated_at = now()
                    WHERE batch_id = %s AND status IN ('queued', 'rendering')
                """, ("cancelled" if cancelled else "failed" if failure_reason else "queued",
                      bool(failure_reason and not cancelled), bool(failure_reason and not cancelled), failure_reason,
                      cancelled or bool(failure_reason), batch_id))
            db.execute("""
                UPDATE mail_batches SET status = %s, status_reason = %s, lease_owner = NULL, lease_token = NULL,
                  peak_memory_mb = greatest(coalesce(peak_memory_mb, 0), %s),
                  lease_expires_at = NULL, auth_expires_at = NULL,
                  next_attempt_at = coalesce(now() + %s::double precision * interval '1 second', %s, now()),
                  completed_at = CASE WHEN %s THEN NULL ELSE now() END, updated_at = now() WHERE id = %s
            """, (status, reason, round(resource.getrusage(resource.RUSAGE_SELF).ru_maxrss / 1024),
                  max(0, delay_seconds) if delay_seconds is not None and
                  status in ("queued", "paused_rate_limit") else None, retry,
                  status in ("queued", "paused_auth", "paused_rate_limit"), batch_id))
            return status
