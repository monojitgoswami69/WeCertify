'use client';

import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { ArrowUpRight, X } from 'lucide-react';
import { paintCertificate } from '../../lib/certificate-paint';
import { starterLayout, starters, type Starter } from '../../lib/starter-templates';
import { useAppStore } from '../../store/useAppStore';
import { useHistoryStore } from '../../store/useHistoryStore';
import { dialogFocus } from '../ui/dialog-focus';
import { usePresence } from '../ui/Presence';

async function loadArtwork(template: Starter) {
  const image = new Image();
  image.src = `/starter-templates/${template.id}.svg`;
  await image.decode();
  return image;
}

function Preview({ template }: { template: Starter }) {
  const ref = useRef<HTMLCanvasElement>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    const canvas = ref.current!;
    loadArtwork(template).then(artwork => {
      if (!canvas.isConnected) return;
      const { boxes, qrZones } = starterLayout(template, template.sample);
      paintCertificate(canvas.getContext('2d')!, {
        artwork, width: artwork.naturalWidth, height: artwork.naturalHeight,
        targetWidth: canvas.width, targetHeight: canvas.height, sampleQr: true, qrZones,
        text: boxes.map(box => ({ box, font: box.fontFamily, value: box.staticText ?? 'Amara Chen' })),
      });
    }).catch(() => setFailed(true));
  }, [template]);
  if (failed) return <span>Preview unavailable</span>;
  return <canvas ref={ref} width={640} height={452} aria-hidden="true"
    className="block w-full rounded-xl border border-stone-200 motion-safe:transition-transform motion-safe:group-hover:-translate-y-1" />;
}

export function StarterGalleryModal({ open, onClose }: { open: boolean; onClose: () => void }) {
  const presence = usePresence(open);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);
  const active = useRef(false);
  useLayoutEffect(() => {
    if (!open) return;
    active.current = true;
    setError(false);
    const prev = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => { active.current = false; document.body.style.overflow = prev; };
  }, [open]);

  async function apply(template: Starter) {
    setBusy(true);
    setError(false);
    try {
      const art = await loadArtwork(template);
      const canvas = document.createElement('canvas');
      canvas.width = art.naturalWidth;
      canvas.height = art.naturalHeight;
      canvas.getContext('2d')!.drawImage(art, 0, 0);
      const blob = await new Promise<Blob | null>(resolve => canvas.toBlob(resolve));
      if (!blob) throw new Error('Could not prepare the background.');
      const image = new Image();
      image.src = URL.createObjectURL(blob);
      try {
        await image.decode();
        const store = useAppStore.getState();
        if (!active.current || store.templateImage || store.issuanceStarted || store.isBatchRegistering) return;
        const { boxes, qrZones } = starterLayout(template, store.eventName);
        useHistoryStore.getState().clearHistory();
        store.setTemplate(new File([blob], template.id + '.png', { type: 'image/png' }), image, template.name);
        store.setBoxes(boxes);
        store.setQrZones(qrZones);
        onClose();
      } finally { URL.revokeObjectURL(image.src); }
    } catch {
      setError(true);
    } finally { setBusy(false); }
  }

  if (!presence) return null;
  return <div {...presence} role="dialog" aria-modal="true" aria-label="Starter template gallery" ref={dialogFocus}
    className="ui-overlay fixed inset-0 z-[100] flex items-center justify-center bg-stone-950/50 p-2 backdrop-blur-xs sm:p-6"
    onClick={e => { if (e.target === e.currentTarget && !busy) onClose(); }}
    onKeyDown={e => { if (e.key === 'Escape' && !busy) onClose(); }}>
    <div className="ui-dialog flex max-h-[92dvh] w-full max-w-7xl flex-col overflow-hidden bg-white text-stone-900">
      <header className="flex items-center justify-between gap-4 px-5 py-5 sm:px-7">
        <h2 className="page-title">Starter templates</h2>
        <button className="rounded-full bg-stone-100 p-2 hover:bg-stone-200" disabled={busy}
          onClick={onClose} aria-label="Close gallery"><X size={20}/></button>
      </header>
      {error && <p role="alert" className="px-5 pb-3 text-red-700">Could not load the template. Please try again.</p>}
      <div className="grid min-h-0 gap-x-5 gap-y-6 overflow-y-auto px-5 pt-1 pb-7 sm:grid-cols-2 sm:px-7 md:grid-cols-3 xl:grid-cols-5">
        {starters.map(t => <button type="button" key={t.id} data-design={t.id} aria-label={`Use ${t.name}`}
          disabled={busy} className="group min-w-0 text-left disabled:cursor-wait" onClick={() => void apply(t)}>
          <Preview template={t}/>
          <span className="mt-2 flex items-center justify-between gap-2 font-semibold group-hover:text-primary-700">
            {t.name}<ArrowUpRight size={16} aria-hidden="true" className="text-stone-500"/>
          </span>
        </button>)}
      </div>
    </div>
  </div>;
}
