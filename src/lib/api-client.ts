import type { IssuedEventDesign } from './event-design';
import type { DashboardParticipant } from '../app/api/dashboard/route';
import type { EmailSettings, PersistedMailStatus } from '../types';
import { ISSUANCE_ACCESS_CHANGED_EVENT, ISSUANCE_REQUIRED_HEADER } from './access-role';
import { encryptStagedMail, INLINE_MAIL_BODY_THRESHOLD_BYTES, packMailAttachments, type MailAttachmentSlot } from './mail-staging';

/**
 * Authenticated browser requests using the session cookie.
 */

const API_BASE = '/api';
const MAIL_SETUP_TIMEOUT_MS = 30_000;
const MAIL_SUBMIT_TIMEOUT_MS = 120_000;

/** The single source of truth for reading the session token client-side. */
export function getAuthToken(): string | null {
  if (typeof window === 'undefined') return null;
  try {
    return localStorage.getItem('certify_auth_token') || sessionStorage.getItem('certify_session_token');
  } catch {
    return null;
  }
}

function getAuthHeader(): Record<string, string> {
  const token = getAuthToken();
  return token ? { Authorization: `Bearer ${token}` } : {};
}

/**
 * Custom header required on every request the browser makes. The session is
 * an HttpOnly cookie, so this header (which cross-site pages cannot add
 * without a CORS grant we never issue) is the CSRF defense for mutations.
 */
const CSRF_HEADERS = { 'X-Certify-Request': '1' };
let activeAccount: string | null = null;
let accountRequests = new AbortController();

export function bindApiAccount(userId: string | null) {
  if (activeAccount === userId) return;
  accountRequests.abort();
  accountRequests = new AbortController();
  activeAccount = userId;
}

/** Browser requests use the session cookie and support legacy bearer sessions. */
export async function apiFetch(path: string, init: RequestInit = {}): Promise<Response> {
  const headers = new Headers({ ...CSRF_HEADERS, ...getAuthHeader() });
  if (activeAccount) headers.set('X-Certify-Account', activeAccount);
  new Headers(init.headers).forEach((value, name) => headers.set(name, value));
  const signal = init.signal ? AbortSignal.any([init.signal, accountRequests.signal]) : accountRequests.signal;
  const response = await fetch(path, { ...init, credentials: 'same-origin', headers, signal });
  if (typeof window !== 'undefined' && response.headers.get(ISSUANCE_REQUIRED_HEADER) === '1') {
    window.dispatchEvent(new Event(ISSUANCE_ACCESS_CHANGED_EVENT));
  }
  return response;
}


export interface GoogleAccount {
  email: string;
  name?: string;
  picture?: string;
}

export interface RegisterCertificateItem {
  recipientName: string;
  recipientEmail?: string;
  rowData?: Record<string, string>;
}

export interface RegistrationOutcome {
  id: string;
  status: 'issued' | 'existing' | 'conflict';
}

