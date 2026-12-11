import { NextResponse } from 'next/server';
import { mutationAllowed, forbiddenCsrfResponse } from '../../../lib/server-auth';
import { and, desc, eq, inArray, isNull, sql } from 'drizzle-orm';
import { db } from '../../../lib/db';
import { certificates, events as eventsTable } from '../../../db/schema';
import { requireIssuer } from '../../../lib/issuer-auth';
import { eventCertificatesWhere, findOwnedEvent } from '../../../lib/event-records';
import { env } from '../../../lib/env';
import { log, requestIdOf } from '../../../lib/logger';
import { currentMailStatus } from '../../../lib/mail-delivery';
import { buildVerifyUrlFor, legacyVerificationOrigin } from '../../../lib/verification-links';
import { csvCell, sanitizeFilename } from '../../../lib/utils';
import { isValidCertificateId } from '../../../lib/verification';
import type { PersistedMailStatus } from '../../../types';


export interface DashboardParticipant {
  id: string;
  recipientName: string;
  recipientEmail: string | null;
  status: string; // 'issued' | 'revoked' | 'static'
  issuedAt: string;
  templateName: string | null;
  rowData?: Record<string, string> | null;
  renderFields?: Record<string, string> | null;
  hasRenderFields?: boolean;
  publicNameHidden?: boolean;
  mailStatus: PersistedMailStatus;
  mailVersion: string | null;
  mailUpdatedAt: string | null;
  mailPriorAccepted: boolean;
  mailDetail: string | null;
}

export interface DashboardEventSummary {
  eventName: string;
  label?: string | null;
  designLocked?: boolean;
  verificationOrigin?: string;
  certificateCount: number;
  activeCount: number;
  revokedCount: number;
  firstIssuedAt: string;
  lastIssuedAt: string;
  templateName: string | null;
  eventId?: string | null;
  validThrough?: string | null;
  trackScans?: boolean;
  scanSummary?: {
    totalScans: number;
    scannedCertificates?: number;
    lastScannedAt: string | null;
  };
}

export interface DashboardStats {
  totalEvents: number;
  totalCertificates: number;
  activeCertificates: number;
  revokedCertificates: number;
}

export type DeliverySummary = Record<PersistedMailStatus | 'ready', number>;
export type UnconfirmedRecipient = Pick<DashboardParticipant,
  'id' | 'recipientName' | 'recipientEmail' | 'mailVersion' | 'mailUpdatedAt' | 'mailDetail' | 'mailPriorAccepted'>;

async function deliverySummary(userId: string, eventId: string, page: number) {
  const scope = and(eventCertificatesWhere(userId, eventId), inArray(certificates.status, ['issued', 'static']),
    sql`length(btrim(${certificates.recipientEmail})) > 0`);
  const [groups, unconfirmed] = await Promise.all([
    db.select({ status: currentMailStatus, count: sql<number>`count(*)::int`,
      withFields: sql<number>`count(${certificates.renderFields})::int` }).from(certificates).where(scope).groupBy(currentMailStatus),
    db.select({ id: certificates.id, recipientName: certificates.recipientName, recipientEmail: certificates.recipientEmail,
      mailVersion: certificates.mailAttemptId, mailUpdatedAt: certificates.mailUpdatedAt, mailDetail: certificates.mailDetail,
      mailPriorAccepted: certificates.mailPriorAccepted }).from(certificates).where(and(scope, sql`${currentMailStatus} = 'unknown'`))
      .orderBy(desc(certificates.issuedAt), desc(certificates.id)).limit(15).offset(page * 15),
  ]);
  const counts: DeliverySummary = { pending: 0, failed: 0, accepted: 0, sending: 0, unknown: 0, ready: 0 };
  for (const group of groups) {
    counts[group.status] = group.count;
    if (group.status === 'pending' || group.status === 'failed') counts.ready += group.withFields;
  }
  return NextResponse.json({ counts, unconfirmed }, { headers: { 'Cache-Control': 'private, no-store' } });
}

