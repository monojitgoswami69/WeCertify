import { NextResponse } from 'next/server';
import { requireIssuer } from '../../../../lib/issuer-auth';
import { listActiveMailQueues } from '../../../../lib/mail-batches';

export async function GET(request: Request) {
  const { user, denial } = await requireIssuer(request);
  if (denial) return denial;
  const queues = await listActiveMailQueues(user.userId);
  return NextResponse.json({ queues }, { headers: { 'Cache-Control': 'no-store' } });
}
