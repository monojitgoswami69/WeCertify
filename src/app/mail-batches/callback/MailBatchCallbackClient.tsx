'use client';

import { useEffect } from 'react';
import Link from 'next/link';

const REASON_MESSAGES: Record<string, string> = {
  cancelled: 'Google authorization was cancelled before granting permission.',
  provider_error: 'Google returned an authorization error. Please try again.',
  unauthorized: 'Your session expired. Sign in again and retry.',
  invalid_callback: 'The sign-in link was incomplete. Please try again.',
  rejected: 'This connection request expired. Please start again.',
  failed: 'Could not finish connecting Gmail. Please try again.',
};

export function MailBatchCallbackClient({
  status,
  batchId,
  eventId,
  reason,
}: {
  status: 'authorized' | 'error';
  batchId: string;
  eventId: string;
  reason: string;
}) {
  useEffect(() => {
    const result = { type: 'wecertify-worker-oauth', status, batchId, eventId, reason };
    if (typeof BroadcastChannel === 'function' && status === 'authorized') {
      const channel = new BroadcastChannel('wecertify-worker-oauth');
      channel.postMessage(result);
      channel.close();
    }
    window.opener?.postMessage(result, window.location.origin);
    if (status === 'authorized' && (window.opener || window.history.length <= 1)) window.close();
  }, [status, batchId, eventId, reason]);

  const returnHref = eventId ? `/dashboard?eventId=${encodeURIComponent(eventId)}` : '/dashboard';
  const detail =
    status === 'authorized'
      ? 'Gmail is connected and your emails are queued. You can close this tab.'
      : REASON_MESSAGES[reason] || 'Gmail could not be connected.';

  return (
    <main className="min-h-dvh bg-white text-stone-900 flex flex-col justify-center px-6 py-16">
      <div className="max-w-md mx-auto w-full rounded-3xl bg-white border border-app-border p-8 text-center space-y-4 shadow-[0_14px_40px_-24px_rgba(18,21,20,0.14)]">
        <img src={status === 'authorized' ? '/art/voxel-seal.svg' : '/art/voxel-envelope.svg'} alt="" className="size-12 mx-auto voxel-sticker" />
        <h1 className="page-title">
          {status === 'authorized' ? 'Gmail connected' : 'Connection not completed'}
        </h1>
        <p className="text-sm leading-relaxed text-stone-500">{detail}</p>
        <div className="pt-2">
          <Link href={returnHref} className="brick-btn-dark inline-flex items-center px-5 py-2.5 rounded-full text-sm font-semibold">
            Back to Dashboard
          </Link>
        </div>
      </div>
    </main>
  );
}