function eventDetailResponse(event: DashboardEventSummary, load: (after: string | null) => Promise<DashboardParticipant[]>, csv: boolean) {
  const encoder = new TextEncoder();
  let offset = 0;
  let after: string | null = null;
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(encoder.encode(csv ? '#,Certificate ID,Recipient Name,Recipient Email,Status,Issued At,Template Name,Verification URL\r\n' : `{"event":${JSON.stringify(event)},"participants":[`));
    },
    async pull(controller) {
      const rows = await load(after);
      if (!rows.length) {
        if (!csv) controller.enqueue(encoder.encode(']}'));
        controller.close();
        return;
      }
      const chunk = csv ? rows.map((r,i) => [String(offset+i+1),r.id,r.recipientName,r.recipientEmail,r.status.toUpperCase(),r.issuedAt,r.templateName,
        r.status === 'static' ? '' : buildVerifyUrlFor(r.id, event.verificationOrigin)].map(csvCell).join(',')+'\r\n').join('')
        : (offset ? ',' : '') + rows.map(r => JSON.stringify(r)).join(',');
      controller.enqueue(encoder.encode(chunk));
      after = rows[rows.length-1].id;
      offset += rows.length;
    },
  });
  return new Response(stream, {
    headers: { 'Content-Type': csv ? 'text/csv; charset=utf-8' : 'application/json', 'Cache-Control': 'private, no-store',
      ...(csv ? { 'Content-Disposition': `attachment; filename="event.csv"; filename*=UTF-8''${encodeURIComponent(`event_${sanitizeFilename(event.eventName)}.csv`).replace(/'/g, '%27')}` } : {}) },
  });
}

