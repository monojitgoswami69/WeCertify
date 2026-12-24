'use client';

import { useConfirmation } from '../../components/ui/useConfirmation';

import { Presence } from '../../components/ui/Presence';
import { useEffect, useRef, useState } from 'react';
import dynamic from 'next/dynamic';
import { Mail } from 'lucide-react';
import type { DeliverySummary, UnconfirmedRecipient } from '../api/dashboard/route';
import { apiFetch, EmailDeliveryBlockedError, EmailRateLimitError, EmailUnconfirmedError, IssuanceAccessRequiredError, fetchEventDesign, getGoogleConnection, GMAIL_NOT_CONFIGURED, reviewCertificateMail, sendEmailV2 } from '../../lib/api-client';
import { IssuedArtworkUnavailableError, prepareIssuedEmail } from '../../lib/issued-certificate';
import { issuedMailFormats } from '../../lib/mail-preferences';
import { fetchEventParticipants } from '../../lib/api-client';
import { delay } from '../../lib/utils';
import { BackgroundBatchPanel } from '../../components/email/BackgroundBatchPanel';
import type { PersistedMailStatus } from '../../types';

const GmailAuthorization = dynamic(() => import('../../components/email/GmailAuthorization').then((module) => module.GmailAuthorization));

export const mailStatusLabels: Record<PersistedMailStatus, string> = {
  pending: 'Awaiting send', failed: 'Failed', accepted: 'Accepted by Gmail', sending: 'In flight', unknown: 'Unconfirmed',
};

interface EventMailQueueProps {
  eventId: string;
  senderEmail?: string;
  onChange: () => Promise<void>;
}

