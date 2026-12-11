import { and, eq, inArray, isNull, sql } from 'drizzle-orm';
import { certificates, events, registrationBatches } from '../db/schema';
import type { PublicUser } from './accounts';
import { db } from './db';
import { pinIssuedFonts } from './issued-fonts';
import { replaceTemplateVariables } from './utils';
import type { EventLayout, IssuedEventDesign } from './event-design';
import { freezeRenderFields } from './render-fields';
import { eventCertificatesWhere } from './event-records';
import { readIssuedDesign } from './event-design-validation';
import { isAllowedR2TemplateUrl, verifyR2Artwork } from './r2-storage';
import { computeIdentityFingerprint, computeLegacyEmailFingerprint, normalizeName, pickEmailFromRowData } from './record-fingerprint';
import { generateCertificateId, hashToken, isValidCertificateId } from './verification';
import { mergeMailSubject, readMailPreferences, singleRecipientEmail } from './mail-preferences';

const MAX_BATCH = 2000;
const CHUNK_SIZE = 500;

export class RegistrationError extends Error {
  constructor(message: string, public readonly status: number = 400) {
    super(message);
    this.name = 'RegistrationError';
  }
}

interface RegisterItemInput {
  recipientName?: unknown;
  recipientEmail?: unknown;
  rowData?: unknown;
}

export interface RegisterBatchCommand {
  certificates?: RegisterItemInput[];
  eventId?: unknown;
  eventName?: unknown;
  label?: unknown;
  design?: unknown;
  mailPreferences?: unknown;
}

function boundedText(input: unknown, max: number): string {
  return typeof input === 'string' ? input.trim().slice(0, max) : '';
}

function readRow(value: unknown): Record<string, string> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const entries = Object.entries(value).filter(([, item]) =>
    typeof item === 'string' || typeof item === 'number' || typeof item === 'boolean'
  );
  return Object.fromEntries(entries.map(([key, item]) => [key, String(item)]));
}


function canonicalDesignForMatch(design: IssuedEventDesign): Omit<
  IssuedEventDesign,
  'verificationOrigin' | 'issuedBy' | 'previewImageData' | 'previewWidth' | 'previewHeight'
> {
  return {
    imageData: design.imageData,
    width: design.width,
    height: design.height,
    layoutConfig: design.layoutConfig,
  };
}

function findOwnedEvent(userId: string, eventId: string, design: IssuedEventDesign | null) {
  return db.select({
    name: events.name,
    label: events.label,
    mailPreferences: events.mailPreferences,
    layout: sql<EventLayout | null>`${events.issuedDesign}->'layoutConfig'`,
    verificationOrigin: sql<string | null>`${events.issuedDesign}->>'verificationOrigin'`,
    matchesDesign: design
      ? sql<boolean>`(${events.issuedDesign} - 'fontAssets' - 'verificationOrigin' - 'issuedBy' - 'previewImageData' - 'previewWidth' - 'previewHeight') = ${JSON.stringify(canonicalDesignForMatch(design))}::jsonb`
      : sql<boolean>`true`,
  }).from(events).where(and(eq(events.id, eventId), eq(events.userId, userId))).limit(1);
}

function sameFields(a: Record<string, string>, b: Record<string, string>): boolean {
  return Object.keys(a).length === Object.keys(b).length
    && Object.entries(a).every(([field, value]) => Object.hasOwn(b, field) && b[field] === value);
}

type CertRow = Pick<typeof certificates.$inferSelect, 'id' | 'recordFingerprint' | 'recipientName' | 'recipientEmail'> & {
  legacyRow: Record<string, string> | null;
  hasFrozenFields: boolean;
};
const existingFields = {
  id: certificates.id,
  recordFingerprint: certificates.recordFingerprint,
  recipientName: certificates.recipientName,
  recipientEmail: certificates.recipientEmail,
  legacyRow: sql<Record<string, string> | null>`case when ${certificates.renderFields} is null then ${certificates.rowData} end`,
  hasFrozenFields: sql<boolean>`${certificates.renderFields} is not null`,
};

