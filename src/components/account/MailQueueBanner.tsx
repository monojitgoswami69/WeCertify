'use client';

import { useCallback, useEffect, useState } from 'react';
import { useSearchParams } from 'next/navigation';
import { apiFetch } from '../../lib/api-client';
import { authorizeInWindow, reserveBatchOAuthWindow } from '../../lib/batch-oauth-window';

interface ActiveQueue {
  id: string;
  eventId: string;
  eventName: string;
  status: string;
  statusReason: string | null;
  totalItems: number;
}

export function MailQueueBanner() {
  const searchParams = useSearchParams();
  const reauthId = searchParams.get('reauth');
  const [queues, setQueues] = useState<ActiveQueue[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState('');
  const [unavailable, setUnavailable] = useState(false);

  const load = useCallback(async () => {
    const response = await apiFetch('/api/mail-batches/queue');
    const body = await response.json().catch(() => ({}));
    if (!response.ok || !Array.isArray(body.queues)) throw new Error('Queue status unavailable.');
    setQueues(body.queues);
    setUnavailable(false);
  }, []);

  useEffect(() => {
    const refresh = () => { void load().catch(() => setUnavailable(true)); };
    const timer = setInterval(refresh, 10_000);
    refresh();
    return () => clearInterval(timer);
  }, [load]);

  const needsAuth = (queues ?? []).filter((queue) => queue.status === 'paused_auth' || queue.status === 'awaiting_auth');
  const focus = needsAuth.find((queue) => queue.id === reauthId) ?? needsAuth[0] ?? null;
  const sending = (queues ?? []).filter((queue) => queue.status === 'running' || queue.status === 'queued' || queue.status === 'cancelling');
  const cooling = queues?.find(q => q.status === 'paused_rate_limit');

  async function reauthorize(batchId: string) {
    const popup = reserveBatchOAuthWindow();
    setBusy(true);
    setNote('');
    try {
      const result = await authorizeInWindow(batchId, popup);
      if (result === 'error') setNote('Gmail authorization was not completed. You can try again.');
      await load();
    } catch (error) {
      popup?.close();
      setNote(error instanceof Error ? error.message : 'Gmail authorization could not be started.');
    } finally {
      setBusy(false);
    }
  }

  if (unavailable) return <p role="status" className="px-4 py-2 text-sm">Queue status is temporarily unavailable.</p>;
  if (queues === null) return null;

  return (
    <div className="border-b border-stone-200/80 bg-app-surface px-4 py-2.5 text-sm text-slate-800 sm:px-6">
      {focus ? (
        <p>
          <span className="font-semibold">{focus.eventName}</span>
          {focus.status === 'awaiting_auth' ? ' is awaiting Gmail consent.' : ' needs Gmail authorization to resume.'}
          {' '}
          <button
            type="button"
            disabled={busy}
            onClick={() => void reauthorize(focus.id)}
            className="font-semibold underline underline-offset-4 disabled:opacity-40"
          >
            {busy ? 'Opening Google…' : focus.status === 'awaiting_auth' ? 'Authorize Gmail' : 'Authorize Gmail again'}
          </button>
        </p>
      ) : cooling ? <p>{cooling.eventName} is paused by Gmail limits. <a className="underline" href={`/dashboard?eventId=${cooling.eventId}`}>View delivery status</a></p> : sending.length > 0 ? (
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
