'use client';

import { useEffect, useState } from 'react';

interface TrackSnapshot {
  batchId: string;
  status: string;
  totalItems: number;
  counts: Record<string, number>;
  startedAt: string | null;
  completedAt: string | null;
  error?: string;
}

function count(snapshot: TrackSnapshot, key: string): number {
  return snapshot.counts[key] ?? 0;
}

export function TrackFeed({ batchId }: { batchId: string }) {
  const [snapshot, setSnapshot] = useState<TrackSnapshot | null>(null);
  const [connected, setConnected] = useState(false);
  const [problem, setProblem] = useState('');

  useEffect(() => {
    const controller = new AbortController();
    let socket: WebSocket | null = null;
    let timer: ReturnType<typeof setTimeout>;
    let retryMs = 1000;
    let finished = false;
    function retry() {
      if (controller.signal.aborted || finished) return;
      setConnected(false);
      setProblem('Connection interrupted. Reconnecting…');
      timer = setTimeout(connect, retryMs);
      retryMs = Math.min(30000, retryMs * 2);
    }
    async function connect() {
      try {
        const response = await fetch(`/api/track-origin?batchId=${encodeURIComponent(batchId)}`, { signal: controller.signal });
        if (controller.signal.aborted) return;
        if (response.status === 401) { window.location.replace(`/login?returnTo=${encodeURIComponent(window.location.pathname)}`); return; }
        if (response.status === 403 || response.status === 404) { setProblem('This batch is unavailable for this account.'); return; }
        if (!response.ok) throw new Error();
        const body = await response.json();
        if (controller.signal.aborted) return;
        if (!body.origin) {
          setProblem('The live feed is not configured.');
          return;
        }
        const url = new URL(body.origin);
        url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
        url.pathname = `/track/${batchId}`;
        url.searchParams.set('token', body.token);
        socket = new WebSocket(url);
        socket.addEventListener('open', () => { setConnected(true); setProblem(''); });
        socket.addEventListener('message', (event) => {
          const next = JSON.parse(String(event.data)) as TrackSnapshot;
          if (next.error) { finished = true; setProblem(next.error); }
          else { retryMs = 1000; finished = ['completed','failed','cancelled'].includes(next.status); setSnapshot(next); }
        });
        socket.addEventListener('close', retry);
      } catch { retry(); }
    }
    void connect();
    return () => {
      controller.abort();
      clearTimeout(timer);
      socket?.close();
    };
  }, [batchId]);

  const remaining = snapshot
    ? count(snapshot, 'queued') + count(snapshot, 'rendering') + count(snapshot, 'sending')
    : 0;

  return (
    <main className="mx-auto max-w-xl px-6 py-16 text-stone-900">
      <img src="/art/voxel-envelope.svg" alt="" className="w-12 h-12 voxel-sticker mb-4" />
      <h1 className="page-title">Email delivery progress</h1>
      <p className="mt-4 border-b border-app-border pb-4 text-sm text-stone-500">
        {snapshot && ['completed', 'failed', 'cancelled'].includes(snapshot.status)
          ? 'This batch is finished.'
          : connected
            ? 'Updating live.'
            : 'Connecting…'}
      </p>
      {problem && <p className="animate-smooth-fade mt-4 text-sm text-red-700">{problem}</p>}
      {snapshot && (
        <div className="animate-smooth-fade mt-6 tabular-nums divide-y divide-stone-200/60 text-sm">
          <p className="py-3 font-semibold">{snapshot.status.replaceAll('_', ' ')}</p>
          <p className="py-3 text-stone-700">
            {count(snapshot, 'accepted')} / {snapshot.totalItems} accepted by Gmail
            {remaining > 0 ? ` · ${remaining} remaining` : ''}
            {count(snapshot, 'failed') > 0 ? ` · ${count(snapshot, 'failed')} failed` : ''}
            {count(snapshot, 'unknown') > 0 ? ` · ${count(snapshot, 'unknown')} unconfirmed` : ''}
            {count(snapshot, 'skipped') > 0 ? ` · ${count(snapshot, 'skipped')} skipped` : ''}
          </p>
          {snapshot.startedAt && <p className="py-3 text-stone-600">Started {new Date(snapshot.startedAt).toLocaleString()}</p>}
          {snapshot.completedAt && <p className="py-3 text-stone-600">Finished {new Date(snapshot.completedAt).toLocaleString()}</p>}
        </div>
      )}
    </main>
  );
}
