import { log, requestIdOf } from '../../../../../lib/logger';
import { readObjectBody } from '../../../../../lib/request-body';
import { NextResponse } from 'next/server';
import { mutationAllowed, forbiddenCsrfResponse } from '../../../../../lib/server-auth';
import { and, eq, ne, or } from 'drizzle-orm';
import { db } from '../../../../../lib/db';
import { certificates } from '../../../../../db/schema';
import { requireIssuer } from '../../../../../lib/issuer-auth';
import { hashToken, isValidCertificateId } from '../../../../../lib/verification';

/**
 * Revokes (or re-instates) a certificate by its public verification id or UUID.
 */
export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  if (!mutationAllowed(request)) return forbiddenCsrfResponse();
  const { user, denial } = await requireIssuer(request);
  if (denial) return denial;

  const { id } = await params;
  if (!id || typeof id !== 'string') {
    return NextResponse.json({ detail: 'Invalid certificate id' }, { status: 400 });
  }

  const normalizedId = id.trim().toLowerCase();
  if (!isValidCertificateId(normalizedId)) {
    return NextResponse.json({ detail: 'Invalid certificate id' }, { status: 400 });
  }

  const input = await readObjectBody(request, 1024, true);
  if (input.denial) return input.denial;
  if (input.body.reinstate !== undefined && typeof input.body.reinstate !== 'boolean') return NextResponse.json({ detail: 'reinstate must be a boolean.' }, { status: 400 });
  const reinstated = input.body.reinstate === true;

  try {
    const [cert] = await db
      .select({ id: certificates.id, status: certificates.status })
      .from(certificates)
      .where(
        and(
          eq(certificates.userId, user.userId),
          or(eq(certificates.tokenHash, hashToken(normalizedId)), eq(certificates.id, normalizedId))
        )
      )
      .limit(1);

    if (!cert) {
      return NextResponse.json({ detail: 'Certificate not found' }, { status: 404 });
    }

    if (cert.status === 'static') {
      return NextResponse.json(
        { detail: 'Static certificates cannot be revoked or reinstated' },
        { status: 400 }
      );
    }

    // The status guard is folded into the write itself, so a concurrent
    // register-batch flipping a row to/from 'static' between our read and
    // write cannot produce a contradictory transition.
    const [updated] = await db
      .update(certificates)
      .set({ status: reinstated ? 'issued' : 'revoked' })
      .where(and(eq(certificates.id, cert.id), ne(certificates.status, 'static')))
      .returning({ id: certificates.id, status: certificates.status });

    if (!updated) {
      return NextResponse.json(
        { detail: 'Static certificates cannot be revoked or reinstated' },
        { status: 400 }
      );
    }

    return NextResponse.json({
      id,
      status: updated.status,
      message: reinstated ? 'Certificate reinstated' : 'Certificate revoked',
    });
  } catch (error) {
    log.warn('certificates', 'Certificate status update failed', { requestId: requestIdOf(request) }, error);
    return NextResponse.json({ detail: 'Failed to update certificate' }, { status: 500 });
  }
}
