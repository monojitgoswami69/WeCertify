"""Certificate and platform notice delivery for the Python worker."""

import base64
import http.client
import json
import os
import re
import tempfile
from dataclasses import dataclass
from datetime import datetime, timezone
from email import policy
from email.message import EmailMessage
from email.utils import formataddr, parsedate_to_datetime
from pathlib import Path
from urllib.parse import urlencode, urlsplit

from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from cryptography.exceptions import InvalidTag

MAX_MESSAGE_BYTES = 35 * 1024 * 1024
MAX_ATTACHMENT_BYTES = 24 * 1024 * 1024
CHUNK_SIZE = 57 * 1024
GMAIL_SEND_SCOPE = "https://www.googleapis.com/auth/gmail.send"
REPORT_MARK = "\n\n---REPORT---\n"


class DeliveryError(Exception):
    def __init__(self, message, *, status=None, uncertain=False, temporary=False,
                 retry_after=None, reason=None, project_quota=False):
        super().__init__(message)
        self.status = status
        self.uncertain = uncertain
        self.temporary = temporary
        self.retry_after = retry_after
        self.reason = reason
        self.project_quota = project_quota


def _key(value):
    if not isinstance(value, str) or not re.fullmatch(r"[0-9a-fA-F]{64}", value):
        raise ValueError("Handoff key must be 64 hexadecimal characters")
    return bytes.fromhex(value)


def _aad(handoff_id, user_id, batch_id, kind):
    return f"wecertify:handoff:v1:{handoff_id}:{user_id}:{batch_id}:{kind}".encode()


def _encode(value):
    return base64.urlsafe_b64encode(value).rstrip(b"=").decode("ascii")


def _decode(value):
    return base64.b64decode(value + "=" * (-len(value) % 4), altchars=b"-_", validate=True)


def encrypt_handoff(plaintext, handoff_id, user_id, batch_id, key_hex, kind="refresh"):
    iv = os.urandom(12)
    encrypted = AESGCM(_key(key_hex)).encrypt(iv, plaintext.encode(), _aad(handoff_id, user_id, batch_id, kind))
    return ".".join(("v1", _encode(iv), _encode(encrypted[-16:]), _encode(encrypted[:-16])))


def decrypt_handoff(envelope, handoff_id, user_id, batch_id, key_hex, previous_key_hex=None, kind="refresh"):
    try:
        version, iv, tag, ciphertext = envelope.split(".")
        iv, tag, ciphertext = _decode(iv), _decode(tag), _decode(ciphertext)
        if version != "v1" or len(iv) != 12 or len(tag) != 16:
            raise ValueError()
    except (ValueError, TypeError) as exc:
        raise ValueError("Malformed encrypted handoff payload") from exc
    for candidate in (key_hex, previous_key_hex):
        if not candidate:
            continue
        try:
            return AESGCM(_key(candidate)).decrypt(
                iv, ciphertext + tag, _aad(handoff_id, user_id, batch_id, kind)
            ).decode()
        except InvalidTag:
            continue
    raise ValueError("Unable to decrypt Gmail handoff")


def _normalize(key):
    return re.sub(r"[\s_\-]", "", key.lower())


def replace_template_variables(template, values, *, html=False, required=True):
    normalized = {_normalize(key): key for key in values}

    def substitute(match):
        key = match.group(1).strip()
        found = key if key in values else normalized.get(_normalize(key))
        value = values.get(found) if found is not None else None
        if value is None:
            if required:
                raise ValueError(f"No roster value is available for the email field “{key}”.")
            return match.group(0)
        value = str(value)
        if html:
            value = (value.replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;")
                     .replace('"', "&quot;").replace("'", "&#39;"))
        return value

    return re.sub(r"\{\{([^}]+)\}\}", substitute, template or "")


def merge_mail_subject(subject, values):
    expanded = re.sub(r"[\r\n]+", " ", replace_template_variables(subject, values))
    if len(expanded) > 998:
        raise ValueError("The personalized email subject exceeds 998 characters.")
    return expanded


def _endpoint(url):
    if os.environ.get("WORKER_MODE", "lab") not in ("lab", "probe"):
        raise ValueError("Mock delivery requires lab mode")
    parsed = urlsplit(url)
    if (parsed.scheme != "http" or parsed.username is not None or parsed.password is not None
            or parsed.fragment or parsed.hostname not in ("127.0.0.1", "::1", "mock")
            or (parsed.hostname == "mock" and (parsed.port != 8080 or os.getenv("WORKER_MODE") == "probe"))):
        raise ValueError("Delivery endpoints must be local HTTP mock endpoints")
    return parsed


