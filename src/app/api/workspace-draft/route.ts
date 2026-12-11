import { NextResponse } from 'next/server';
import { eq, sql } from 'drizzle-orm';
import { randomUUID } from 'node:crypto';
import { isValidCertificateId } from '../../../lib/verification';
import { db } from '../../../lib/db';
import { workspaceDrafts } from '../../../db/schema';
import { mutationAllowed, forbiddenCsrfResponse } from '../../../lib/server-auth';
import { requireIssuer } from '../../../lib/issuer-auth';
import { env } from '../../../lib/env';
import { log, requestIdOf } from '../../../lib/logger';
import { boundedBody, BodyTooLarge } from '../../../lib/bounded-body';

import { isDraftState } from '../../../lib/draft-autosave';

const MAX_DRAFT_BYTES = 2.5 * 1024 * 1024;

/** Per-account autosaved session — recover a closed editor tab. */
export async function GET(request: Request) {
  const { user, denial } = await requireIssuer(request);
  if (denial) return denial;

  if (!env.DATABASE_URL) {
    return NextResponse.json({ detail: 'Database is not configured' }, { status: 503 });
  }

  try {
    const [row] = await db
      .select({ state: workspaceDrafts.state, updatedAt: workspaceDrafts.updatedAt, revision: workspaceDrafts.revision,
        issued: sql<boolean>`exists(select 1 from events where user_id=${workspaceDrafts.userId} and id::text=(${workspaceDrafts.state}->>'issuanceEventId'))` })
      .from(workspaceDrafts)
      .where(eq(workspaceDrafts.userId, user.userId))
      .limit(1);
    const state = row?.state as { issuanceEventId?: string } | undefined;
    return NextResponse.json({
      revision: row?.revision ?? null,
      issuanceEventId: row?.issued ? state?.issuanceEventId ?? null : null,
      draft: row && isDraftState(state) ? { state, updatedAt: row.updatedAt.toISOString() } : null,
    }, { headers: { 'Cache-Control': 'private, no-store' } });
  } catch (error) {
    log.error('drafts', 'Failed to load workspace draft', { requestId: requestIdOf(request) }, error);
    return NextResponse.json({ detail: 'Failed to load draft' }, { status: 500 });
  }
}

export async function PUT(request: Request) {
  if (!mutationAllowed(request)) return forbiddenCsrfResponse();
  const { user, denial } = await requireIssuer(request);
  if (denial) return denial;

  if (!env.DATABASE_URL) {
    return NextResponse.json({ detail: 'Database is not configured' }, { status: 503 });
  }

  try {
    const body = await boundedBody(request, MAX_DRAFT_BYTES).json();
    const marker = typeof body?.issuanceEventId === 'string' && isValidCertificateId(body.issuanceEventId) ? body.issuanceEventId : null;
    if (!marker && !isDraftState(body?.state)) {
      return NextResponse.json({ detail: 'Invalid workspace draft' }, { status: 400 });
    }
    const updatedAt = new Date();
    const expected = request.headers.get('if-match');
    if (expected && expected !== '*' && !isValidCertificateId(expected)) return NextResponse.json({ detail: 'Invalid draft revision' }, { status: 400 });
    const savedAt = expected || marker ? updatedAt.toISOString() : new Date(Math.min(Date.parse(body.state.savedAt), updatedAt.getTime())).toISOString();
    const state = marker ? { issuanceEventId: marker, savedAt } : { ...body.state, savedAt };
    const revision = randomUUID();
    const [saved] = await db
      .insert(workspaceDrafts)
      .values({ userId: user.userId, state, revision, updatedAt })
      .onConflictDoUpdate({
        target: workspaceDrafts.userId,
        set: { state: marker ? sql`${workspaceDrafts.state} || ${JSON.stringify(state)}::jsonb` : state, revision, updatedAt },
        setWhere: expected === '*' ? sql`false` : expected ? eq(workspaceDrafts.revision, expected)
          : sql`coalesce(${workspaceDrafts.state}->>'savedAt','') <= ${savedAt}`,
      }).returning({ revision: workspaceDrafts.revision });
    if (!saved) return NextResponse.json({ detail: 'A newer workspace draft exists. Reload before saving.' }, { status: 409 });
    return NextResponse.json({ success: true, revision });
  } catch (error) {
    if (error instanceof BodyTooLarge) {
      return NextResponse.json({ detail: 'Draft too large to autosave' }, { status: 413 });
    }
    if (error instanceof SyntaxError) {
      return NextResponse.json({ detail: 'Invalid workspace draft' }, { status: 400 });
    }
    log.error('drafts', 'Failed to save workspace draft', { requestId: requestIdOf(request), userId: user.userId }, error);
    return NextResponse.json({ detail: 'Failed to save draft' }, { status: 500 });
  }
}

export async function DELETE(request: Request) {
  if (!mutationAllowed(request)) return forbiddenCsrfResponse();
  const { user, denial } = await requireIssuer(request);
  if (denial) return denial;

  if (!env.DATABASE_URL) {
    return NextResponse.json({ detail: 'Database is not configured' }, { status: 503 });
  }

  try {
    const expected = request.headers.get('if-match');
    if (expected && expected !== '*' && !isValidCertificateId(expected)) return NextResponse.json({ detail: 'Invalid draft revision' }, { status: 400 });
    const revision = randomUUID();
    const updatedAt = new Date();
    const state = { savedAt: updatedAt.toISOString() };
    const [deleted] = await db.insert(workspaceDrafts).values({ userId: user.userId, state, revision, updatedAt })
      .onConflictDoUpdate({ target: workspaceDrafts.userId, set: { revision, state, updatedAt },
        setWhere: expected === '*' ? sql`false` : expected ? eq(workspaceDrafts.revision, expected) : undefined })
      .returning({ revision: workspaceDrafts.revision });
    if (!deleted) return NextResponse.json({ detail: 'The draft changed. Reload before discarding it.' }, { status: 409 });
    return NextResponse.json({ success: true, revision });
  } catch (error) {
    log.error('drafts', 'Failed to delete workspace draft', { requestId: requestIdOf(request) }, error);
    return NextResponse.json({ detail: 'Failed to delete draft' }, { status: 500 });
  }
}
