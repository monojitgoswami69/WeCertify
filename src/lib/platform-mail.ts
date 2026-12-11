/**
 * Mailtrap delivery for platform notices. Certificate mail stays on Gmail.
 * The queue module inserts the row. This module sends one.
 */
function mailtrapTarget(): { url: string; token: string; fromEmail: string; fromName: string } | null {
  const token = process.env.MAILTRAP_API_TOKEN?.trim();
  const fromEmail = process.env.MAILTRAP_FROM_EMAIL?.trim();
  if (!token || !fromEmail) return null;
  const fromName = process.env.MAILTRAP_FROM_NAME?.trim() || 'WeCertify';
  const inbox = process.env.MAILTRAP_INBOX_ID?.trim();
  const sandbox = process.env.MAILTRAP_SANDBOX === 'true';
  const url = sandbox
    ? (inbox ? `https://sandbox.api.mailtrap.io/api/send/${inbox}` : '')
    : 'https://send.api.mailtrap.io/api/send';
  if (!url) return null;
  return { url, token, fromEmail, fromName };
}

export function mailtrapConfigured(): boolean {
  return mailtrapTarget() !== null;
}

export async function sendPlatformMail(to: string, subject: string, text: string): Promise<boolean> {
  const target = mailtrapTarget();
  if (!target) return false;
  try {
    const response = await fetch(target.url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${target.token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        from: { email: target.fromEmail, name: target.fromName },
        to: [{ email: to }],
        subject,
        text,
        category: 'WeCertify',
      }),
      signal: AbortSignal.timeout(8_000),
    });
    if (!response.ok) {
      console.warn(JSON.stringify({ tag: 'platform-mail', message: 'Mailtrap rejected a notice', status: response.status }));
      return false;
    }
    return true;
  } catch (error) {
    console.warn(JSON.stringify({
      tag: 'platform-mail',
      message: 'Platform notice was not sent',
      error: error instanceof Error ? error.name : 'unknown',
    }));
    return false;
  }
}
