import { NextResponse } from 'next/server';
import { env } from '../../../lib/env';
import { and, eq } from 'drizzle-orm';
import { mailBatches } from '../../../db/schema';
import { db } from '../../../lib/db';
import { requireIssuer } from '../../../lib/issuer-auth';
import { isValidCertificateId } from '../../../lib/verification';
import { issueTrackToken } from '../../../lib/track-token';
import { isValidHandoffKey } from '../../../lib/worker-handoff';

export async function GET(request: Request) {
  const origin = env.WORKER_PUBLIC_URL ?? env.WORKER_URL ?? null;
  const batchId = new URL(request.url).searchParams.get('batchId');
  if (!batchId || !origin) return NextResponse.json({ origin }, { headers: { 'Cache-Control': 'no-store' } });
  const { user, denial } = await requireIssuer(request);
  if (denial) return denial;
  const [batch] = isValidCertificateId(batchId) ? await db.select({ id: mailBatches.id }).from(mailBatches)
    .where(and(eq(mailBatches.id, batchId), eq(mailBatches.userId, user.userId))).limit(1) : [];
  if (!batch) return NextResponse.json({ detail: 'Batch not found.' }, { status: 404 });
  const key = env.WECERTIFY_WORKER_API_KEY;
  if (!key || !isValidHandoffKey(key)) return NextResponse.json({ detail: 'Tracking is unavailable.' }, { status: 503 });
  return NextResponse.json({ origin, token: issueTrackToken(batch.id, key) }, { headers: { 'Cache-Control': 'private, no-store' } });
}
