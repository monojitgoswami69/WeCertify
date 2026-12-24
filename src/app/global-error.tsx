'use client';

export default function GlobalError({
  error,
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  return (
    <html lang="en">
      <head><link rel="stylesheet" href="/brand.css" /></head>
      <body style={{ margin: 0, fontFamily: 'var(--ui, system-ui)', background: '#ffffff', color: '#171719' }}>
        <main style={{ minHeight: '100dvh', display: 'flex', alignItems: 'center', justifyContent: 'center', padding: '24px' }}>
          <div style={{ maxWidth: '420px', width: '100%', borderRadius: '24px', border: '1px solid #e6e6eb', padding: '32px', textAlign: 'center' }}>
            <h1 style={{ font: '400 38px/1.05 var(--display)', margin: '0 0 8px' }}>
              Something went wrong
            </h1>
            <p style={{ fontSize: '14px', color: '#62626c', lineHeight: 1.6, margin: '0 0 20px' }}>
              Reload the page to continue. If this keeps happening, contact your organizer admin.
            </p>
            {error?.digest && (
              <p style={{ fontSize: '12px', color: '#62626c', fontFamily: 'monospace', margin: '0 0 20px' }}>
                ref: {error.digest}
              </p>
            )}
            <button
              type="button"
              onClick={reset}
              style={{
                padding: '10px 22px',
                background: '#171719',
                color: '#fff',
                border: 'none',
                borderRadius: '999px',
                fontSize: '14px',
                fontWeight: 600,
                cursor: 'pointer',
              }}
            >
              Reload
            </button>
          </div>
        </main>
      </body>
    </html>
  );
}