export async function GET(request: Request) {
  const { user, denial } = await requireIssuer(request);
  if (denial) return denial;

  if (!env.DATABASE_URL) {
    return NextResponse.json(
      { detail: 'Database is not configured (DATABASE_URL missing)' },
      { status: 503 }
    );
  }

  const { searchParams } = new URL(request.url);
  const requestedEvent = searchParams.get('event')?.trim();
  const requestedId = searchParams.get('eventId');
  const includeRowData = searchParams.get('includeRowData') === 'true';

  try {
    // -------------------------------------------------------------
    // Detailed View Mode: Fetch participants & CSV fields for an event
    // -------------------------------------------------------------
    if (requestedId || requestedEvent) {
      const event = await findOwnedEvent(user.userId, { id: requestedId || undefined, name: requestedEvent });
      if (!event) return NextResponse.json({ detail: 'Event not found' }, { status: 404 });
      const page = Number(searchParams.get('page') ?? 0);
      if (!Number.isSafeInteger(page) || page < 0 || page > 2_000_000) return NextResponse.json({ detail: 'Invalid page.' }, { status: 400 });
      if (searchParams.get('delivery') === 'summary') return await deliverySummary(user.userId, event.id, page);
      const selectFields = {
        id: certificates.id,
        recipientName: certificates.recipientName,
        recipientEmail: certificates.recipientEmail,
        status: certificates.status,
        issuedAt: certificates.issuedAt,
        templateName: certificates.templateName,
        hasRenderFields: sql<boolean>`${certificates.renderFields} is not null`,
        publicNameHidden: certificates.publicNameHidden,
        mailStatus: currentMailStatus,
        mailVersion: certificates.mailAttemptId,
        mailUpdatedAt: certificates.mailUpdatedAt,
        mailPriorAccepted: certificates.mailPriorAccepted,
        mailDetail: certificates.mailDetail,
        ...(includeRowData ? { rowData: certificates.rowData, renderFields: certificates.renderFields } : {}),
      };

      const scope = eventCertificatesWhere(user.userId, event.id);
      const [stats] = await db.select({ certificateCount: sql<number>`count(*)::int`, activeCount: sql<number>`count(*) filter(where status in ('issued','static'))::int`,
        revokedCount: sql<number>`count(*) filter(where status='revoked')::int`, templateName: sql<string|null>`max(template_name)`,
        first: sql<string|null>`min(issued_at)::text`, last: sql<string|null>`max(issued_at)::text`, totalScans: sql<number>`coalesce(sum(scan_count),0)::int`,
        scanned: sql<number>`count(*) filter(where scan_count>0)::int`, lastScan: sql<string|null>`max(last_scanned_at)::text` }).from(certificates).where(scope);
      const search = searchParams.get('search')?.trim().toLowerCase();
      const status = searchParams.get('status');
      const recipient = searchParams.get('certificateId');
      if (recipient && !isValidCertificateId(recipient)) return NextResponse.json({ detail: 'Invalid certificate ID' }, { status: 400 });
      const load = async (after: string | null, limit: number, offset = 0): Promise<DashboardParticipant[]> => {
        const rows = await db.select(selectFields).from(certificates).where(and(scope,
          recipient ? eq(certificates.id, recipient) : undefined,
          status === 'revoked' ? eq(certificates.status,'revoked') : status === 'issued' ? inArray(certificates.status,['issued','static']) : undefined,
          search ? sql`strpos(lower(concat_ws(' ',recipient_name,recipient_email,id::text)),${search}) > 0` : undefined,
          after ? sql`(issued_at,id) < (select issued_at,id from certificates where id=${after} and user_id=${user.userId})` : undefined,
        )).orderBy(desc(certificates.issuedAt),desc(certificates.id)).offset(offset).limit(limit);
        return rows.map(r => ({ ...r, issuedAt: r.issuedAt.toISOString(), mailUpdatedAt: r.mailUpdatedAt?.toISOString() ?? null,
          rowData: (r.rowData as Record<string,string> | null) ?? null, renderFields: r.renderFields ?? null }));
      };

      const eventSummary: DashboardEventSummary = {
        eventName: event.name,
        label: event.label,
        designLocked: event.designLocked,
        verificationOrigin: event.verificationOrigin ?? legacyVerificationOrigin(request),
        certificateCount: stats.certificateCount,
        activeCount: stats.activeCount,
        revokedCount: stats.revokedCount,
        firstIssuedAt: stats.first ? new Date(stats.first).toISOString() : event.createdAt.toISOString(),
        lastIssuedAt: stats.last ? new Date(stats.last).toISOString() : event.createdAt.toISOString(),
        templateName: stats.templateName,
        eventId: event?.id ?? null,
        validThrough: event?.validThrough ? event.validThrough.toISOString() : null,
        trackScans: event?.trackScans ?? false,
        scanSummary: {
          totalScans: stats.totalScans,
          scannedCertificates: stats.scanned,
          lastScannedAt: stats.lastScan ? new Date(stats.lastScan).toISOString() : null,
        },
      };

      if (searchParams.has('page') || recipient) {
        const rows = await load(null,101,page*100);
        return NextResponse.json({ event: eventSummary, participants: rows.slice(0,100), hasMore: rows.length > 100 }, { headers: { 'Cache-Control':'private, no-store' } });
      }
      return eventDetailResponse(eventSummary, after => load(after,includeRowData ? 32 : 256), searchParams.get('export') === 'csv');
    }

    // -------------------------------------------------------------
    // Overview Mode: one aggregate row per event (events LEFT JOIN
    // certificates), never one row per certificate.
    // -------------------------------------------------------------
    const aggregateRows = await db
      .select({
        eventName: eventsTable.name,
        label: eventsTable.label,
        certificateCount: sql<number>`count(${certificates.id})::int`,
        activeCount: sql<number>`count(${certificates.id}) filter (where ${certificates.status} in ('issued','static'))::int`,
        revokedCount: sql<number>`count(${certificates.id}) filter (where ${certificates.status} = 'revoked')::int`,
        firstIssuedAt: sql<string | null>`min(${certificates.issuedAt})::text`,
        lastIssuedAt: sql<string | null>`max(${certificates.issuedAt})::text`,
        templateName: sql<
          string | null
        >`max(${certificates.templateName}) filter (where ${certificates.templateName} is not null)`,
        eventCreatedAt: eventsTable.createdAt,
        eventId: eventsTable.id,
        validThrough: eventsTable.validThrough,
        trackScans: eventsTable.trackScans,
        totalScans: sql<number>`coalesce(sum(${certificates.scanCount}), 0)::int`,
        lastScannedAt: sql<string | null>`max(${certificates.lastScannedAt})::text`,
      })
      .from(eventsTable)
      .leftJoin(
        certificates,
        and(eq(certificates.eventId, eventsTable.id), eq(certificates.userId, eventsTable.userId))
      )
      .where(eq(eventsTable.userId, user.userId))
      .groupBy(eventsTable.id, eventsTable.name, eventsTable.createdAt);

    const eventSummaries: DashboardEventSummary[] = aggregateRows
      .filter((row) => row.certificateCount > 0)
      .map((row) => {
        const fallback = row.eventCreatedAt.toISOString();
        return {
          eventName: row.eventName,
          label: row.label,
          certificateCount: row.certificateCount,
          activeCount: row.activeCount,
          revokedCount: row.revokedCount,
          firstIssuedAt: row.firstIssuedAt ? new Date(row.firstIssuedAt).toISOString() : fallback,
          lastIssuedAt: row.lastIssuedAt ? new Date(row.lastIssuedAt).toISOString() : fallback,
          templateName: row.templateName,
          eventId: row.eventId,
          validThrough: row.validThrough ? row.validThrough.toISOString() : null,
          trackScans: row.trackScans,
          scanSummary: {
            totalScans: row.totalScans,
            lastScannedAt: row.lastScannedAt ? new Date(row.lastScannedAt).toISOString() : null,
          },
        };
      })
      .sort((a, b) => (a.lastIssuedAt < b.lastIssuedAt ? 1 : a.lastIssuedAt > b.lastIssuedAt ? -1 : 0));

    const stats: DashboardStats = {
      totalEvents: eventSummaries.length,
      totalCertificates: eventSummaries.reduce((sum, e) => sum + e.certificateCount, 0),
      activeCertificates: eventSummaries.reduce((sum, e) => sum + e.activeCount, 0),
      revokedCertificates: eventSummaries.reduce((sum, e) => sum + e.revokedCount, 0),
    };

    return NextResponse.json(
      {
        stats,
        events: eventSummaries,
      },
      {
        headers: {
          'Cache-Control': 'no-store, max-age=0, must-revalidate',
        },
      }
    );
  } catch (error) {
    log.error('dashboard', 'Failed to fetch dashboard data', { requestId: requestIdOf(request), userId: user.userId }, error);
    return NextResponse.json(
      { detail: 'Failed to fetch dashboard data' },
      { status: 500 }
    );
  }
}