export async function registerCertificates(user: PublicUser, command: RegisterBatchCommand, verificationOrigin: string) {
  if (!Array.isArray(command.certificates) || command.certificates.length === 0) {
    throw new RegistrationError('certificates must be a non-empty array');
  }
  if (command.certificates.length > MAX_BATCH) throw new RegistrationError(`A request can register up to ${MAX_BATCH} recipients`);
  if (typeof command.eventId !== 'string' || !isValidCertificateId(command.eventId)) {
    throw new RegistrationError('A valid event ID is required');
  }

  const eventId = command.eventId.toLowerCase();
  const design = command.design === undefined ? null : readIssuedDesign(command.design);
  if (command.design !== undefined && !design) throw new RegistrationError('A valid certificate design is required');
  const requestedName = boundedText(command.eventName, 500) || 'General Event';
  const requestedLabel = boundedText(command.label, 120) || null;
  const mailPreferences = readMailPreferences(command.mailPreferences);
  if (command.mailPreferences != null && !mailPreferences) throw new RegistrationError('Invalid email preferences.');
  const [event] = await findOwnedEvent(user.userId, eventId, design);
  if (!event && !design) throw new RegistrationError('Event not found', 404);
  if (event && design && (!event.matchesDesign || event.name !== requestedName || event.label !== requestedLabel)) {
    throw new RegistrationError('This event is already issued. Make a copy to change its design or name.', 409);
  }
  const layout = event?.layout ?? design?.layoutConfig;
  if (!layout) throw new RegistrationError('Confirm the original design before adding recipients.', 409);
  const preferences = event?.mailPreferences ?? mailPreferences;
  const variables = preferences ? [...new Set([preferences.bodyPlain, preferences.bodyHtml]
    .flatMap(text => text.match(/\{\{[^}]+\}\}/g) ?? []))] : [];

  const name = event?.name ?? requestedName;
  const isStatic = !layout.qrZones?.length;
  const unique = new Map<string, Record<string, string>>();
  const items = command.certificates.map((item, index) => {
    const recipientName = typeof item?.recipientName === 'string' ? item.recipientName.trim() : '';
    if (!recipientName) throw new RegistrationError(`Recipient name is required on row ${index + 1}`);
    if (recipientName.length > 500) throw new RegistrationError(`Recipient name exceeds 500 characters on row ${index + 1}`);
    const row = readRow(item?.rowData);
    const rawEmail = typeof item?.recipientEmail === 'string' ? item.recipientEmail.trim() : pickEmailFromRowData(row);
    if (rawEmail && (rawEmail.length > 320 || !singleRecipientEmail.test(rawEmail))) {
      throw new RegistrationError(`Invalid recipient email on row ${index + 1}`);
    }
    const recipientEmail = rawEmail || null;
    const fingerprint = computeIdentityFingerprint(user.userId, eventId, recipientName, recipientEmail);
    const fields = freezeRenderFields(layout, row);
    if (recipientEmail && preferences) {
      const values = { ...row, ...fields, Name: recipientName, Email: recipientEmail };
      try {
        mergeMailSubject(preferences.subject, values);
        for (const variable of variables) replaceTemplateVariables(variable, values, { required: true });
      } catch (error) {
        throw new RegistrationError(`Row ${index + 1}: ${error instanceof Error ? error.message : 'Unknown email field.'}`);
      }
    }
    const first = unique.get(fingerprint);
    if (first && !sameFields(first, row ?? {})) {
      throw new RegistrationError(`Ambiguous recipients: "${recipientName}" appears more than once with different certificate data.`);
    }
    unique.set(fingerprint, row ?? {});
    return {
      recipientName, recipientEmail, rowData: row, fingerprint, fields,
      legacyNameFingerprint: computeIdentityFingerprint(user.userId, name, recipientName, recipientEmail),
      legacyEmailFingerprint: recipientEmail ? computeLegacyEmailFingerprint(user.userId, name, recipientEmail) : null,
    };
  });

  let newDesign: IssuedEventDesign | null = null;
  if (!event && design) {
    const preview = design.previewImageData;
    const [mainValid, previewValid] = await Promise.all([
      !isAllowedR2TemplateUrl(design.imageData, 'full') ||
        verifyR2Artwork(design.imageData, user.userId, 'full', design.width, design.height),
      !preview || !isAllowedR2TemplateUrl(preview, 'preview') ||
        verifyR2Artwork(preview, user.userId, 'preview', design.previewWidth!, design.previewHeight!),
    ]);
    if (!mainValid || !previewValid) {
      throw new RegistrationError('Uploaded artwork is missing, invalid, or does not belong to your account.');
    }
    const issuedBy = user.issuedByName?.trim() || user.name;
    const fontAssets = await pinIssuedFonts(design.layoutConfig).catch(() => {
      throw new RegistrationError('A selected font could not be frozen. Retry or choose an available font.', 422);
    });
    newDesign = { ...design, verificationOrigin, issuedBy, fontAssets };
  }

  const eventScope = eventCertificatesWhere(user.userId, eventId);
  const lookups = [...new Set(items.flatMap(({ fingerprint, legacyNameFingerprint, legacyEmailFingerprint }) =>
    legacyEmailFingerprint ? [fingerprint, legacyNameFingerprint, legacyEmailFingerprint] : [fingerprint, legacyNameFingerprint]
  ))];
  const existing = new Map<string, CertRow>();
  for (let i = 0; i < lookups.length; i += CHUNK_SIZE) {
    const rows = await db.select(existingFields).from(certificates)
      .where(and(eventScope, inArray(certificates.recordFingerprint, lookups.slice(i, i + CHUNK_SIZE))));
    for (const row of rows) if (row.recordFingerprint) existing.set(row.recordFingerprint, row);
  }

  const recordsWithoutFingerprints = await db.select(existingFields).from(certificates)
    .where(and(eventScope, isNull(certificates.recordFingerprint)));
  const legacyIdentities = new Map(recordsWithoutFingerprints.map((row) => [
    computeIdentityFingerprint(user.userId, eventId, row.recipientName, row.recipientEmail), row,
  ]));

  const findExisting = (item: (typeof items)[number]) => {
    const legacy = item.legacyEmailFingerprint ? existing.get(item.legacyEmailFingerprint) : undefined;
    return existing.get(item.fingerprint) ?? existing.get(item.legacyNameFingerprint) ?? legacyIdentities.get(item.fingerprint)
      ?? (legacy && normalizeName(legacy.recipientName) === normalizeName(item.recipientName) ? legacy : undefined);
  };

  const toInsert = new Map<string, {
    id: string; hash: string; fingerprint: string; name: string; email: string | null;
    row_data: Record<string, string> | null; fields: Record<string, string>;
  }>();
  for (const item of items) {
    if (findExisting(item) || toInsert.has(item.fingerprint)) continue;
    const id = generateCertificateId();
    toInsert.set(item.fingerprint, {
      id, hash: hashToken(id), fingerprint: item.fingerprint, name: item.recipientName, email: item.recipientEmail,
      row_data: item.rowData, fields: item.fields,
    });
  }

  const requested = items.map((item, position) => {
    const current = findExisting(item);
    return {
      position, prior: current?.id, proposed: toInsert.get(item.fingerprint)?.id,
      fingerprint: item.fingerprint, fields: item.fields,
      legacy_match: current && !current.hasFrozenFields ? sameFields(freezeRenderFields(layout, current.legacyRow), item.fields) : false,
    };
  });
  const checkedDesign = design ? sql`AND name = ${requestedName} AND label IS NOT DISTINCT FROM ${requestedLabel}
    AND (issued_design - 'fontAssets' - 'verificationOrigin' - 'issuedBy' - 'previewImageData' - 'previewWidth' - 'previewHeight')
      = ${JSON.stringify(canonicalDesignForMatch(design))}::jsonb` : sql``;
  const createEvent = newDesign ? db.insert(events).values({
    id: eventId, userId: user.userId, name, label: requestedLabel, issuedDesign: newDesign, mailPreferences,
  }).onConflictDoNothing() : db.execute(sql`SELECT 1`);
  // Only the transaction that locked a matching owned design can write or audit its recipients.
  const lockDesign = db.execute<{ origin: string | null }>(sql`
    SELECT set_config('wecertify.issue_event', id::text, true), issued_design->>'verificationOrigin' AS origin
    FROM events WHERE id = ${eventId} AND user_id = ${user.userId} AND issued_design IS NOT NULL ${checkedDesign}
    FOR UPDATE`);
  const checkedEvent = sql`current_setting('wecertify.issue_event', true) = ${eventId}`;
  const insertRows = db.execute(sql`
    INSERT INTO certificates (id, user_id, event_id, token_hash, event_name, record_fingerprint, recipient_name,
      recipient_email, row_data, render_fields, template_name, status, mail_status)
    SELECT r.id, ${user.userId}::uuid, ${eventId}::uuid, r.hash, ${name}, r.fingerprint, r.name, r.email,
      r.row_data, r.fields, ${name}, ${isStatic ? 'static' : 'issued'}, 'pending'
    FROM jsonb_to_recordset(${JSON.stringify([...toInsert.values()])}::jsonb)
      AS r(id uuid, hash text, fingerprint text, name text, email text, row_data jsonb, fields jsonb)
    WHERE ${checkedEvent} ON CONFLICT (user_id, record_fingerprint) DO NOTHING`);
  const auditRows = db.execute<{ id: string; status: 'issued' | 'existing' | 'conflict' }>(sql`
    WITH outcomes AS (
      SELECT r.position, c.id, CASE
        WHEN c.id = r.proposed AND row_number() OVER (PARTITION BY c.id ORDER BY r.position) = 1 THEN 'issued'
        WHEN c.render_fields = r.fields OR (c.render_fields IS NULL AND r.legacy_match) THEN 'existing'
        ELSE 'conflict' END AS status
      FROM jsonb_to_recordset(${JSON.stringify(requested)}::jsonb)
        AS r(position int, prior uuid, proposed uuid, fingerprint text, fields jsonb, legacy_match boolean)
      JOIN certificates c ON c.user_id = ${user.userId} AND c.event_id = ${eventId}
        AND (c.id = r.prior OR (r.prior IS NULL AND c.record_fingerprint = r.fingerprint))
      WHERE ${checkedEvent}
    ), audit AS (
      INSERT INTO ${registrationBatches} (user_id, event_id, row_count, inserted_count, reused_count)
      SELECT ${user.userId}::uuid, ${eventId}::uuid, count(*), count(*) FILTER (WHERE status = 'issued'),
        count(*) FILTER (WHERE status = 'existing') FROM outcomes HAVING count(*) > 0
    ) SELECT id, status FROM outcomes ORDER BY position`);
  const [, locked, , resolved] = await db.batch([createEvent, lockDesign, insertRows, auditRows]);
  if (!locked.rows.length) throw new RegistrationError('This event no longer matches the reviewed design. Open it from the dashboard.', 409);
  const outcomes = resolved.rows;
  if (outcomes.length !== items.length) throw new RegistrationError('A recipient could not be resolved. Please retry.', 409);
  const newlyRegisteredCount = outcomes.filter(r => r.status === 'issued').length;
  const reusedCount = outcomes.filter(r => r.status === 'existing').length;
  return { eventId, verificationOrigin: locked.rows[0].origin, ids: outcomes.map(r => r.id), count: items.length, newlyRegisteredCount, reusedCount, outcomes };
}
