import { sendEmailV2 } from './api-client';
import { buildVerifyUrlFor } from './verification-links';
import type { IssuedEventDesign } from './event-design';
import { collectFontFaces } from './font-face';
import { ensureFontsLoaded } from './font-loader';
import { issuedMailFormats, mergeMailSubject } from './mail-preferences';
import { replaceTemplateVariables, sanitizeFilename } from './utils';
import { decodeDesignImage } from './workspace-loader';
import type { EmailSettings } from '../types';

const designImages = new WeakMap<IssuedEventDesign, Promise<HTMLImageElement>>();

export class IssuedArtworkUnavailableError extends Error {}

async function renderIssuedCertificate(
  design: IssuedEventDesign,
  fields: Record<string, string>,
  recipient: { id: string; name: string },
  formats: Pick<EmailSettings, 'attachJpg' | 'attachPng' | 'attachPdf'>,
) {
  const layout = design.layoutConfig;
  const samples = new Map<string, string>();
  for (const box of layout.boxes) {
    const value = box.kind === 'static' ? box.staticText : Object.hasOwn(fields, box.field) ? fields[box.field] : '';
    if (box.fontFamily && value?.trim()) {
      samples.set(box.fontFamily, (samples.get(box.fontFamily) ?? '') + value);
    }
  }
  let image = designImages.get(design);
  if (!image) {
    image = decodeDesignImage(design).catch((error) => {
      designImages.delete(design);
      throw new IssuedArtworkUnavailableError('Could not load the original certificate artwork. Check your connection and try again.', { cause: error });
    });
    designImages.set(design, image);
  }
  const [templateImage, unavailable, { generateCertificate }] = await Promise.all([
    image, ensureFontsLoaded(collectFontFaces(layout.boxes), samples), import('./certificate-engine'),
  ]);
  if (unavailable.length) {
    throw new IssuedArtworkUnavailableError(`Could not load the certificate font (${unavailable.join(', ')}). Try again when the font is available.`);
  }
  return generateCertificate({
    templateImage,
    boxes: layout.boxes,
    row: fields,
    frozenFields: true,
    filename: sanitizeFilename(recipient.name),
    includePdf: formats.attachPdf,
    includePng: formats.attachPng,
    includeJpg: formats.attachJpg,
    qrZones: layout.qrZones,
    sampleQr: !recipient.id && Boolean(layout.qrZones?.length),
    images: layout.images,
    verificationUrl: recipient.id && layout.qrZones?.length ? buildVerifyUrlFor(recipient.id, design.verificationOrigin) : undefined,
  });
}

export async function renderIssuedPdf(
  design: IssuedEventDesign,
  fields: Record<string, string>,
  recipient: { id: string; name: string },
) {
  const { filename, pdfBlob } = await renderIssuedCertificate(design, fields, recipient, { attachPdf: true, attachJpg: false });
  if (!pdfBlob) throw new Error('The certificate PDF could not be rendered.');
  return { filename, pdfBlob };
}

export async function renderIssuedPreview(
  design: IssuedEventDesign,
  fields: Record<string, string>,
  name: string,
) {
  const { pngBlob } = await renderIssuedCertificate(design, fields, { name, id: '' }, { attachPng: true, attachPdf: false, attachJpg: false });
  if (!pngBlob) throw new Error('The certificate preview could not be rendered.');
  return pngBlob;
}

export async function prepareIssuedEmail(
  design: IssuedEventDesign,
  fields: Record<string, string>,
  recipient: { id: string; name: string; email: string; resendVersion?: string },
  eventName: string,
  preferences?: EmailSettings | null,
  row?: Record<string, string> | null,
) {
  const settings = issuedMailFormats(preferences);
  if (!settings.attachPdf && !settings.attachPng) {
    throw new Error('This event’s email preferences need at least one attachment format.');
  }
  const cert = await renderIssuedCertificate(design, fields, recipient, settings);
  const values = { ...row, ...fields, Name: recipient.name, Email: recipient.email };
  const link = design.layoutConfig.qrZones?.length ? `\n\nVerify it here: ${buildVerifyUrlFor(recipient.id, design.verificationOrigin)}` : '';
  return {
    ...cert, certificateId: recipient.id, resendVersion: recipient.resendVersion, recipientEmail: recipient.email,
    emailSubject: preferences ? mergeMailSubject(preferences.subject, values) : `Your certificate from ${eventName}`,
    emailBodyHtml: preferences ? replaceTemplateVariables(preferences.bodyHtml, values, { html: true, required: true }) : '',
    emailBodyPlain: preferences ? replaceTemplateVariables(preferences.bodyPlain, values, { required: true })
      : `Hi ${recipient.name},\n\nCongratulations! Your certificate is attached.${link}`,
  };
}

export async function emailIssuedCertificate(...args: Parameters<typeof prepareIssuedEmail>) {
  return sendEmailV2(await prepareIssuedEmail(...args));
}