def _connection(parsed):
    return http.client.HTTPConnection(parsed.hostname, parsed.port or 80, timeout=25)


def _response_json(response):
    data = response.read(65537)
    if len(data) > 65536:
        raise DeliveryError("Provider response too large")
    try:
        result = json.loads(data)
        return result if isinstance(result, dict) else {}
    except (ValueError, UnicodeDecodeError):
        return {}


def refresh_access(refresh_token, *, token_url, client_id="mock", client_secret="mock"):
    parsed = _endpoint(token_url)
    body = urlencode({"grant_type": "refresh_token", "client_id": client_id,
                      "client_secret": client_secret, "refresh_token": refresh_token})
    connection = _connection(parsed)
    try:
        path = parsed.path or "/"
        if parsed.query:
            path += "?" + parsed.query
        connection.request("POST", path, body, {"Content-Type": "application/x-www-form-urlencoded"})
        response = connection.getresponse()
        payload = _response_json(response)
        if not 200 <= response.status < 300:
            raise DeliveryError("Mock OAuth refresh failed", status=response.status,
                                temporary=response.status >= 500 or response.status in (408, 429))
        if (not isinstance(payload.get("access_token"), str) or not payload["access_token"]
                or not isinstance(payload.get("expires_in"), (int, float)) or payload["expires_in"] <= 0):
            raise DeliveryError("Invalid mock OAuth response")
        payload["refresh_token"] = payload.get("refresh_token") or refresh_token
        return payload
    except (OSError, http.client.HTTPException) as exc:
        raise DeliveryError("Mock OAuth unavailable", temporary=True) from exc
    finally:
        connection.close()


def _headers(file, message):
    for name, value in message.raw_items():
        file.write(policy.SMTP.fold_binary(name, value))
    file.write(b"\r\n")


def _attachment_name(name):
    return re.sub(r'[\\/:*?"<>|\x00-\x1f]+', "_", str(name)).strip()[:154] or "certificate"


@dataclass
class StagedMessage:
    file: object
    byte_length: int

    def __enter__(self):
        return self

    def __exit__(self, *_):
        self.file.close()

    def close(self):
        self.file.close()


def stage_message(*, sender_name, sender_email, recipient_email, subject, text, html="", attachments=()):
    from email.headerregistry import Address
    if any(not Address(addr_spec=value).domain or not Address(addr_spec=value).username
           for value in (sender_email, recipient_email)):
        raise ValueError("Expected one mailbox per address")
    attachments = list(attachments)
    if not attachments:
        raise ValueError("At least one certificate attachment is required")
    boundary = "wc_" + os.urandom(18).hex()
    root = EmailMessage(policy=policy.SMTP)
    root["From"] = formataddr((sender_name, sender_email))
    root["To"] = recipient_email
    root["Subject"] = subject
    root["MIME-Version"] = "1.0"
    root["Content-Type"] = f'multipart/mixed; boundary="{boundary}"'
    body = EmailMessage(policy=policy.SMTP)
    body.set_content(text)
    if html:
        body.add_alternative(html, subtype="html")
    file = tempfile.TemporaryFile(mode="w+b", buffering=512 * 1024)
    try:
        _headers(file, root)
        delimiter = ("--" + boundary + "\r\n").encode()
        file.write(delimiter)
        file.write(body.as_bytes(policy=policy.SMTP))
        file.write(b"\r\n")
        total = 0
        for filename, source in attachments:
            name = _attachment_name(filename)
            part = EmailMessage(policy=policy.SMTP)
            subtype = "application/pdf" if name.lower().endswith(".pdf") else "image/png" if name.lower().endswith(".png") else "application/octet-stream"
            part["Content-Type"] = subtype
            part["Content-Transfer-Encoding"] = "base64"
            part.add_header("Content-Disposition", "attachment", filename=name)
            file.write(delimiter)
            _headers(file, part)
            if isinstance(source, (str, Path)):
                with open(source, "rb") as stream:
                    while chunk := stream.read(CHUNK_SIZE):
                        total += len(chunk)
                        if total > MAX_ATTACHMENT_BYTES:
                            raise DeliveryError("Attachments exceed 24 MB")
                        _write_base64(file, chunk)
            else:
                view = memoryview(source)
                for offset in range(0, len(view), CHUNK_SIZE):
                    chunk = view[offset:offset + CHUNK_SIZE]
                    total += len(chunk)
                    if total > MAX_ATTACHMENT_BYTES:
                        raise DeliveryError("Attachments exceed 24 MB")
                    _write_base64(file, chunk)
        file.write(("--" + boundary + "--\r\n").encode())
        size = file.tell()
        if size > MAX_MESSAGE_BYTES:
            raise DeliveryError("Email exceeds Gmail message limit")
        file.seek(0)
        return StagedMessage(file, size)
    except BaseException:
        file.close()
        raise


