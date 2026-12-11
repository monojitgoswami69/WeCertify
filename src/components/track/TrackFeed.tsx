'use client';

import { useEffect, useState } from 'react';

interface TrackSnapshot {
  batchId: string;
  status: string;
  statusReason: string | null;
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
    void fetch('/api/track-origin', { signal: controller.signal })
      .then((response) => response.json())
      .then((body: { origin?: string | null }) => {
        if (!body.origin) {
          setProblem('The live feed is not configured.');
          return;
        }
        const url = new URL(body.origin);
        url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
        url.pathname = `/track/${batchId}`;
        socket = new WebSocket(url);
        socket.addEventListener('open', () => setConnected(true));
        socket.addEventListener('message', (event) => {
          const next = JSON.parse(String(event.data)) as TrackSnapshot;
          if (next.error) setProblem(next.error);
          else setSnapshot(next);
        });
        socket.addEventListener('close', () => setConnected(false));
        socket.addEventListener('error', () => setProblem('The live feed disconnected.'));
      })
      .catch(() => {
        if (!controller.signal.aborted) setProblem('The live feed is not configured.');
      });
    return () => {
      controller.abort();
      socket?.close();
    };
  }, [batchId]);

  const remaining = snapshot
    ? count(snapshot, 'queued') + count(snapshot, 'rendering') + count(snapshot, 'sending')
    : 0;

  return (
    <main className="mx-auto max-w-xl px-6 py-16 text-slate-900">
      <p className="text-xs uppercase tracking-[0.16em] text-stone-500">Background delivery</p>
      <h1 className="mt-3 text-3xl font-semibold tracking-tight">Live batch progress</h1>
      <p className="mt-6 border-b border-stone-200/60 pb-4 text-sm text-stone-600">
        {snapshot && ['completed', 'failed', 'cancelled'].includes(snapshot.status)
          ? 'This batch has finished.'
          : connected
            ? 'Connected to the worker.'
            : 'Waiting for the worker.'}
      </p>
      {problem && <p className="mt-4 text-sm text-red-700">{problem}</p>}
      {snapshot && (
        <div className="mt-6 divide-y divide-stone-200/60 text-sm">
          <p className="py-3 font-semibold">{snapshot.status.replaceAll('_', ' ')}</p>
          <p className="py-3 text-stone-700">
            {count(snapshot, 'accepted')} / {snapshot.totalItems} accepted by Gmail
            {remaining > 0 ? ` · ${remaining} remaining` : ''}
            {count(snapshot, 'failed') > 0 ? ` · ${count(snapshot, 'failed')} failed` : ''}
            {count(snapshot, 'unknown') > 0 ? ` · ${count(snapshot, 'unknown')} unconfirmed` : ''}
            {count(snapshot, 'skipped') > 0 ? ` · ${count(snapshot, 'skipped')} skipped` : ''}
          </p>
          {snapshot.statusReason && <p className="py-3 text-stone-600">{snapshot.statusReason}</p>}
          {snapshot.startedAt && <p className="py-3 text-stone-600">Started {new Date(snapshot.startedAt).toLocaleString()}</p>}
          {snapshot.completedAt && <p className="py-3 text-stone-600">Finished {new Date(snapshot.completedAt).toLocaleString()}</p>}
        </div>
      )}
    </main>
  );
}
