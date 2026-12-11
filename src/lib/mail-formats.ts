import { MAX_MAIL_ATTACHMENT_BYTES } from './mail-staging';

/** Which attachment combination fits in one Gmail message. */
export type MailAttachmentOption = 'both' | 'either' | 'pdf-only' | 'png-only' | 'none';

export function chooseMailAttachments(
  pngBytes: number,
  pdfBytes: number,
  limit = MAX_MAIL_ATTACHMENT_BYTES
): MailAttachmentOption {
  const pngOk = pngBytes > 0 && pngBytes <= limit;
  const pdfOk = pdfBytes > 0 && pdfBytes <= limit;
  if (pngOk && pdfOk && pngBytes + pdfBytes <= limit) return 'both';
  if (pngOk && pdfOk) return 'either';
  if (pdfOk) return 'pdf-only';
  if (pngOk) return 'png-only';
  return 'none';
}

export function attachmentOptionAllows(option: MailAttachmentOption, formats: { attachPdf: boolean; attachPng?: boolean }) {
  if (option === 'none') return false;
  if (formats.attachPdf && formats.attachPng) return option === 'both';
  if (formats.attachPdf) return option === 'both' || option === 'either' || option === 'pdf-only';
  if (formats.attachPng) return option === 'both' || option === 'either' || option === 'png-only';
  return false;
}
