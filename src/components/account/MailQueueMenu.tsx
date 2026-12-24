'use client';

import { Bell } from 'lucide-react';
import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { useSearchParams } from 'next/navigation';
import { apiFetch } from '../../lib/api-client';
import { authorizeInWindow, reserveBatchOAuthWindow } from '../../lib/batch-oauth-window';
import { Presence } from '../ui/Presence';

interface ActiveQueue {
  id: string;
  eventId: string;
  eventName: string;
  status: string;
  totalItems: number;
}

const labels: Record<string, string> = {
  awaiting_auth: 'Awaiting Gmail consent',
  paused_auth: 'Paused for Gmail authorization',
  paused_rate_limit: 'Paused by Gmail limits',
  running: 'Sending',
  queued: 'Queued',
  cancelling: 'Cancelling',
};

export function MailQueueMenu() {
  const searchParams = useSearchParams();
  const reauthId = searchParams.get('reauth');
  const [open, setOpen] = useState(Boolean(reauthId));
  const menuId = useId();
  const root = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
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

  useEffect(() => {
    if (!open) return;
    const dismiss = (event: Event) => {
      if (!root.current?.contains(event.target as Node)) setOpen(false);
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setOpen(false);
        trigger.current?.focus();
      }
    };
    document.addEventListener('pointerdown', dismiss);
    document.addEventListener('focusin', dismiss);
    document.addEventListener('keydown', escape);
    return () => {
      document.removeEventListener('pointerdown', dismiss);
      document.removeEventListener('focusin', dismiss);
      document.removeEventListener('keydown', escape);
    };
  }, [open]);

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

  const count = unavailable ? 0 : queues?.length ?? 0;
  const items = reauthId ? queues?.toSorted((a, b) => Number(b.id === reauthId) - Number(a.id === reauthId)) : queues;

  return (
    <div ref={root}>
      <button
        ref={trigger}
        type="button"
        aria-label={count ? `Mail queues, ${count} active` : 'Mail queues'}
        title="Mail queues"
        aria-expanded={open}
        aria-controls={open ? menuId : undefined}
        onClick={() => setOpen(!open)}
        className="relative grid size-10 cursor-pointer place-items-center rounded-xl text-stone-800 hover:bg-stone-100 aria-expanded:bg-stone-100"
      >
        <Bell className="size-5" aria-hidden="true" />
        {count > 0 && (
          <span className="animate-smooth-fade absolute -top-0.5 -right-0.5 min-w-4.5 rounded-full bg-violet-700 px-1 text-center text-[11px] leading-[18px] font-bold text-white">
            {count}
          </span>
        )}
      </button>
      <Presence>{open && (
        <section id={menuId} aria-label="Mail queues"
          className="ui-popover origin-top-right absolute top-full right-3 z-50 mt-2 max-h-[70dvh] w-80 max-w-[calc(100%-1.5rem)] overflow-y-auto border border-stone-200 bg-white text-sm text-stone-900 sm:right-4">
          <h2 className="border-b border-stone-200 px-4 py-3.5 font-semibold">Mail queues</h2>
          {unavailable || !items || !items.length ? (
            <p role="status" className="animate-smooth-fade px-4 py-4 text-stone-600">
              {unavailable ? 'Queue status is temporarily unavailable.' : !items ? 'Checking mail queues…' : 'No active mail queues.'}
            </p>
          ) : (
            <ul className="animate-smooth-fade divide-y divide-stone-200">
              {items.map(queue => (
                <li key={queue.id} className="space-y-1.5 px-4 py-3">
                  <a className="font-semibold wrap-anywhere hover:underline" href={`/dashboard?eventId=${queue.eventId}`}>
                    {queue.eventName}
                  </a>
                  <p className="text-xs text-stone-600">
                    {labels[queue.status]} · {queue.totalItems} {queue.totalItems === 1 ? 'recipient' : 'recipients'}
                  </p>
                  {(queue.status === 'awaiting_auth' || queue.status === 'paused_auth') && (
                    <button type="button" disabled={busy} onClick={() => void reauthorize(queue.id)}
                      className="text-xs font-semibold text-violet-800 underline underline-offset-4 disabled:opacity-40">
                      {queue.status === 'awaiting_auth' ? 'Authorize Gmail' : 'Authorize Gmail again'}
                    </button>
                  )}
                </li>
              ))}
            </ul>
          )}
          {note && <p role="alert" className="px-4 pb-3 text-red-700">{note}</p>}
        </section>
      )}</Presence>
    </div>
  );
}
