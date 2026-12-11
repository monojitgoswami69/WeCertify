'use client';

import type { ReactNode } from 'react';

export function StepCard({ number, title, status, children }: {
  number: number;
  title: string;
  status: 'pending' | 'active' | 'completed';
  children: ReactNode;
}) {
  const pending = status === 'pending';
  return <section className="border-b border-stone-200/70 pb-3">
    <h3 className={`flex items-baseline gap-2 py-2 text-sm font-semibold ${pending ? 'text-stone-500' : 'text-slate-900'}`}>
      <span className="font-mono text-xs text-stone-500">{number}.</span>{title}
    </h3>
    <div hidden={pending} inert={pending} className="space-y-3">{children}</div>
  </section>;
}