export async function DELETE(request: Request) {
  if (!mutationAllowed(request)) return forbiddenCsrfResponse();
  const { user, denial } = await requireIssuer(request);
  if (denial) return denial;

  if (!env.DATABASE_URL) {
    return NextResponse.json(
      { detail: 'Database is not configured (DATABASE_URL missing)' },
      { status: 503 }
    );
  }

  const { searchParams } = new URL(request.url);
  const id = searchParams.get('eventId') || undefined;
  const name = searchParams.get('event')?.trim();
  if (!id && !name) return NextResponse.json({ detail: 'An event ID is required' }, { status: 400 });

  try {
    const event = await findOwnedEvent(user.userId, { id, name });
    if (!event) return NextResponse.json({ detail: 'Event not found' }, { status: 404 });
    if (event.designLocked) {
      return NextResponse.json({ detail: 'Issued events are kept for verification. Revoke individual certificates as needed.' }, { status: 409 });
    }
    const [deleted] = await db.delete(eventsTable).where(and(
      eq(eventsTable.userId, user.userId),
      eq(eventsTable.id, event.id),
      isNull(eventsTable.issuedDesign),
      sql`NOT EXISTS (SELECT 1 FROM ${certificates} WHERE ${eventCertificatesWhere(user.userId, event.id)})`,
    )).returning({ id: eventsTable.id });
    if (!deleted) return NextResponse.json({ detail: 'Issued events are kept for verification.' }, { status: 409 });
    return NextResponse.json({ success: true });
  } catch (error) {
    log.error('dashboard', 'Failed to delete empty event', { requestId: requestIdOf(request), userId: user.userId }, error);
    return NextResponse.json({ detail: 'Failed to delete event' }, { status: 500 });
  }
}
