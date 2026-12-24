'use client';

import { useEffect, useRef, useState } from 'react';
import { AlertTriangle, RotateCcw, Link2, Check, Clock } from 'lucide-react';
import { CertificatePreview, type CertificateAssetSpec } from '@/components/verify/CertificatePreview';

type VerifyResponse =
  | {
      status: 'valid';
      recipientName: string;
      recipientEmail?: string | null;
      eventName?: string | null;
      issuedAt: string;
      issuedBy?: string | null;
      expiresAt?: string | null;
      expired?: boolean;
    }
  | {
      status: 'revoked';
      recipientName?: string;
      recipientEmail?: string | null;
      eventName?: string | null;
      issuedAt?: string;
      issuedBy?: string | null;
    }
  | { status: 'not_found' }
  | { status: 'rate_limited'; detail?: string }
  | { status: 'error'; detail?: string };

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

interface InFlightVerifyBatch {
  verifyPromise: Promise<VerifyResponse> | null;
  assetPromise: Promise<CertificateAssetSpec | null> | null;
}

const inFlightVerifyBatches = new Map<string, InFlightVerifyBatch>();

function fetchAssetSpec(encodedId: string): Promise<CertificateAssetSpec | null> | null {
  return UUID_RE.test(decodeURIComponent(encodedId).trim())
    ? fetch(`/api/verify/${encodedId}/asset`)
        .then((res) => (res.ok ? (res.json() as Promise<CertificateAssetSpec>) : null))
        .catch(() => null)
    : null;
}

function loadVerifyBatch(id: string, forceRefresh: boolean): InFlightVerifyBatch {
  const key = id;
  if (!forceRefresh) {
    const existing = inFlightVerifyBatches.get(key);
    if (existing) return existing;
  }

  const encodedId = encodeURIComponent(id);
  const verifyPromise = fetch(`/api/verify/${encodedId}`, { credentials: 'same-origin' })
    .then(async (res) => (await res.json().catch(() => ({ status: 'error' }))) as VerifyResponse)
    .catch(() => ({ status: 'error' }) as VerifyResponse);

  const assetPromise = fetchAssetSpec(encodedId);

  const entry: InFlightVerifyBatch = { verifyPromise, assetPromise };
  inFlightVerifyBatches.set(key, entry);
  void verifyPromise.finally(() => {
    setTimeout(() => {
      if (inFlightVerifyBatches.get(key) === entry) {
        inFlightVerifyBatches.delete(key);
      }
    }, 250);
  });

  return entry;
}

