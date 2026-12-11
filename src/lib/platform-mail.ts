/**
 * Mailtrap delivery for platform notices. Certificate mail stays on Gmail.
 * The queue module inserts the row. This module sends one.
 * MAILTRAP_SANDBOX=true posts into the sandbox inbox. Otherwise the live send API is used.
 */
function mailtrapTarget(): { url: string; token: string; fromEmail: string; fromName: string } | null {
  const token = process.env.MAILTRAP_API_TOKEN?.trim();
  const fromEmail = process.env.MAILTRAP_FROM_EMAIL?.trim();
  if (!token || !fromEmail) return null;
  const fromName = process.env.MAILTRAP_FROM_NAME?.trim() || 'WeCertify';
  const sandbox = process.env.MAILTRAP_SANDBOX === 'true';
  if (!sandbox) {
    return { url: 'https://send.api.mailtrap.io/api/send', token, fromEmail, fromName };
  }
  const inbox = process.env.MAILTRAP_INBOX_ID?.trim();
  if (!inbox || !/^[1-9]\d*$/.test(inbox)) return null;
  return {
    url: `https://sandbox.api.mailtrap.io/api/send/${inbox}`,
    token,
    fromEmail,
    fromName,
  };
}

export function mailtrapConfigured(): boolean {
  return mailtrapTarget() !== null;
}

const REPORT_MARK = '\n\n---REPORT---\n';

export async function sendPlatformMail(to: string, subject: string, text: string): Promise<boolean> {
  const target = mailtrapTarget();
  if (!target) return false;
  const reportAt = text.indexOf(REPORT_MARK);
  const message = reportAt >= 0 ? text.slice(0, reportAt) : text;
  const report = reportAt >= 0 ? text.slice(reportAt + REPORT_MARK.length) : '';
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
        text: message,
        category: 'WeCertify',
        ...(report ? {
          attachments: [{
            filename: 'batch-report.txt',
            content: Buffer.from(report, 'utf8').toString('base64'),
            disposition: 'attachment',
          }],
        } : {}),
      }),
      signal: AbortSignal.timeout(8_000),
    });
    if (!response.ok) {
      const detail = await response.text().catch(() => '');
      console.warn(JSON.stringify({
        tag: 'platform-mail',
        message: 'Mailtrap rejected a notice',
        status: response.status,
        detail: detail.slice(0, 300),
      }));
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
