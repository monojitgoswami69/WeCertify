import { afterEach, describe, expect, it, vi } from 'vitest';
import { EmailUnconfirmedError, sendEmailV2 } from './api-client';

const certificateId = 'bcafdce6-9e71-42cd-a40f-1d2e0b2bd20b';
const mail = {
  certificateId,
  recipientEmail: 'recipient@example.test',
  emailSubject: 'Your certificate',
  emailBodyPlain: 'Congratulations',
  emailBodyHtml: '',
  filename: 'certificate',
  pdfBlob: new Blob(['%PDF-1.4']),
};

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('sendEmailV2', () => {
  it('recovers a lost response using the original attempt without submitting Gmail again', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>()
      .mockRejectedValueOnce(new TypeError('The POST response was lost'))
      .mockResolvedValueOnce(Response.json({ accepted: true }));
    vi.stubGlobal('fetch', fetch);

    await expect(sendEmailV2(mail)).resolves.toMatchObject({ status: 'success' });
    expect(fetch).toHaveBeenCalledTimes(2);
    const [submitPath, submit] = fetch.mock.calls[0];
    const attempt = (submit?.body as FormData).get('attempt_id');
    expect(submitPath).toBe('/api/send-email-v2');
    expect(typeof attempt).toBe('string');
    expect(fetch.mock.calls[1][0]).toBe(`/api/certificates/${certificateId}/mail?attempt=${attempt}`);
    expect(fetch.mock.calls[1][1]?.method).toBeUndefined();
  });

  it('preserves the provider uncertainty without replaying the submission', async () => {
    const detail = 'Gmail acceptance could not be confirmed. Check Gmail Sent before sending again.';
    const fetch = vi.fn().mockResolvedValue(Response.json({ status: 'unconfirmed', detail }, { status: 502 }));
    vi.stubGlobal('fetch', fetch);

    await expect(sendEmailV2(mail)).rejects.toThrow(new EmailUnconfirmedError(false, detail));
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('ends an unresponsive submission and checks its status without resending', async () => {
    const deadline = new AbortController();
    vi.spyOn(AbortSignal, 'timeout').mockReturnValueOnce(deadline.signal);
    const fetch = vi.fn<typeof globalThis.fetch>()
      .mockImplementationOnce(async (_path, init) => {
        expect(init?.signal).toBe(deadline.signal);
        deadline.abort(new DOMException('Timed out', 'TimeoutError'));
        throw deadline.signal.reason;
      })
      .mockResolvedValueOnce(new Response(null, { status: 401 }));
    vi.stubGlobal('fetch', fetch);

    await expect(sendEmailV2(mail)).rejects.toMatchObject({
      name: 'EmailUnconfirmedError',
      networkFailure: true,
      message: expect.stringContaining('timed out'),
    });
    expect(fetch).toHaveBeenCalledTimes(2);
  });
});
