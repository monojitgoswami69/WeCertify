import type { Metadata } from 'next';
import Link from 'next/link';
import { cookies, headers } from 'next/headers';
import { preconnect, preload } from 'react-dom';
import { VerifyClient } from './VerifyClient';
import { SESSION_COOKIE_NAME, readSession } from '@/lib/server-auth';
import { checkVerificationRateLimit, resolveCertificateVerification } from '@/lib/verify-service';
import { env } from '@/lib/env';

export const metadata: Metadata = {
  title: 'Certificate Verification | WeCertify Registry',
  description: 'Check this certificate’s issuer and current status in the WeCertify registry.',
  robots: { index: false },
};

export default async function VerifyPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  preconnect('https://fonts.googleapis.com');
  preconnect('https://fonts.gstatic.com', { crossOrigin: 'anonymous' });

  const [{ id }, cookieStore, requestHeaders] = await Promise.all([params, cookies(), headers()]);
  const token = cookieStore.get(SESSION_COOKIE_NAME)?.value;
  const session = token ? readSession(token) : null;
  const rate = checkVerificationRateLimit(requestHeaders);
  const { payload: initialResult, previewImageUrl } = rate.allowed
    ? await resolveCertificateVerification({ rawId: id, session, includePreview: true })
    : { payload: { status: 'rate_limited', detail: 'Too many verification requests. Try again shortly.' } as const };
  if (previewImageUrl) {
    if (previewImageUrl.startsWith('https://')) {
      preconnect(new URL(previewImageUrl).origin, { crossOrigin: 'anonymous' });
      preload(previewImageUrl, { as: 'image', crossOrigin: 'anonymous' });
    } else {
      preload(previewImageUrl, { as: 'image' });
    }
  }

  const issuedBy = env.ISSUED_BY || env.NEXT_PUBLIC_ISSUED_BY || 'WeCertify';

  return (
    <div className="min-h-screen bg-[#FBFAF5] relative flex flex-col items-center justify-center text-slate-900 selection:bg-emerald-100 selection:text-emerald-900 px-4 sm:px-6 py-10 sm:py-12 overflow-x-hidden">
      {/* Subtle ambient illumination beam */}
      <div
        className="absolute top-0 inset-x-0 h-[420px] bg-[radial-gradient(ellipse_70%_55%_at_50%_0%,rgba(16,185,129,0.065),transparent)] pointer-events-none"
        aria-hidden="true"
      />

      {/* Centered certificate inspection content (wide enough for a large
          certificate showcase alongside the centered verification record) */}
      <main className="w-full max-w-7xl mx-auto flex flex-col items-center justify-center relative z-10">
        <VerifyClient key={id} id={id} defaultIssuedBy={issuedBy} initialResult={initialResult} />
      </main>

      {/* Powered by WeCertify typographic lockup - below content on mobile, bottom-right on desktop */}
      <div className="mt-10 sm:mt-0 sm:fixed sm:bottom-6 sm:right-8 z-30 select-none print:hidden">
        <Link
          href="/"
          className="inline-flex items-baseline gap-1.5 text-stone-500 hover:text-stone-900 transition-colors group"
          title="WeCertify — Verification Registry"
        >
          <span className="text-[11px] sm:text-xs font-semibold tracking-wide text-stone-500 group-hover:text-stone-700">
            powered by
          </span>
          <span className="text-xs sm:text-sm font-jura font-bold tracking-tight text-stone-800 group-hover:text-stone-950 font-[700]">
            WeCertify
          </span>
        </Link>
      </div>
    </div>
  );
}
