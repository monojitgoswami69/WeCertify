import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import type { IssuedEventDesign } from '../../src/lib/event-design.js';
import { chooseMailAttachments, type MailAttachmentOption } from '../../src/lib/mail-formats.js';
import { MAX_MAIL_ATTACHMENT_BYTES } from '../../src/lib/mail-staging.js';
import type { WorkerLogger } from './logger.js';
import { WorkerRenderContext } from './renderer.js';
import { withRenderCapacity } from './render-capacity.js';

export interface MailFormatMeasurement {
  option: MailAttachmentOption;
  pngBytes: number;
  pdfBytes: number;
  combinedBytes: number;
  limitBytes: number;
  exportScale: number;
  hasQr: boolean;
}

type MeasurementInput = {
  pool: pg.Pool;
  eventId: string;
  userId: string;
  logger: WorkerLogger;
};

const measurements = new Map<string, MailFormatMeasurement>();
const inFlight = new Map<string, Promise<MailFormatMeasurement | null | undefined>>();

export function measureEventMailFormat(params: MeasurementInput) {
  const key = `${params.userId}:${params.eventId}`;
  const cached = measurements.get(key);
  if (cached) return Promise.resolve(cached);
  const pending = inFlight.get(key);
  if (pending) return pending;
  const result = withRenderCapacity(() => measure(params)).then(report => {
    if (report) {
      if (measurements.size >= 128) measurements.delete(measurements.keys().next().value!);
      measurements.set(key, report);
    }
    return report;
  }).finally(() => inFlight.delete(key));
  inFlight.set(key, result);
  return result;
}

async function measure(params: MeasurementInput): Promise<MailFormatMeasurement | null> {
  const result = await params.pool.query<{ issued_design: IssuedEventDesign }>(
    `SELECT issued_design FROM events WHERE id = $1 AND user_id = $2`,
    [params.eventId, params.userId]
  );
  const design = result.rows[0]?.issued_design;
  if (!design?.imageData) return null;

  const hasQr = (design.layoutConfig.qrZones?.length ?? 0) > 0;
  const renderFields: Record<string, string> = {};
  for (const box of design.layoutConfig.boxes ?? []) {
    if (box.kind === 'static' || !box.field) continue;
    renderFields[box.field] = 'Sample Recipient';
  }
  const context = await WorkerRenderContext.create(design, params.logger);
  try {
    const rendered = await context.render({
      certificateId: randomUUID(),
      recipientName: 'Sample Recipient',
      renderFields,
      formats: { attachPdf: true, attachPng: true },
      enforceSizeLimit: false,
    });
    const pngBytes = rendered.pngBuffer?.byteLength ?? 0;
    const pdfBytes = rendered.pdfBuffer?.byteLength ?? 0;
    const drawn = context.drawnWidth();
    return {
      option: chooseMailAttachments(pngBytes, pdfBytes),
      pngBytes,
      pdfBytes,
      combinedBytes: pngBytes + pdfBytes,
      limitBytes: MAX_MAIL_ATTACHMENT_BYTES,
      exportScale: drawn / design.width,
      hasQr,
    };
  } finally {
    context.dispose();
  }
}