export function EventMailQueue({ eventId, senderEmail, onChange: refreshTable }: EventMailQueueProps) {
  const { ask, confirmation } = useConfirmation();
  const [counts, setCounts] = useState<DeliverySummary | null>(null);
  const [unknown, setUnknown] = useState<UnconfirmedRecipient[]>([]);
  const [reviewPage, setReviewPage] = useState(0);
  async function loadSummary(page: number) {
    const response = await apiFetch(`/api/dashboard?eventId=${eventId}&delivery=summary&page=${page}`, { cache: 'no-store' });
    if (!response.ok) throw new Error('Could not load delivery status.');
    const data = await response.json();
    if (mounted.current) {
      setCounts(data.counts);
      setUnknown(data.unconfirmed);
      setReviewPage(page);
    }
  }
  async function onChange() {
    await Promise.all([loadSummary(reviewPage), refreshTable()]);
  }
  const [open, setOpen] = useState(false);
  const [running, setRunning] = useState(false);
  const [reviewing, setReviewing] = useState<string | null>(null);
  const [notice, setNotice] = useState('');
  const [loading, setLoading] = useState(false);
  const [gmailState, setGmailState] = useState<'ready' | 'needs-authorization' | 'unavailable'>('unavailable');
  const [designResponse, setDesignResponse] = useState<Awaited<ReturnType<typeof fetchEventDesign>> | null>(null);
  const queueActive = useRef(false);
  const stop = useRef(false);
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; stop.current = true; };
  }, []);

  const readyCount = counts?.ready ?? 0;
  const blocked = counts ? counts.pending + counts.failed - readyCount : 0;
  const preferences = designResponse?.mailPreferences;

  function gmailReviewUrl(row: UnconfirmedRecipient) {
    const url = new URL('https://mail.google.com/mail/');
    if (senderEmail) url.searchParams.set('authuser', senderEmail);
    const query = `in:sent to:${row.recipientEmail}`;
    url.hash = `search/${encodeURIComponent(query)}`;
    return url.toString();
  }

  async function openQueue() {
    setOpen(true);
    setNotice('');
    setLoading(true);
    const timeout = AbortSignal.timeout(30_000);
    try {
      const [design, gmail, roster] = await Promise.allSettled([fetchEventDesign(eventId, timeout), getGoogleConnection(timeout), loadSummary(0)]);
      if (roster.status === 'rejected') throw roster.reason;
      if (gmail.status === 'rejected' || !gmail.value.configured) setGmailState('unavailable');
      else setGmailState(gmail.value.account ? 'ready' : 'needs-authorization');
      if (design.status === 'rejected') throw design.reason;
      if (!design.value.design || !design.value.event.designLocked) throw new Error('The original certificate design is unavailable.');
      setDesignResponse(design.value);
      if (gmail.status === 'rejected') setNotice('Could not check your Gmail connection. Refresh delivery status and try again.');
      else if (!gmail.value.configured) setNotice(GMAIL_NOT_CONFIGURED);
    } catch (error) {
      setDesignResponse(null);
      setNotice(error instanceof Error ? error.message : 'Could not load this event’s email preferences.');
    } finally {
      setLoading(false);
    }
  }

  async function runQueue() {
    if (queueActive.current || loading || gmailState !== 'ready' || !designResponse?.design || !readyCount) return;
    const { design, event, mailPreferences } = designResponse;
    queueActive.current = true;
    stop.current = false;
    setRunning(true);
    let completed = 0;
    let acceptedHere = 0;
    let failedHere = 0;
    let unconfirmedHere = 0;
    let firstFailure = '';
    let stoppedReason = '';
    try {
      const rows = await fetchEventParticipants(eventId);
      const ready = rows.filter(row => row.recipientEmail && row.status !== 'revoked' && row.renderFields && (row.mailStatus === 'pending' || row.mailStatus === 'failed'));
      if (stop.current || !ready.length) return;
      if (!await ask('Send remaining emails', `Send ${ready.length} pending or failed ${ready.length === 1 ? 'certificate email' : 'certificate emails'} from your connected Gmail account?`)) return;
      for (const row of ready) {
        if (stop.current) break;
        setNotice(`Processing ${completed + 1} of ${ready.length} · ${row.recipientName}`);
        try {
          const message = await prepareIssuedEmail(design, row.renderFields!, {
            id: row.id, name: row.recipientName, email: row.recipientEmail!,
          }, event.name, mailPreferences, row.rowData);
          const sendWhenReady = async () => {
            while (!stop.current) {
              try {
                return await sendEmailV2(message);
              } catch (error) {
                if (!(error instanceof EmailRateLimitError) || error.source !== 'account') throw error;
                setNotice(error.message);
                const end = Date.now() + error.retryAfter * 1000;
                while (!stop.current && Date.now() < end) await delay(Math.min(250, end - Date.now()));
              }
            }
          };
          const result = await sendWhenReady();
          if (!result) break;
          if (result.status === 'reconnect_required') {
            setGmailState('needs-authorization');
            stoppedReason = 'The remaining emails are awaiting send. Authorize Gmail to continue.';
            break;
          }
          acceptedHere++;
        } catch (error) {
          if (error instanceof EmailDeliveryBlockedError) {
            completed++;
            continue;
          }
          if (error instanceof EmailUnconfirmedError) {
            unconfirmedHere++;
            if (error.networkFailure) {
              stoppedReason = 'The connection was interrupted. Refresh delivery status before continuing.';
              break;
            }
          } else if (error instanceof EmailRateLimitError || error instanceof IssuanceAccessRequiredError || error instanceof IssuedArtworkUnavailableError) {
            stoppedReason = error.message;
            break;
          } else {
            failedHere++;
            if (!firstFailure && error instanceof Error) firstFailure = error.message;
          }
        }
        completed++;
      }
    } catch (error) {
      stoppedReason = error instanceof Error ? error.message : 'Could not load the recipients to send.';
    } finally {
      try {
        if (mounted.current) {
          setNotice([
            `${acceptedHere} accepted by Gmail.`,
            failedHere ? `${failedHere} failed. ${firstFailure}` : '',
            unconfirmedHere ? `${unconfirmedHere} need review in Gmail Sent.` : '',
            stoppedReason || (stop.current ? 'Queue stopped.' : ''),
          ].filter(Boolean).join(' '));
          await onChange().catch(() => setNotice('Delivery status could not be refreshed. Refresh before continuing.'));
        }
      } finally {
        queueActive.current = false;
        if (mounted.current) setRunning(false);
      }
    }
  }

  async function review(row: UnconfirmedRecipient, found: boolean) {
    if (reviewing || running) return;
    const prompt = found ? `Confirm you found this certificate email for ${row.recipientEmail} in Gmail Sent.`
      : row.mailPriorAccepted ? `Confirm you could not find this resend for ${row.recipientEmail} in Gmail Sent. The previous acceptance will be kept.`
      : `Confirm you checked Gmail Sent for ${row.recipientEmail} and are comfortable making this certificate eligible to send.`;
    if (!await ask(found ? 'Mark as sent' : row.mailPriorAccepted ? 'Keep previous acceptance' : 'Allow send', prompt)) return;
    setReviewing(row.id);
    try {
      const status = await reviewCertificateMail(row.id, row.mailVersion, found);
      setNotice(found ? 'Recorded as confirmed in Gmail Sent.'
        : status === 'accepted' ? 'Previous Gmail acceptance retained.' : 'Email is now ready to send.');
    } catch (error) {
      setNotice(error instanceof Error ? error.message : 'Could not save the review.');
    } finally {
      try {
        await onChange().catch(() => setNotice('Delivery status could not be refreshed. Refresh before continuing.'));
      } finally {
        setReviewing(null);
      }
    }
  }

  const { attachPdf, attachPng } = issuedMailFormats(preferences);
  const formatList = [attachPdf && 'PDF', attachPng && 'PNG'].filter(Boolean).join(', ');
  return <section aria-label="Certificate email delivery" className="space-y-3 border-b border-app-border pb-4">
    {confirmation}
    <button type="button" aria-expanded={open} disabled={running || loading} onClick={() => { if (open) setOpen(false); else void openQueue(); }}
      className="inline-flex items-center gap-2 rounded-full bg-app-surface px-3 py-2 text-sm font-semibold text-slate-900 hover:bg-stone-200 aria-expanded:bg-stone-900 aria-expanded:text-white disabled:opacity-50">
      <Mail className="h-4 w-4" /> {readyCount > 0 && !open ? `Resume email delivery (${readyCount})` : 'Email delivery'}
    </button>
    <Presence>{open && <div className="ui-disclosure"><div className="min-h-0 overflow-hidden space-y-3">
      {!loading && counts && <p className="text-xs text-stone-700">{counts.pending} awaiting send · {counts.failed} failed · {counts.accepted} accepted by Gmail · {counts.sending} in flight · {counts.unknown} unconfirmed</p>}
      {loading && <p role="status" className="text-sm text-stone-600">Checking delivery status and Gmail authorization…</p>}
      {blocked > 0 && <p className="text-sm text-amber-800">{blocked} {blocked === 1 ? 'recipient is' : 'recipients are'} missing saved certificate data required to send.</p>}
      {readyCount > 0 && <p className="text-sm text-stone-700">Keep this tab open while sending. You can return here to resume emails that are still awaiting send.</p>}
      {designResponse && <p className="text-sm text-stone-700">Attachments {formatList || 'unspecified'}{preferences?.subject ? ` · Subject “${preferences.subject}”` : ''}</p>}
      {!loading && gmailState === 'needs-authorization' && senderEmail && readyCount > 0 && (
        <div className="max-w-xs">
          <GmailAuthorization email={senderEmail} onError={setNotice} onSuccess={() => {
            setGmailState('ready');
            setNotice('Gmail authorized. You can resume delivery.');
          }} />
        </div>
      )}
      <div className="flex flex-wrap items-center gap-4">
        {running ? <button type="button" className="text-sm font-semibold underline" onClick={() => { stop.current = true; }}>Stop after current email</button>
          : <button type="button" onClick={() => void runQueue()} disabled={loading || gmailState !== 'ready' || !designResponse || !formatList || !readyCount || Boolean(reviewing)}
            className="rounded-md bg-slate-900 px-3 py-2 text-xs font-semibold text-white disabled:opacity-40">Send remaining emails ({readyCount})</button>}
        <button type="button" className="text-sm font-semibold underline" disabled={running || loading} onClick={() => void openQueue()}>Refresh delivery status</button>
      </div>
      <BackgroundBatchPanel
        key={eventId}
        eventId={eventId}
        eligibleCount={readyCount}
        mailPreferences={
          preferences ??
          (designResponse
            ? {
                subject: `Your certificate from ${designResponse.event.name}`,
                bodyPlain: 'Congratulations! Your certificate is attached.',
                bodyHtml: '',
                attachPdf: true,
                attachJpg: false,
                attachPng: false,
              }
            : null)
        }
        onBatchProgress={onChange}
      />
      {notice && <p role="status" className="text-sm text-slate-700">{notice}</p>}
      {counts && (counts.unknown > 0 || reviewPage > 0) && <div>
        <h3 className="font-semibold text-slate-900">Review uncertain sends</h3>
        <p className="mt-1 text-sm text-stone-700">Check the recipient, subject, and send time in Gmail Sent before updating the record.</p>
        <ul className="mt-2 divide-y divide-stone-200">
          {unknown.map((row) => <li key={row.id} className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1 py-2 text-sm">
            <div className="min-w-0 break-all">
              <p>{row.recipientName} · {row.recipientEmail}</p>
              <p className="text-xs text-stone-600">{row.mailUpdatedAt ? `${new Date(row.mailUpdatedAt).toLocaleString()} · ` : ''}{row.mailDetail || (row.mailUpdatedAt ? 'The send was interrupted.' : 'No historical delivery record.')}</p>
            </div>
            <div className="flex gap-3 text-xs font-semibold">
              {designResponse && <a className="underline" href={gmailReviewUrl(row)} target="_blank" rel="noreferrer">Search Sent</a>}
              <button type="button" disabled={running || Boolean(reviewing)} onClick={() => void review(row, true)} className="underline disabled:opacity-50">Found in Sent</button>
              <button type="button" disabled={running || Boolean(reviewing)} onClick={() => void review(row, false)} className="underline disabled:opacity-50">{row.mailPriorAccepted ? 'Keep previous acceptance' : 'Allow send'}</button>
            </div>
          </li>)}
        </ul>
        {(reviewPage > 0 || counts.unknown > 15) && <nav aria-label="Unconfirmed email pages" className="flex gap-3 text-xs font-semibold">
          <button type="button" disabled={reviewPage === 0} onClick={() => void loadSummary(reviewPage - 1).catch(() => setNotice('Could not load the previous page.'))}>Previous</button>
          <span>Page {reviewPage + 1}</span>
          <button type="button" disabled={(reviewPage + 1) * 15 >= counts.unknown} onClick={() => void loadSummary(reviewPage + 1).catch(() => setNotice('Could not load the next page.'))}>Next</button>
        </nav>}
      </div>}
    </div></div>}</Presence>
  </section>;
}
