import { NextResponse } from 'next/server';
import { and, eq } from 'drizzle-orm';
import { events } from '../../../../../db/schema';
import { db } from '../../../../../lib/db';
import { requireIssuer } from '../../../../../lib/issuer-auth';
import { log, requestIdOf } from '../../../../../lib/logger';
import { forbiddenCsrfResponse, mutationAllowed } from '../../../../../lib/server-auth';
import { isValidCertificateId } from '../../../../../lib/verification';
import { mailFormatCheckConfigured, requestMailFormat, WorkerBusyError } from '../../../../../lib/worker-size';

export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  if (!mutationAllowed(request)) return forbiddenCsrfResponse();
  const { user, denial } = await requireIssuer(request);
  if (denial) return denial;

  const { id } = await params;
  if (!isValidCertificateId(id)) {
    return NextResponse.json({ detail: 'Event not found' }, { status: 404 });
  }
  if (!mailFormatCheckConfigured()) {
    return NextResponse.json({ detail: 'Attachment sizing is not configured.' }, { status: 503 });
  }

  const [event] = await db
    .select({ id: events.id })
    .from(events)
    .where(and(eq(events.id, id), eq(events.userId, user.userId)))
    .limit(1);
  if (!event) {
    return NextResponse.json({ detail: 'Event not found' }, { status: 404 });
  }

  try {
    const measured = await requestMailFormat(id, user.userId);
    return NextResponse.json(measured, { headers: { 'Cache-Control': 'no-store' } });
  } catch (error) {
    if (error instanceof WorkerBusyError) return NextResponse.json({ detail: error.message }, { status: 503, headers: { 'Retry-After': '5' } });
    log.error('mail-format', 'Failed to measure mail attachments', { requestId: requestIdOf(request), userId: user.userId }, error);
    return NextResponse.json({ detail: 'Could not measure this certificate.' }, { status: 502 });
  }
}
