import { describe, expect, it } from 'vitest';
import { attachmentOptionAllows, chooseMailAttachments } from './mail-formats';
import { computeExportScale } from './export-scale';

const MB = 1024 * 1024;

describe('chooseMailAttachments', () => {
  it('allows both when the pair fits', () => {
    expect(chooseMailAttachments(4 * MB, 3 * MB)).toBe('both');
  });

  it('allows either when each fits and the pair does not', () => {
    expect(chooseMailAttachments(14 * MB, 12 * MB)).toBe('either');
  });

  it('allows only the PDF when the PNG is over the limit', () => {
    expect(chooseMailAttachments(33 * MB, 8 * MB)).toBe('pdf-only');
  });

  it('allows only the PNG when the PDF is over the limit', () => {
    expect(chooseMailAttachments(6 * MB, 30 * MB)).toBe('png-only');
  });

  it('allows nothing when both files are over the limit', () => {
    expect(chooseMailAttachments(30 * MB, 30 * MB)).toBe('none');
    expect(attachmentOptionAllows('pdf-only', { attachPdf: true, attachPng: true })).toBe(false);
    expect(attachmentOptionAllows('pdf-only', { attachPdf: true, attachPng: false })).toBe(true);
  });
});

describe('computeExportScale QR policy', () => {
  it('keeps a low-resolution template at 1x when it has no QR', () => {
    expect(computeExportScale(842, 595, { hasQr: false })).toBe(1);
    expect(computeExportScale(1740, 1740, { hasQr: false })).toBe(1);
  });

  it('still supersamples a low-resolution template that includes a QR', () => {
    expect(computeExportScale(842, 595, { hasQr: true })).toBe(2400 / 842);
    expect(computeExportScale(1740, 1740, { hasQr: true })).toBe(2400 / 1740);
    expect(computeExportScale(3508, 2480, { hasQr: true })).toBe(1);
  });
});
