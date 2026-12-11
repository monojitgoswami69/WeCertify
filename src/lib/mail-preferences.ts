import type { EmailSettings } from '../types';
import { replaceTemplateVariables } from './utils';

export const singleRecipientEmail = /^[^\s@,;<>"\x00-\x1f]+@[^\s@,;<>"\x00-\x1f]+\.[^\s@,;<>"\x00-\x1f]+$/;

export function mergeMailSubject(subject: string, values: Record<string, string>) {
  const expanded = replaceTemplateVariables(subject, values, { required: true }).replace(/[\r\n]+/g, ' ');
  if (expanded.length > 998) throw new Error('The personalized email subject exceeds 998 characters. Shorten the subject or its roster value.');
  return expanded;
}

export function issuedMailFormats(preferences?: EmailSettings | null) {
  const attachPng = Boolean(preferences?.attachPng);
  // Older events could have JPG as their only email attachment.
  const attachPdf = !preferences || preferences.attachPdf || (Boolean(preferences.attachJpg) && !attachPng);
  return { attachPdf, attachPng, attachJpg: false };
}

export function readMailPreferences(value: unknown): EmailSettings | null {
  if (!value || typeof value !== 'object') return null;
  const settings = value as Partial<EmailSettings>;
  if (typeof settings.subject !== 'string' || settings.subject.length > 998
    || typeof settings.bodyPlain !== 'string' || settings.bodyPlain.length > 100_000
    || typeof settings.bodyHtml !== 'string' || settings.bodyHtml.length > 100_000
    || typeof settings.attachPdf !== 'boolean'
    || (settings.attachJpg !== undefined && typeof settings.attachJpg !== 'boolean')
    || (settings.attachPng !== undefined && typeof settings.attachPng !== 'boolean')) return null;
  const { subject, bodyPlain, bodyHtml, attachPdf, attachJpg = false, attachPng = false } = settings;
  return { subject, bodyPlain, bodyHtml, attachPdf, attachJpg, attachPng };
}