/** Registers recipients against one immutable issued design. */
export async function registerCertificates(
  items: RegisterCertificateItem[],
  event: { eventId: string; eventName?: string; label?: string; design?: IssuedEventDesign; mailPreferences?: EmailSettings },
  owner?: string,
) {
  const response = await apiFetch(`${API_BASE}/certificates/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(owner ? { 'X-Certify-Account': owner } : {}) },
    body: JSON.stringify({ certificates: items, ...event }),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.detail || 'Failed to register certificates');
  const outcomes = data.outcomes as RegistrationOutcome[] | undefined;
  if (!Array.isArray(outcomes) || outcomes.length !== items.length || outcomes.some(({ id, status }) =>
    typeof id !== 'string' || !['issued', 'existing', 'conflict'].includes(status))) {
    throw new Error('Invalid registration response from server');
  }
  return { outcomes, verificationOrigin: typeof data.verificationOrigin === 'string' ? data.verificationOrigin : null };
}

export async function exchangeGoogleCode(code: string): Promise<GoogleAccount> {
  const response = await apiFetch(`${API_BASE}/auth/google/tokens`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ code }),
  });

  if (!response.ok) {
    const error = await response.json().catch(() => ({}));
    throw new Error(error.detail || 'Failed to connect Google account');
  }

  return response.json();
}

export async function getGoogleConnection(signal: AbortSignal): Promise<GoogleAccount | null> {
  const response = await apiFetch(`${API_BASE}/auth/google/tokens`, {
    signal: AbortSignal.any([signal, AbortSignal.timeout(MAIL_SETUP_TIMEOUT_MS)]),
  });
  if (!response.ok) throw new Error('Could not check your Gmail connection');
  const { account } = await response.json();
  return account;
}

export async function disconnectGoogleAccount(): Promise<void> {
  const response = await apiFetch(`${API_BASE}/auth/google/tokens`, {
    method: 'DELETE',
  });
  if (!response.ok) throw new Error('Could not disconnect Gmail. Try again.');
}

export class EmailRateLimitError extends Error {
  constructor(message: string, readonly retryAfter: number, readonly source: 'account' | 'gmail') {
    super(message);
  }
}

export interface SendEmailV2Params {
  certificateId: string;
  resendVersion?: string;
  recipientEmail: string;
  emailSubject: string;
  emailBodyPlain: string;
  emailBodyHtml: string;
  filename: string;
  pngBlob?: Blob;
  pdfBlob?: Blob;
}

export class EmailUnconfirmedError extends Error {
  constructor(
    public readonly networkFailure = false,
    detail = 'Gmail acceptance could not be confirmed. Check Gmail Sent before sending again.',
  ) {
    super(detail);
    this.name = 'EmailUnconfirmedError';
  }
}

export class IssuanceAccessRequiredError extends Error {}

export class EmailDeliveryBlockedError extends Error {
  constructor(message: string, readonly deliveryStatus: PersistedMailStatus) { super(message); }
}

export interface SendEmailResult {
  status: 'success' | 'reconnect_required';
  message: string;
  recipient: string;
}

/**
 * Sends a certificate email. Uses direct multipart/form-data when compact
 * (<= 3.5 MB), or automatically stages oversized attachments (up to 24 MB)
 * in ephemeral Cloudflare R2 storage so bulk lossless PNG+PDF sends never hit
 * Vercel's 4.5 MB request payload ceiling.
 */
export async function sendEmailV2(params: SendEmailV2Params): Promise<SendEmailResult> {
  const attemptId = crypto.randomUUID();
  const attachmentItems: Array<{ slot: MailAttachmentSlot; blob: Blob }> = [];
  if (params.pngBlob && params.pngBlob.size > 0) attachmentItems.push({ slot: 'png', blob: params.pngBlob });
  if (params.pdfBlob && params.pdfBlob.size > 0) attachmentItems.push({ slot: 'pdf', blob: params.pdfBlob });

  const totalAttachmentBytes = attachmentItems.reduce((sum, item) => sum + item.blob.size, 0);
  const textBytes = new Blob([params.emailSubject, params.emailBodyPlain, params.emailBodyHtml]).size;

  let request: RequestInit;
  if (totalAttachmentBytes + textBytes > INLINE_MAIL_BODY_THRESHOLD_BYTES && attachmentItems.length > 0) {
    const { blob: packed, key: encryptionKey } = await encryptStagedMail(await packMailAttachments(attachmentItems));
    const presignRes = await apiFetch(`${API_BASE}/uploads/presign`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal: AbortSignal.timeout(MAIL_SETUP_TIMEOUT_MS),
      body: JSON.stringify({
        contentType: 'application/octet-stream',
        byteSize: packed.size,
        kind: 'mail-staging',
        certificateId: params.certificateId,
        recipientEmail: params.recipientEmail,
        resendVersion: params.resendVersion,
      }),
    }).catch(() => {
      throw new Error('Could not prepare the attachment upload. Check your connection and retry.');
    });
    if (!presignRes.ok) {
      const errBody = await presignRes.json().catch(() => null);
      if (errBody?.status === 'delivery_blocked') {
        throw new EmailDeliveryBlockedError(errBody.detail, errBody.deliveryStatus);
      }
      throw new Error(errBody?.detail || 'Failed to prepare oversized email attachments.');
    }
    const presign = (await presignRes.json()) as {
      enabled?: boolean;
      uploadUrl?: string;
      key?: string;
    };
    if (!presign.enabled || !presign.uploadUrl || !presign.key) {
      const mb = (packed.size / (1024 * 1024)).toFixed(1);
      throw new Error(`Email attachments (${mb} MB) exceed the 4.5 MB server upload limit.`);
    }

    const putRes = await fetch(presign.uploadUrl, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/octet-stream' },
      body: packed,
      signal: AbortSignal.timeout(120_000),
    }).catch(() => {
      throw new Error('The attachment upload was interrupted. Check your connection and retry.');
    });
    if (!putRes.ok) {
      throw new Error(`Attachment upload failed (${putRes.status}). Please retry.`);
    }

    request = {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        certificate_id: params.certificateId,
        attempt_id: attemptId,
        ...(params.resendVersion ? { resend_version: params.resendVersion } : {}),
        recipient_email: params.recipientEmail,
        email_subject: params.emailSubject,
        email_body_plain: params.emailBodyPlain,
        email_body_html: params.emailBodyHtml,
        filename: params.filename,
        staged_key: presign.key,
        staged_encryption_key: encryptionKey,
      }),
    };
  } else {
    const form = new FormData();
    form.append('certificate_id', params.certificateId);
    form.append('attempt_id', attemptId);
    if (params.resendVersion) form.append('resend_version', params.resendVersion);
    form.append('recipient_email', params.recipientEmail);
    form.append('email_subject', params.emailSubject);
    form.append('email_body_plain', params.emailBodyPlain);
    form.append('email_body_html', params.emailBodyHtml);
    form.append('filename', params.filename);
    if (params.pngBlob) form.append('png', params.pngBlob, `${params.filename}.png`);
    if (params.pdfBlob) form.append('pdf', params.pdfBlob, `${params.filename}.pdf`);

    request = { method: 'POST', body: form };
  }

  const accepted: SendEmailResult = {
    status: 'success', message: 'Email accepted by Gmail', recipient: params.recipientEmail,
  };
  async function recoverAcceptance(networkFailure: boolean, timedOut = false) {
    // The original POST can still finish after the browser loses its response.
    // Only query this attempt's outcome. Replaying the POST risks a duplicate.
    for (const wait of [0, 800, 1_600]) {
      if (wait) await new Promise((resolve) => setTimeout(resolve, wait));
      try {
        const result = await apiFetch(`${API_BASE}/certificates/${params.certificateId}/mail?attempt=${attemptId}`, {
          cache: 'no-store', signal: AbortSignal.timeout(2_000),
        });
        if (result.ok && (await result.json()).accepted === true) return accepted;
        if (result.status >= 400 && result.status < 500) break;
      } catch {
        // A delivery may already have happened while this read was unavailable.
      }
    }
    throw new EmailUnconfirmedError(networkFailure, timedOut
      ? 'The send response timed out. Check the event’s delivery status and Gmail Sent before retrying.'
      : undefined);
  }

  let response: Response;
  const sendDeadline = AbortSignal.timeout(MAIL_SUBMIT_TIMEOUT_MS);
  try {
    response = await apiFetch(`${API_BASE}/send-email-v2`, { ...request, signal: sendDeadline });
  } catch {
    return recoverAcceptance(true, sendDeadline.aborted);
  }

  const data = await response.json().catch(() => null);
  if (!data && sendDeadline.aborted) return recoverAcceptance(true, true);
  if (data?.status === 'unconfirmed') throw new EmailUnconfirmedError(false, data.detail);
  if (!data && (response.ok || response.status >= 500)) return recoverAcceptance(false);

  if (!response.ok) {
    if (response.status === 413) {
      throw new Error(data?.detail || 'Email attachments exceed the 4.5 MB server upload limit.');
    }
    if (data?.status === 'delivery_blocked') throw new EmailDeliveryBlockedError(data.detail, data.deliveryStatus);
    if (response.headers.get(ISSUANCE_REQUIRED_HEADER) === '1') {
      throw new IssuanceAccessRequiredError(data?.detail || 'Certificate issuance access is required');
    }
    // Soft signal: Google session expired and needs interactive reconnect.
    if (response.status === 401 && data?.status === 'reconnect_required') {
      return {
        status: 'reconnect_required',
        message: data.detail || 'Google session expired. Please reconnect.',
        recipient: params.recipientEmail,
      };
    }
    if (response.status === 429 && data?.status === 'rate_limited') {
      const seconds = Number(response.headers.get('Retry-After'));
      const source = data.source === 'account' ? 'account' : 'gmail';
      const detail = seconds > 0 ? `${data.detail} Try again in ${seconds} seconds.` : data.detail;
      throw new EmailRateLimitError(detail, seconds > 0 ? seconds : 1, source);
    }
    throw new Error(data?.detail || 'Failed to send email');
  }

  if (data?.status !== 'success') return recoverAcceptance(false);
  return { ...accepted, message: data.message || accepted.message };
}


export interface EventDesignResponse {
  event: { id: string; name: string; label: string | null; designLocked: boolean };
  design: IssuedEventDesign | null;
  revision: string | null;
  mailPreferences?: EmailSettings | null;
}

export async function saveEventMailPreferences(eventId: string, mailPreferences: EmailSettings) {
  const response = await apiFetch(`${API_BASE}/events/${encodeURIComponent(eventId)}`, {
    method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ mailPreferences }),
    signal: AbortSignal.timeout(MAIL_SETUP_TIMEOUT_MS),
  }).catch(() => {
    throw new Error('Could not save the email settings. Check your connection and start the batch again.');
  });
  if (!response.ok) throw new Error((await response.json().catch(() => ({}))).detail || 'Could not save this event’s email preferences.');
}

export async function reviewCertificateMail(id: string, version: string | null, found: boolean) {
  const response = await apiFetch(`${API_BASE}/certificates/${encodeURIComponent(id)}/mail`, {
    method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ version, found }),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok || (data.status !== 'accepted' && data.status !== 'pending')) {
    throw new Error(data.detail || 'Could not save this delivery review.');
  }
  return data.status as 'accepted' | 'pending';
}

export async function fetchEventDesign(eventId: string, signal?: AbortSignal): Promise<EventDesignResponse> {
  const response = await apiFetch(`/api/events/${encodeURIComponent(eventId)}/design`, { signal, cache: 'no-store' });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.detail || 'Could not load the certificate design');
  return data;
}

export async function fetchEventParticipants(eventId: string, certificateId?: string): Promise<DashboardParticipant[]> {
  const query = new URLSearchParams({ eventId, includeRowData: 'true' });
  if (certificateId) query.set('certificateId', certificateId);
  const response = await apiFetch(`/api/dashboard?${query}`, { cache: 'no-store' });
  if (!response.ok) throw new Error('Could not load the event roster.');
  const { participants } = await response.json();
  if (!Array.isArray(participants)) throw new Error('Incomplete event roster.');
  return participants;
}

export interface BackgroundMailBatchSummary {
  id: string;
  eventId: string;
  senderEmail: string;
  status:
    | 'awaiting_auth'
    | 'queued'
    | 'running'
    | 'paused_auth'
    | 'paused_rate_limit'
    | 'cancelling'
    | 'cancelled'
    | 'completed'
    | 'failed';
  statusReason: string | null;
  totalItems: number;
  counts: {
    queued: number;
    rendering: number;
    sending: number;
    accepted: number;
    failed: number;
    unknown: number;
    skipped: number;
    cancelled: number;
  };
  authExpiresAt: string | null;
  resumeAfter: string | null;
  peakMemoryMb: number | null;
  startedAt: string | null;
  completedAt: string | null;
  createdAt: string;
  updatedAt: string;
  recentFailures: Array<{
    itemId: string;
    certificateId: string;
    status: string;
    attemptCount: number;
    errorCode: string | null;
    errorDetail: string | null;
  }>;
}

export async function fetchEventMailBatchStatus(
  eventId: string,
  signal?: AbortSignal
): Promise<{ enabled: boolean; latestBatch: BackgroundMailBatchSummary | null; recentBatches: BackgroundMailBatchSummary[] }> {
  const response = await apiFetch(`${API_BASE}/mail-batches?eventId=${encodeURIComponent(eventId)}`, {
    signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(MAIL_SETUP_TIMEOUT_MS)]) : AbortSignal.timeout(MAIL_SETUP_TIMEOUT_MS),
    cache: 'no-store',
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.detail || 'Could not load background mailing status.');
  return data;
}

export async function fetchEventMailFormat(eventId: string, signal?: AbortSignal) {
  const response = await apiFetch(`${API_BASE}/events/${eventId}/mail-format`, {
    method: 'POST',
    signal,
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.detail || 'Could not measure this certificate.');
  return data as {
    option: 'both' | 'either' | 'pdf-only' | 'png-only' | 'none';
    pngBytes: number;
    pdfBytes: number;
    combinedBytes: number;
    limitBytes: number;
    exportScale: number;
    hasQr: boolean;
  };
}

export async function enqueueBackgroundMailBatch(params: {
  eventId: string;
  certificateIds?: string[];
  mailPreferences?: EmailSettings | null;
  allowResend?: boolean;
}): Promise<{ batch: BackgroundMailBatchSummary; reused: boolean }> {
  const response = await apiFetch(`${API_BASE}/mail-batches`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(params),
    signal: AbortSignal.timeout(MAIL_SETUP_TIMEOUT_MS),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.detail || 'Could not start background mailing.');
  return data;
}

export async function startBatchAuthorization(batchId: string): Promise<{ authUrl: string }> {
  const response = await apiFetch(`${API_BASE}/mail-batches/${encodeURIComponent(batchId)}/authorize`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({}),
    signal: AbortSignal.timeout(MAIL_SETUP_TIMEOUT_MS),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.detail || 'Could not start Gmail authorization.');
  return data;
}

export async function fetchBatchStatus(
  batchId: string,
  signal?: AbortSignal
): Promise<{ batch: BackgroundMailBatchSummary }> {
  const response = await apiFetch(`${API_BASE}/mail-batches/${encodeURIComponent(batchId)}`, {
    signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(MAIL_SETUP_TIMEOUT_MS)]) : AbortSignal.timeout(MAIL_SETUP_TIMEOUT_MS),
    cache: 'no-store',
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.detail || 'Could not refresh batch status.');
  return data;
}

export async function cancelBackgroundMailBatch(batchId: string): Promise<{ batch: BackgroundMailBatchSummary }> {
  const response = await apiFetch(`${API_BASE}/mail-batches/${encodeURIComponent(batchId)}/cancel`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({}),
    signal: AbortSignal.timeout(MAIL_SETUP_TIMEOUT_MS),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.detail || 'Could not cancel background batch.');
  return data;
}