def _write_base64(file, chunk):
    # Each full chunk is a multiple of 57 bytes, yielding 76-character MIME lines.
    encoded = base64.b64encode(chunk)
    lines = (encoded[i:i + 76] for i in range(0, len(encoded), 76))
    file.write(b"\r\n".join(lines) + b"\r\n")


def send_message(message, access_token, *, gmail_base_url):
    parsed = _endpoint(gmail_base_url)
    if parsed.path not in ("", "/") or parsed.query:
        raise ValueError("Gmail mock URL must be an origin")
    return _send_message(message, access_token, _connection(parsed))


def _valid_token(token):
    return isinstance(token, str) and bool(token) and not re.search(r"[\s\x00-\x1f\x7f]", token)


def _retry_after(value):
    if not value:
        return None
    value = value.strip()
    if re.fullmatch(r"\d+", value):
        return max(1, min(2_147_483_647, int(value[:10])))
    try:
        date = parsedate_to_datetime(value)
        return max(1, min(2_147_483_647, int((date - datetime.now(timezone.utc)).total_seconds() + 0.999)))
    except (ValueError, TypeError, OverflowError):
        return None


def _send_message(message, access_token, connection):
    if not _valid_token(access_token):
        connection.close()
        raise ValueError("Invalid Gmail access token")
    try:
        message.file.seek(0)
        connection.putrequest("POST", "/upload/gmail/v1/users/me/messages/send?uploadType=media")
        connection.putheader("Authorization", "Bearer " + access_token)
        connection.putheader("Content-Type", "message/rfc822")
        connection.putheader("Content-Length", str(message.byte_length))
        connection.endheaders()
        while chunk := message.file.read(64 * 1024):
            connection.send(chunk)
        response = connection.getresponse()
        if not 200 <= response.status < 300:
            reasons = []
            if response.status == 403:
                try:
                    payload = _response_json(response)
                    errors = payload.get("error", {}).get("errors", [])
                    if isinstance(errors, list):
                        reasons = [entry.get("reason") for entry in errors if isinstance(entry, dict)]
                except (AttributeError, TypeError, OSError, http.client.HTTPException, DeliveryError):
                    pass
            project_quota = "dailyLimitExceeded" in reasons
            scope_denied = "insufficientPermissions" in reasons
            throttled = response.status == 429 or any(
                reason in reasons for reason in ("rateLimitExceeded", "userRateLimitExceeded"))
            raise DeliveryError("Gmail submission was not accepted", status=response.status,
                                uncertain=response.status >= 500 or response.status == 408,
                                temporary=throttled or project_quota,
                                retry_after=_retry_after(response.getheader("Retry-After")),
                                reason="scope_denied" if scope_denied else "rate_limited" if throttled
                                else "project_quota" if project_quota else None,
                                project_quota=project_quota)
        # A successful HTTP status is an acknowledgement even if its body is lost.
        try:
            return _response_json(response)
        except (OSError, http.client.HTTPException, DeliveryError):
            return {}
    except (OSError, http.client.HTTPException) as exc:
        raise DeliveryError("Gmail submission unconfirmed", uncertain=True) from None
    finally:
        connection.close()


def _require_live():
    if os.environ.get("WORKER_MODE") != "live" or os.environ.get("ENABLE_LIVE_MAIL") != "true":
        raise ValueError("Live mail requires explicit worker opt-in")


