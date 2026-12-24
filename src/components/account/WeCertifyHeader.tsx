import type { ReactNode } from 'react';
import Image from 'next/image';
import Link from 'next/link';
import { AccountMenu } from './AccountMenu';

export function WeCertifyHeader({ children }: { children?: ReactNode }) {
  return (
    <header className="relative z-30 flex shrink-0 items-center justify-between gap-2 border-b border-app-border bg-white/90 backdrop-blur px-4 py-2.5 sm:gap-4 sm:px-6 sm:py-3">
      <Link href="/dashboard" className="flex min-w-0 items-center gap-2.5 hover:opacity-85 transition-opacity">
        <Image src="/art/voxel-mark.svg" alt="" width={36} height={36} loading="eager" className="size-8 shrink-0 object-contain sm:size-9" />
        <span className="font-sans text-base sm:text-lg leading-tight font-bold tracking-tight text-stone-900">WeCertify</span>
      </Link>
      <div className="flex shrink-0 items-center gap-2">
        {children}
        <AccountMenu />
      </div>
    </header>
  );
}
