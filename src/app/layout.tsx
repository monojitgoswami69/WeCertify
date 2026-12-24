import type { Metadata } from 'next';
import { PUBLIC_APP_ORIGIN } from '../lib/verification-links';
import './globals.css';

export const metadata: Metadata = {
  metadataBase: new URL(PUBLIC_APP_ORIGIN),
  title: 'WeCertify | Bulk Certificate Issuance and Verification',
  description: 'Create, email, and verify personalized certificates for events and training programs.',
  applicationName: 'WeCertify',
  icons: { icon: '/art/voxel-mark.svg', apple: '/apple-touch-icon.png' },
  // PWA manifest link temporarily disabled so mobile browsers do not trigger install prompts.
};

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html lang="en">
      <head>
        <link rel="stylesheet" href="/brand.css" />
      </head>
      <body className="antialiased bg-white text-stone-900 min-h-screen font-sans">
        {children}
      </body>
    </html>
  );
}
