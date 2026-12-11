import type { Metadata } from 'next';
import localFont from 'next/font/local';
import { PUBLIC_APP_ORIGIN } from '../lib/verification-links';
import './globals.css';

// Self-hosted, subsetted UI fonts (no render-blocking Google CSS request, no
// third-party font fetches). Certificate-content fonts load dynamically via
// src/lib/font-loader.ts and are unaffected.
const inter = localFont({ src: './fonts/inter-latin.woff2', weight: '100 900', display: 'swap', variable: '--gf-inter' });
const jura = localFont({ src: './fonts/jura-latin.woff2', weight: '300 700', display: 'swap', variable: '--gf-jura' });

export const metadata: Metadata = {
  metadataBase: new URL(PUBLIC_APP_ORIGIN),
  title: 'WeCertify | Bulk Certificate Issuance and Verification',
  description: 'Create, email, and verify personalized certificates for events and training programs.',
  applicationName: 'WeCertify',
  icons: {
    icon: [
      { url: '/favicon.ico' },
      { url: '/favicon-16x16.png', sizes: '16x16', type: 'image/png' },
      { url: '/favicon-32x32.png', sizes: '32x32', type: 'image/png' },
    ],
    apple: [
      { url: '/apple-touch-icon.png', sizes: '180x180', type: 'image/png' },
    ],
  },
  // PWA manifest link temporarily disabled so mobile browsers do not trigger install prompts.
};

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html lang="en" className={`${inter.variable} ${jura.variable}`}>
      <head>
        <link rel="icon" href="/favicon.ico" sizes="any" />
        <link rel="icon" type="image/png" sizes="32x32" href="/favicon-32x32.png" />
        <link rel="icon" type="image/png" sizes="16x16" href="/favicon-16x16.png" />
        <link rel="apple-touch-icon" sizes="180x180" href="/apple-touch-icon.png" />
      </head>
      <body className="antialiased bg-[#FBFAF5] text-slate-900 min-h-screen font-sans" style={{ backgroundColor: '#FBFAF5' }}>
        {children}
      </body>
    </html>
  );
}