export function VerifyClient({
  id,
  defaultIssuedBy,
  initialResult,
}: {
  id: string;
  defaultIssuedBy?: string;
  initialResult?: VerifyResponse;
}) {
  const [state, setState] = useState<'loading' | VerifyResponse>(initialResult ?? 'loading');
  const [previewAvailable, setPreviewAvailable] = useState(true);
  const [prefetchedAsset, setPrefetchedAsset] = useState<Promise<CertificateAssetSpec | null> | null>(null);
  const requestSeqRef = useRef(0);

  const fetchVerification = (forceRefresh = false) => {
    setState('loading');
    setPreviewAvailable(true);
    const requestSeq = ++requestSeqRef.current;
    let cancelled = false;
    const isStale = () => cancelled || requestSeq !== requestSeqRef.current;

    const { verifyPromise, assetPromise } = loadVerifyBatch(id, forceRefresh);
    setPrefetchedAsset(assetPromise);

    verifyPromise?.then((data) => {
      if (!isStale()) setState(data);
    });

    return () => {
      cancelled = true;
    };
  };

  useEffect(() => {
    if (initialResult && initialResult.status !== 'error') return;
    const cancel = fetchVerification();
    return () => {
      if (cancel) cancel();
    };
  }, [id, initialResult]);

  const formatDate = (iso: string) => {
    try {
      return new Date(iso).toLocaleDateString(undefined, {
        year: 'numeric',
        month: 'long',
        day: 'numeric',
      });
    } catch {
      return iso;
    }
  };

  if (state === 'loading') {
    return (
      <div className="w-full max-w-md mx-auto flex flex-col items-center text-center py-10 animate-fade-in" role="status">
        <div className="size-8 rounded-full border-2 border-primary-200 border-t-primary-600 animate-spin mb-5" />
        <h1 className="page-title text-stone-900">Checking certificate</h1>
        <p className="mt-2 text-sm text-stone-500">One moment while we look it up…</p>
      </div>
    );
  }

  if (state.status === 'valid') {
    return (
      <div className="w-full">
        <div
          className={
            previewAvailable
              ? 'w-full grid grid-cols-1 gap-10 lg:grid-cols-[minmax(0,3fr)_minmax(0,2fr)] lg:gap-12 xl:gap-16 items-center'
              : 'w-full max-w-lg mx-auto'
          }
        >
          {previewAvailable && (
            <CertificatePreview
              certificateId={id}
              recipientName={state.recipientName}
              prefetchedAsset={prefetchedAsset}
              onAvailabilityChange={setPreviewAvailable}
            />
          )}

          <div className="w-full max-w-md mx-auto rounded-3xl bg-white border border-app-border p-7 sm:p-8 shadow-[0_14px_40px_-24px_rgba(18,21,20,0.14)]">
            <div className="flex items-center gap-4 animate-fade-in">
              {state.expired ? (
                <div className="size-12 rounded-2xl bg-amber-50 border border-amber-200 flex items-center justify-center shrink-0">
                  <Clock aria-hidden="true" className="size-6 text-amber-700" />
                </div>
              ) : (
                <img src="/art/voxel-seal.svg" alt="" className="size-14 voxel-sticker shrink-0" />
              )}
              <div>
                <h1 className="page-title">
                  {state.expired ? 'Expired certificate' : 'Valid certificate'}
                </h1>
                <p className="mt-0.5 text-sm text-stone-500">
                  {state.expired ? 'Past its valid date.' : 'Verified by WeCertify.'}
                </p>
              </div>
            </div>

            {state.expired && state.expiresAt && (
              <p
                className="mt-4 rounded-xl border border-amber-200 bg-amber-50 px-3.5 py-2.5 text-sm text-amber-900"
                role="status"
              >
                This certificate expired on {formatDate(state.expiresAt)}.
              </p>
            )}

            <dl className="w-full mt-6 border-t border-app-border divide-y divide-app-border">
              <div className="py-3 flex flex-col sm:flex-row sm:items-baseline justify-between gap-1 sm:gap-4 verify-row-animate">
                <dt className="text-sm text-stone-500 shrink-0">Awarded to</dt>
                <dd className="text-sm font-semibold text-stone-900 break-words sm:text-right">
                  {state.recipientName}
                </dd>
              </div>

              {state.eventName && (
                <div className="py-3 flex flex-col sm:flex-row sm:items-baseline justify-between gap-1 sm:gap-4 verify-row-animate">
                  <dt className="text-sm text-stone-500 shrink-0">Event</dt>
                  <dd className="text-sm font-medium text-stone-900 break-words sm:text-right">
                    {state.eventName}
                  </dd>
                </div>
              )}

              {(state.issuedBy || defaultIssuedBy) && (
                <div className="py-3 flex flex-col sm:flex-row sm:items-baseline justify-between gap-1 sm:gap-4 verify-row-animate">
                  <dt className="text-sm text-stone-500 shrink-0">Issued by</dt>
                  <dd className="text-sm font-medium text-stone-900 break-words sm:text-right">
                    {state.issuedBy || defaultIssuedBy}
                  </dd>
                </div>
              )}

              {state.recipientEmail && (
                <div className="py-3 flex flex-col sm:flex-row sm:items-baseline justify-between gap-1 sm:gap-4 verify-row-animate">
                  <dt className="text-sm text-stone-500 shrink-0">Email</dt>
                  <dd className="text-sm font-medium text-stone-900 break-all sm:text-right">
                    {state.recipientEmail}
                  </dd>
                </div>
              )}

              <div className="py-3 flex flex-col sm:flex-row sm:items-baseline justify-between gap-1 sm:gap-4 verify-row-animate">
                <dt className="text-sm text-stone-500 shrink-0">Date</dt>
                <dd className="text-sm font-medium text-stone-900 tabular-nums sm:text-right">
                  {formatDate(state.issuedAt)}
                </dd>
              </div>
            </dl>

            <ShareRow eventName={state.eventName ?? ''} issuedBy={state.issuedBy || defaultIssuedBy || ''} />
          </div>
        </div>
      </div>
    );
  }

  if (state.status === 'revoked') {
    return (
      <div className="w-full max-w-md mx-auto rounded-3xl bg-white border border-app-border p-8 text-center animate-fade-in">
        <div className="size-12 mx-auto rounded-2xl bg-red-50 border border-red-200 flex items-center justify-center mb-4">
          <AlertTriangle className="size-6 text-red-700" aria-hidden="true" />
        </div>
        <h1 className="page-title">Certificate revoked</h1>
        <p className="mt-2.5 text-sm leading-relaxed text-stone-500">
          This certificate is no longer valid. The organizer has cancelled it.
        </p>
      </div>
    );
  }

  if (state.status === 'not_found') {
    return (
      <div className="w-full max-w-md mx-auto rounded-3xl bg-white border border-app-border p-8 text-center animate-fade-in">
        <img src="/art/voxel-qr.svg" alt="" className="size-14 mx-auto mb-4 voxel-sticker opacity-80" />
        <h1 className="page-title">Certificate not found</h1>
        <p className="mt-2.5 text-sm leading-relaxed text-stone-500">
          We couldn’t find a certificate matching this link. Please check the link or scan the QR code again.
        </p>
      </div>
    );
  }

  return (
    <div className="w-full max-w-md mx-auto rounded-3xl bg-white border border-app-border p-8 text-center animate-fade-in">
      <div className="size-12 mx-auto rounded-2xl bg-app-surface flex items-center justify-center mb-4">
        <AlertTriangle className="size-6 text-stone-500" aria-hidden="true" />
      </div>
      <h1 className="page-title">
        {state.status === 'rate_limited' ? 'Too many checks' : 'Unable to check right now'}
      </h1>
      <p className="mt-2.5 text-sm leading-relaxed text-stone-500">
        {state.status === 'rate_limited'
          ? state.detail || 'Please wait a moment and try again.'
          : state.detail || 'Please try again in a moment.'}
      </p>
      <button
        type="button"
        onClick={() => fetchVerification(true)}
        className="brick-btn-dark mt-6 inline-flex items-center gap-2 px-5 py-2.5 rounded-full text-sm font-semibold cursor-pointer"
      >
        <RotateCcw className="w-3.5 h-3.5" aria-hidden="true" />
        <span>Try again</span>
      </button>
    </div>
  );
}