def _https_request(host, path, method, body=None, headers=None, timeout=15, status_only=False):
    connection = http.client.HTTPSConnection(host, timeout=timeout)
    try:
        connection.request(method, path, body, headers or {})
        response = connection.getresponse()
        status = response.status
        if status_only:
            return status, {}
        payload = _response_json(response)
        return status, payload
    except (OSError, http.client.HTTPException, DeliveryError):
        raise DeliveryError("Provider temporarily unavailable", temporary=True) from None
    finally:
        connection.close()


def refresh_live_access(refresh_token, *, client_id, client_secret, expected_email):
    _require_live()
    if not all(isinstance(value, str) and value.strip() for value in
               (refresh_token, client_id, client_secret, expected_email)):
        raise ValueError("Gmail authorization is not configured")
    body = urlencode({"grant_type": "refresh_token", "client_id": client_id,
                      "client_secret": client_secret, "refresh_token": refresh_token})
    status, payload = _https_request("oauth2.googleapis.com", "/token", "POST", body,
                                     {"Content-Type": "application/x-www-form-urlencoded"})
    if not 200 <= status < 300:
        raise DeliveryError("Gmail refresh failed", status=status,
                            temporary=status >= 500 or status in (408, 429))
    access = payload.get("access_token")
    expires = payload.get("expires_in")
    scope = payload.get("scope")
    if (not _valid_token(access) or isinstance(expires, bool) or not isinstance(expires, (int, float))
            or not 0 < expires <= 2_147_483_647):
        raise DeliveryError("Invalid Gmail refresh response")
    if scope is not None and (not isinstance(scope, str) or GMAIL_SEND_SCOPE not in scope.split()):
        raise DeliveryError("Gmail send permission is missing", reason="scope_denied")
    status, identity = _https_request("www.googleapis.com", "/oauth2/v3/userinfo", "GET",
                                      headers={"Authorization": "Bearer " + access}, timeout=10)
    if not 200 <= status < 300:
        raise DeliveryError("Gmail identity verification failed", status=status,
                            temporary=status >= 500 or status in (408, 429))
    if (identity.get("email_verified") is not True or not isinstance(identity.get("email"), str)
            or identity["email"].strip().lower() != expected_email.strip().lower()):
        raise DeliveryError("Gmail identity does not match issuer", reason="identity_mismatch")
    rotated = payload.get("refresh_token") or refresh_token
    if not _valid_token(rotated):
        raise DeliveryError("Invalid Gmail refresh response")
    return {"access_token": access, "refresh_token": rotated, "expires_in": expires}


def send_live_message(message, access_token):
    _require_live()
    return _send_message(message, access_token, http.client.HTTPSConnection("gmail.googleapis.com", timeout=25))


def send_live_notice(*, recipient_email, subject, text, html="", report=None):
    _require_live()
    token = os.environ.get("MAILTRAP_API_TOKEN", "").strip()
    sender = os.environ.get("MAILTRAP_FROM_EMAIL", "").strip()
    name = os.environ.get("MAILTRAP_FROM_NAME", "").strip() or "WeCertify"
    if not token or not sender or not recipient_email:
        raise ValueError("Mailtrap is not configured")
    if not _valid_token(token):
        raise ValueError("Invalid Mailtrap configuration")
    if report is None and REPORT_MARK in text:
        text, report = text.split(REPORT_MARK, 1)
    payload = {"from": {"email": sender, "name": name}, "to": [{"email": recipient_email}],
               "subject": subject, "text": text, "category": "WeCertify"}
    if html:
        payload["html"] = html
    if report:
        payload["attachments"] = [{"filename": "batch-report.txt",
                                   "content": base64.b64encode(report.encode()).decode("ascii"),
                                   "disposition": "attachment"}]
    if os.environ.get("MAILTRAP_SANDBOX") == "true":
        inbox = os.environ.get("MAILTRAP_INBOX_ID", "").strip()
        if not re.fullmatch(r"[1-9]\d*", inbox):
            raise ValueError("Mailtrap sandbox inbox is not configured")
        host, path = "sandbox.api.mailtrap.io", "/api/send/" + inbox
    else:
        host, path = "send.api.mailtrap.io", "/api/send"
    status, _ = _https_request(host, path, "POST", json.dumps(payload).encode(),
                               {"Authorization": "Bearer " + token, "Content-Type": "application/json"},
                               timeout=8, status_only=True)
    if not 200 <= status < 300:
        raise DeliveryError("Mailtrap did not accept notice", status=status,
                            temporary=status >= 500 or status in (408, 429))
    return True
