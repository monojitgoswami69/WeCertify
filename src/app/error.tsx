'use client';

import { RefreshCw } from 'lucide-react';

export default function Error({
  error,
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  return (
    <main className="min-h-dvh bg-white text-stone-900 flex items-center justify-center px-6 py-16">
      <div className="w-full max-w-md rounded-3xl bg-white border border-app-border p-8 text-center shadow-[0_14px_40px_-24px_rgba(18,21,20,0.14)] space-y-4">
        <img src="/art/voxel-qr.svg" alt="" className="size-14 mx-auto voxel-sticker opacity-85" />
        <h1 className="page-title text-stone-900">Something went wrong</h1>
        <p className="text-sm leading-relaxed text-stone-500">
          We couldn’t load this page. Try again in a moment.
        </p>
        {error?.message && (
          <pre className="rounded-xl bg-app-surface border border-app-border px-3 py-2 text-xs text-red-800 font-mono overflow-x-auto text-left max-h-28">
            {error.message}
          </pre>
        )}
        <div className="pt-2">
          <button
            type="button"
            onClick={reset}
            className="brick-btn-dark inline-flex items-center gap-2 px-5 py-2.5 rounded-full text-sm font-semibold cursor-pointer"
          >
            <RefreshCw className="w-3.5 h-3.5" aria-hidden="true" />
            Try again
          </button>
        </div>
      </div>
    </main>
  );
}
