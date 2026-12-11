import { log, requestIdOf } from '../../../../lib/logger';
import { readObjectBody } from '../../../../lib/request-body';
import { NextResponse } from 'next/server';
import { mutationAllowed, forbiddenCsrfResponse } from '../../../../lib/server-auth';
import { changedAccountResponse, unauthorizedResponse } from '../../../../lib/server-auth';
import { getAuthenticatedUser, toPublicUser, updateUserProfile } from '../../../../lib/accounts';

export async function PATCH(request: Request) {
  if (!mutationAllowed(request)) return forbiddenCsrfResponse();
  let user;
  try {
    user = await getAuthenticatedUser(request);
  } catch (error) {
    log.error('profile', 'Failed to verify user session', { requestId: requestIdOf(request) }, error);
    return NextResponse.json(
      { detail: 'Authentication service temporarily unavailable' },
      { status: 503, headers: { 'Cache-Control': 'no-store' } }
    );
  }
  if (!user) return unauthorizedResponse('Invalid or expired token');
  const changed = changedAccountResponse(request, user.userId);
  if (changed) return changed;

  const { body, denial } = await readObjectBody(request, 2048);
  if (denial) return denial;

  if (body.name !== undefined && typeof body.name !== 'string') {
    return NextResponse.json({ detail: 'Name must be text' }, { status: 400 });
  }
  if (body.issuedByName !== undefined && typeof body.issuedByName !== 'string') {
    return NextResponse.json({ detail: 'Issuer name must be text' }, { status: 400 });
  }
  if (body.name === undefined && body.issuedByName === undefined) {
    return NextResponse.json({ detail: 'Nothing to update' }, { status: 400 });
  }

  try {
    const updated = await updateUserProfile(user.userId, {
      ...(typeof body.name === 'string' ? { name: body.name } : {}),
      ...(typeof body.issuedByName === 'string' ? { issuedByName: body.issuedByName } : {}),
    });
    if (!updated) return unauthorizedResponse('Invalid or expired token');
    return NextResponse.json({ user: toPublicUser(updated, user) });
  } catch (error) {
    const message = error instanceof Error ? error.message : '';
    if (message === 'Name cannot be empty') {
      return NextResponse.json({ detail: message }, { status: 400 });
    }
    log.warn('profile', 'Profile update failed', { requestId: requestIdOf(request) }, error);
    return NextResponse.json({ detail: 'Failed to update profile' }, { status: 500 });
  }
}
