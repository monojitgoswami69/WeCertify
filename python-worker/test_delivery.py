"""Isolated delivery tests. All provider connections are replaced with fakes."""

import base64
import io
import json
import os
import unittest
from unittest.mock import patch

import delivery as d


class Response:
    def __init__(self, status, payload=None, headers=None):
        self.status = status
        self.data = io.BytesIO(json.dumps(payload or {}).encode())
        self.headers = headers or {}

    def read(self, size):
        return self.data.read(size)

    def getheader(self, name):
        return self.headers.get(name)


class Connection:
    def __init__(self, response):
        self.response = response
        self.sent = bytearray()
        self.headers = {}
        self.closed = False

    def putrequest(self, method, path):
        self.method, self.path = method, path

    def putheader(self, name, value):
        self.headers[name] = value

    def endheaders(self):
        pass

    def send(self, chunk):
        self.sent.extend(chunk)

    def getresponse(self):
        if isinstance(self.response, Exception):
            raise self.response
        return self.response

    def close(self):
        self.closed = True


LIVE = {"WORKER_MODE": "live", "ENABLE_LIVE_MAIL": "true"}


class DeliveryTests(unittest.TestCase):
    def test_chunked_mime_lines(self):
        payload = bytes(range(256)) * 457 + b'x'
        output = io.BytesIO()
        for i in range(0, len(payload), d.CHUNK_SIZE):
            d._write_base64(output, payload[i:i + d.CHUNK_SIZE])
        self.assertEqual(output.getvalue(), base64.encodebytes(payload).replace(b'\n', b'\r\n'))

    def test_explicit_gate_and_lab_isolation(self):
        for env in ({}, {"WORKER_MODE": "live"}, {"ENABLE_LIVE_MAIL": "true"},
                    {"WORKER_MODE": "live", "ENABLE_LIVE_MAIL": "TRUE"}):
            with patch.dict(os.environ, env, clear=True), patch.object(d.http.client, "HTTPSConnection") as network:
                with self.assertRaises(ValueError):
                    d.refresh_live_access("refresh", client_id="id", client_secret="secret", expected_email="a@b.test")
                with self.assertRaises(ValueError):
                    d.send_live_message(None, "token")
                with self.assertRaises(ValueError):
                    d.send_live_notice(recipient_email="a@b.test", subject="s", text="t")
                network.assert_not_called()
        with patch.dict(os.environ, LIVE, clear=True), patch.object(d.http.client, "HTTPConnection") as network:
            with self.assertRaises(ValueError):
                d.refresh_access("refresh", token_url="http://127.0.0.1/token")
            network.assert_not_called()
        with patch.dict(os.environ, {}, clear=True):
            with self.assertRaises(ValueError):
                d.refresh_access("refresh", token_url="https://oauth2.googleapis.com/token")

    def test_refresh_checks_scope_identity_and_rotation(self):
        token = {"access_token": "access", "expires_in": 3600, "refresh_token": "rotated",
                 "scope": "openid " + d.GMAIL_SEND_SCOPE}
        identity = {"email": "issuer@example.test", "email_verified": True}
        with patch.dict(os.environ, LIVE, clear=True), patch.object(
            d, "_https_request", side_effect=[(200, token), (200, identity)]
        ) as request:
            result = d.refresh_live_access("old", client_id="id", client_secret="secret",
                                           expected_email="ISSUER@example.test")
        self.assertEqual(result, {"access_token": "access", "refresh_token": "rotated", "expires_in": 3600})
        self.assertEqual(request.call_args_list[0].args[:3], ("oauth2.googleapis.com", "/token", "POST"))
        self.assertEqual(request.call_args_list[1].args[:3], ("www.googleapis.com", "/oauth2/v3/userinfo", "GET"))
        with patch.dict(os.environ, LIVE, clear=True), patch.object(
            d, "_https_request", side_effect=[(200, {"access_token":"access","expires_in":3600}), (200, identity)]
        ):
            refreshed = d.refresh_live_access("old", client_id="id", client_secret="secret",
                                              expected_email="issuer@example.test")
            self.assertEqual(refreshed["refresh_token"], "old")
        for bad_token, bad_identity, reason in (
            ({**token, "scope": "openid"}, identity, "scope_denied"),
            (token, {**identity, "email_verified": False}, "identity_mismatch"),
            (token, {**identity, "email": "other@example.test"}, "identity_mismatch"),
        ):
            with patch.dict(os.environ, LIVE, clear=True), patch.object(
                d, "_https_request", side_effect=[(200, bad_token), (200, bad_identity)]
            ):
                with self.assertRaises(d.DeliveryError) as error:
                    d.refresh_live_access("old", client_id="id", client_secret="secret", expected_email="issuer@example.test")
                self.assertEqual(error.exception.reason, reason)

    def test_refresh_outage_and_invalid_grant(self):
        for status, temporary in ((503, True), (429, True), (400, False)):
            with patch.dict(os.environ, LIVE, clear=True), patch.object(d, "_https_request", return_value=(status, {})):
                with self.assertRaises(d.DeliveryError) as error:
                    d.refresh_live_access("old", client_id="id", client_secret="secret", expected_email="issuer@example.test")
                self.assertEqual(error.exception.temporary, temporary)
                self.assertNotIn("secret", str(error.exception))

    def test_gmail_stream_and_outcomes(self):
        cases = [
            (Response(200, {"id": "message-id"}), None, False, None),
            (Response(429, headers={"Retry-After": "120"}), "rate_limited", False, 120),
            (Response(403, {"error": {"errors": [{"reason": "rateLimitExceeded"}]}},
                      {"Retry-After": "30"}), "rate_limited", False, 30),
            (Response(403, {"error": {"errors": [{"reason": "userRateLimitExceeded"}]}}),
             "rate_limited", False, None),
            (Response(403, {"error": {"errors": [{"reason": "dailyLimitExceeded"}]}}), "project_quota", False, None),
            (Response(403, {"error": {"errors": [{"reason": "insufficientPermissions"}]}}), "scope_denied", False, None),
            (Response(403, {"error": {"errors": None}}), None, False, None),
            (Response(500), None, True, None),
            (Response(408), None, True, None),
            (OSError("sensitive"), None, True, None),
        ]
        for response, reason, uncertain, retry_after in cases:
            connection = Connection(response)
            with patch.dict(os.environ, LIVE, clear=True), patch.object(
                d.http.client, "HTTPSConnection", return_value=connection
            ) as network, d.stage_message(sender_name="Issuer", sender_email="issuer@example.test",
                recipient_email="recipient@example.test", subject="Certificate", text="Hello",
                attachments=[("certificate.pdf", b"pdf")]) as message:
                try:
                    result = d.send_live_message(message, "access")
                    self.assertEqual(result["id"], "message-id")
                except d.DeliveryError as error:
                    self.assertEqual(error.reason, reason)
                    self.assertEqual(error.uncertain, uncertain)
                    self.assertEqual(error.retry_after, retry_after)
                    if reason == "project_quota":
                        self.assertTrue(error.project_quota)
                    self.assertNotIn("sensitive", str(error))
                network.assert_called_once_with("gmail.googleapis.com", timeout=25)
                self.assertEqual(connection.path, "/upload/gmail/v1/users/me/messages/send?uploadType=media")
                self.assertEqual(len(connection.sent), message.byte_length)
                self.assertTrue(connection.closed)

    def test_notice_acknowledges_status_without_reading_response_body(self):
        response = Response(202)
        with patch.object(response, "read", side_effect=OSError("response body lost")), patch.object(
            d.http.client, "HTTPSConnection"
        ) as network:
            network.return_value.getresponse.return_value = response
            self.assertEqual(d._https_request("send.api.mailtrap.io", "/api/send", "POST",
                                              status_only=True), (202, {}))
            network.return_value.close.assert_called_once()

    def test_gmail_rejection_with_unreadable_error_body_is_definite(self):
        response = Response(403)
        with patch.object(response, "read", side_effect=OSError("response body lost")):
            connection = Connection(response)
            with d.stage_message(sender_name="Issuer", sender_email="issuer@example.test",
                    recipient_email="recipient@example.test", subject="Certificate", text="Hello",
                    attachments=[("certificate.pdf", b"pdf")]) as message:
                with self.assertRaises(d.DeliveryError) as error:
                    d._send_message(message, "access", connection)
        self.assertEqual(error.exception.status, 403)
        self.assertFalse(error.exception.uncertain)
        self.assertTrue(connection.closed)

    def test_notice_report_and_fixed_sandbox_endpoint(self):
        env = {**LIVE, "MAILTRAP_API_TOKEN": "fixture-token", "MAILTRAP_FROM_EMAIL": "noreply@example.test",
               "MAILTRAP_SANDBOX": "true", "MAILTRAP_INBOX_ID": "123"}
        with patch.dict(os.environ, env, clear=True), patch.object(d, "_https_request", return_value=(200, {})) as request:
            self.assertTrue(d.send_live_notice(recipient_email="issuer@example.test", subject="Done",
                                               text="Summary" + d.REPORT_MARK + "recipient report"))
        host, path, method, body = request.call_args.args[:4]
        self.assertEqual((host, path, method), ("sandbox.api.mailtrap.io", "/api/send/123", "POST"))
        payload = json.loads(body)
        self.assertEqual(payload["text"], "Summary")
        self.assertEqual(base64.b64decode(payload["attachments"][0]["content"]), b"recipient report")
        with patch.dict(os.environ, {**env, "MAILTRAP_INBOX_ID": "../../other"}, clear=True), patch.object(d, "_https_request") as request:
            with self.assertRaises(ValueError):
                d.send_live_notice(recipient_email="issuer@example.test", subject="Done", text="Summary")
            request.assert_not_called()
        with patch.dict(os.environ, {**env, "MAILTRAP_SANDBOX": "false"}, clear=True), patch.object(
            d, "_https_request", return_value=(429, {})
        ) as request:
            with self.assertRaises(d.DeliveryError) as error:
                d.send_live_notice(recipient_email="issuer@example.test", subject="Done", text="Summary")
            self.assertTrue(error.exception.temporary)
            self.assertEqual(request.call_args.args[:2], ("send.api.mailtrap.io", "/api/send"))


if __name__ == "__main__":
    unittest.main()
