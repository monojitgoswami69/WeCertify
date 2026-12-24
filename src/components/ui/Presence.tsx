'use client';

import { cloneElement, isValidElement, useLayoutEffect, useRef, useState, type ReactElement, type ReactNode } from 'react';

const exitMs = 150;

export function usePresence(open: boolean) {
  const [mounted, setMounted] = useState(open);

  useLayoutEffect(() => {
    if (open || window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
      setMounted(open);
    } else if (mounted) {
      const timer = window.setTimeout(() => setMounted(false), exitMs);
      return () => window.clearTimeout(timer);
    }
  }, [open, mounted]);

  return open || mounted ? { 'data-presence': open ? 'open' : 'closing', inert: !open } : null;
}

export function Presence({ children }: { children: ReactNode }) {
  const child = isValidElement(children) ? children : null;
  const presence = usePresence(Boolean(child));
  const previous = useRef<ReactElement | null>(null);

  useLayoutEffect(() => {
    if (child || !presence) previous.current = child;
  });

  const element = child ?? previous.current;
  return presence && element ? cloneElement(element, presence) : null;
}

export function showDialog(dialog: HTMLDialogElement | null) {
  if (!dialog) return;
  dialog.showModal();
  return () => dialog.close();
}