function ShareRow({ eventName, issuedBy }: { eventName: string; issuedBy: string }) {
  const [copied, setCopied] = useState(false);
  const pageUrl = typeof window !== 'undefined' ? window.location.href : '';
  const certName = eventName ? `${eventName} certificate` : 'This verified certificate';
  const enc = encodeURIComponent;

  const linkedIn = `https://www.linkedin.com/profile/add?startTask=CERTIFICATION&name=${enc(certName)}&organizationName=${enc(issuedBy)}&certUrl=${enc(pageUrl)}`;
  const tweet = `https://twitter.com/intent/tweet?text=${enc(`I earned ${certName}${issuedBy ? ` from ${issuedBy}` : ''} — verify it here:`)}&url=${enc(pageUrl)}`;

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(pageUrl);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      // Clipboard unavailable.
    }
  };

  return (
    <div className="w-full mt-6 flex items-center gap-2 flex-wrap animate-fade-in">
      <a
        href={linkedIn}
        target="_blank"
        rel="noopener noreferrer"
        className="brick-btn-soft inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-semibold rounded-full"
      >
        <LinkedInGlyph className="w-3.5 h-3.5 text-[#0a66c2]" />
        Add to LinkedIn
      </a>
      <a
        href={tweet}
        target="_blank"
        rel="noopener noreferrer"
        className="brick-btn-soft inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-semibold rounded-full"
      >
        <XGlyph className="w-3 h-3 text-stone-900" />
        Share on X
      </a>
      <button
        type="button"
        onClick={() => void copy()}
        className="brick-btn-soft inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-semibold rounded-full cursor-pointer"
      >
        {copied ? (
          <>
            <Check className="w-3.5 h-3.5 text-primary-700" aria-hidden="true" />
            Copied
          </>
        ) : (
          <>
            <Link2 className="w-3.5 h-3.5 text-stone-500" aria-hidden="true" />
            Copy link
          </>
        )}
      </button>
    </div>
  );
}

function LinkedInGlyph({ className }: { className?: string }) {
  return (
    <svg className={className} viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
      <path d="M20.45 20.45h-3.55v-5.57c0-1.33-.03-3.04-1.85-3.04-1.85 0-2.14 1.45-2.14 2.94v5.67H9.36V9h3.41v1.56h.05c.47-.9 1.63-1.85 3.36-1.85 3.6 0 4.27 2.37 4.27 5.45v6.29zM5.34 7.43a2.06 2.06 0 1 1 0-4.12 2.06 2.06 0 0 1 0 4.12zM7.12 20.45H3.56V9h3.56v11.45z" />
    </svg>
  );
}

function XGlyph({ className }: { className?: string }) {
  return (
    <svg className={className} viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
      <path d="M18.24 2.25h3.31l-7.23 8.26 8.5 11.24h-6.66l-5.21-6.82-5.97 6.82H1.67l7.73-8.84L1.25 2.25h6.83l4.71 6.23 5.45-6.23zm-1.16 17.52h1.83L7.08 4.13H5.12l11.96 15.64z" />
    </svg>
  );
}
