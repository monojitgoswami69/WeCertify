import { NextRequest, NextResponse } from 'next/server';
import { requireIssuer } from '../../../../../lib/issuer-auth';
import { sha256HexUtf8 } from '../../../../../lib/worker-handoff';
import { log, requestIdOf } from '../../../../../lib/logger';
import {
  completeBatchOAuthCallback,
  MailBatchError,
  WORKER_OAUTH_COOKIE,
} from '../../../../../lib/mail-batches';

function clearBindingCookie(response: NextResponse, secure: boolean, name: string) {
  response.cookies.set(name, '', {
    httpOnly: true,
    sameSite: 'lax',
    secure,
    path: '/api/mail-batches/oauth/callback',
    maxAge: 0,
  });
  return response;
}

export async function GET(request: NextRequest) {
  const url = new URL(request.url);
  const secure = url.protocol === 'https:';
  const callbackPage = new URL('/mail-batches/callback', url.origin);
  const state = url.searchParams.get('state') ?? '';
  const name = `${WORKER_OAUTH_COOKIE}_${sha256HexUtf8(state)}`;
  const cookie = request.cookies.get(name) ?? request.cookies.get(WORKER_OAUTH_COOKIE);
  const redirect = () => clearBindingCookie(NextResponse.redirect(callbackPage), secure, cookie?.name ?? name);

  const oauthError = url.searchParams.get('error');
  if (oauthError) {
    callbackPage.searchParams.set('status', 'error');
    callbackPage.searchParams.set('reason', oauthError === 'access_denied' ? 'cancelled' : 'provider_error');
    return redirect();
  }

  const { user, denial } = await requireIssuer(request);
  if (denial) {
    callbackPage.searchParams.set('status', 'error');
    callbackPage.searchParams.set('reason', 'unauthorized');
    return redirect();
  }

  const code = url.searchParams.get('code') ?? '';
  if (!state || !code || state.length > 512 || code.length > 4096) {
    callbackPage.searchParams.set('status', 'error');
    callbackPage.searchParams.set('reason', 'invalid_callback');
    return redirect();
  }

  try {
    const { batchId, eventId } = await completeBatchOAuthCallback({
      user,
      state,
      code,
      bindingCookie: cookie?.value,
    });
    callbackPage.searchParams.set('status', 'authorized');
    callbackPage.searchParams.set('batchId', batchId);
    callbackPage.searchParams.set('eventId', eventId);
    return redirect();
  } catch (error) {
    log.warn('mail-batches', 'Batch OAuth callback rejected', {
      requestId: requestIdOf(request),
      userId: user.userId,
      status: error instanceof MailBatchError ? error.status : 500,
    });
    callbackPage.searchParams.set('status', 'error');
    callbackPage.searchParams.set('reason', error instanceof MailBatchError ? 'rejected' : 'failed');
    return redirect();
  }
}
