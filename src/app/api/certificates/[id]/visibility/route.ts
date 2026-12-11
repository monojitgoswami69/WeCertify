import { and, eq } from 'drizzle-orm';
import { NextResponse } from 'next/server';
import { certificates } from '../../../../../db/schema';
import { db } from '../../../../../lib/db';
import { requireIssuer } from '../../../../../lib/issuer-auth';
import { readObjectBody } from '../../../../../lib/request-body';
import { forbiddenCsrfResponse, mutationAllowed } from '../../../../../lib/server-auth';
import { isValidCertificateId } from '../../../../../lib/verification';

export async function PATCH(request: Request, { params }: { params: Promise<{ id: string }> }) {
  if (!mutationAllowed(request)) return forbiddenCsrfResponse();
  const { user, denial } = await requireIssuer(request);
  if (denial) return denial;
  const { id } = await params;
  const input = await readObjectBody(request, 1024);
  if (input.denial) return input.denial;
  if (!isValidCertificateId(id) || typeof input.body.hidden !== 'boolean') {
    return NextResponse.json({ detail: 'Invalid visibility setting.' }, { status: 400 });
  }
  const [record] = await db.update(certificates).set({ publicNameHidden: input.body.hidden })
    .where(and(eq(certificates.userId, user.userId), eq(certificates.id, id), eq(certificates.status, 'issued')))
    .returning({ hidden: certificates.publicNameHidden });
  return record ? NextResponse.json(record) : NextResponse.json({ detail: 'Issued certificate not found.' }, { status: 404 });
}
