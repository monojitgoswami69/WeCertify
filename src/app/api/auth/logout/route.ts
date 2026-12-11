import { log, requestIdOf } from '../../../../lib/logger';
import { NextResponse } from 'next/server';
import { mutationAllowed, forbiddenCsrfResponse } from '../../../../lib/server-auth';
import { changedAccountResponse, clearSessionCookie } from '../../../../lib/server-auth';
import { getAuthenticatedUser, revokeAllSessions } from '../../../../lib/accounts';

/**
 * Server-side logout: bumps `sessions_valid_after`, so every token issued
 * before this moment (including any copied out of localStorage by an XSS or
 * a shared machine) stops working immediately.
 */
export async function POST(request: Request) {
  if (!mutationAllowed(request)) return forbiddenCsrfResponse();
  try {
    const user = await getAuthenticatedUser(request);
    if (user) {
      const changed = changedAccountResponse(request, user.userId);
      if (changed) return changed;
      await revokeAllSessions(request);
    }
    const response = NextResponse.json({ success: true });
    clearSessionCookie(response);
    return response;
  } catch (error) {
    log.warn('auth', 'Sign-out failed', { requestId: requestIdOf(request) }, error);
    return NextResponse.json({ detail: 'Logout failed' }, { status: 500 });
  }
}
