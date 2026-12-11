'use client';

import { useCallback, useEffect, useState } from 'react';
import { useSearchParams } from 'next/navigation';
import { apiFetch, startBatchAuthorization } from '../../lib/api-client';

interface ActiveQueue {
  id: string;
  eventId: string;
  eventName: string;
  status: string;
  statusReason: string | null;
  totalItems: number;
}

function waitForOAuth(popup: Window, batchId: string): Promise<void> {
  return new Promise((resolve) => {
    const timeout = setTimeout(finish, 45_000);
    const onMessage = (event: MessageEvent) => {
      if (event.origin !== window.location.origin || event.source !== popup) return;
      if (event.data?.type === 'wecertify-worker-oauth' && event.data.batchId === batchId) finish();
    };
    function finish() {
      clearTimeout(timeout);
      window.removeEventListener('message', onMessage);
      resolve();
    }
    window.addEventListener('message', onMessage);
  });
}

export function MailQueueBanner() {
  const searchParams = useSearchParams();
  const reauthId = searchParams.get('reauth');
  const [queues, setQueues] = useState<ActiveQueue[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState('');

  const load = useCallback(async () => {
    const response = await apiFetch('/api/mail-batches/queue');
    const body = await response.json().catch(() => ({}));
    if (response.ok) setQueues(body.queues ?? []);
  }, []);

  useEffect(() => {
    const timer = setInterval(() => { void load().catch(() => {}); }, 10_000);
    void load().catch(() => setQueues([]));
    return () => clearInterval(timer);
  }, [load]);

  const needsAuth = (queues ?? []).filter((queue) => queue.status === 'paused_auth' || queue.status === 'awaiting_auth');
  const focus = needsAuth.find((queue) => queue.id === reauthId) ?? needsAuth[0] ?? null;
  const sending = (queues ?? []).filter((queue) => queue.status === 'running' || queue.status === 'queued' || queue.status === 'cancelling' || queue.status === 'paused_rate_limit');

  async function reauthorize(batchId: string) {
    const popup = window.open('about:blank', '_blank', 'width=540,height=680');
    setBusy(true);
    setNote('');
    try {
      const { authUrl } = await startBatchAuthorization(batchId);
      if (!popup) {
        window.location.assign(authUrl);
        return;
      }
      popup.location.replace(authUrl);
      await waitForOAuth(popup, batchId);
      popup.close();
      await load();
    } catch (error) {
      popup?.close();
      setNote(error instanceof Error ? error.message : 'Gmail authorization could not be started.');
    } finally {
      setBusy(false);
    }
  }

  if (queues === null) return null;

  return (
    <div className="border-b border-stone-200/80 bg-[#F4F1EA] px-4 py-2.5 text-sm text-slate-800 sm:px-6">
      {focus ? (
        <p>
          <span className="font-semibold">{focus.eventName}</span>
          {' '}is waiting in the queue because Gmail authorization expired.
          {' '}
          <button
            type="button"
            disabled={busy}
            onClick={() => void reauthorize(focus.id)}
            className="font-semibold underline underline-offset-4 disabled:opacity-40"
          >
            {busy ? 'Opening Google…' : 'Authorize Gmail again'}
          </button>
        </p>
      ) : sending.length > 0 ? (
        <p>
          {sending.length === 1 ? '1 background mail queue is active.' : `${sending.length} background mail queues are active.`}
          {' '}
          {sending.map((queue) => queue.eventName).filter(Boolean).join(', ')}
        </p>
      ) : (
        <p>No background mail queues are active.</p>
      )}
      {note && <p className="mt-1 text-red-700">{note}</p>}
    </div>
  );
}
