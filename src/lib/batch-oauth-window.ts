import { startBatchAuthorization } from './api-client';

export function reserveBatchOAuthWindow() {
  return window.open('about:blank', '_blank', 'width=540,height=680,menubar=no,toolbar=no,status=no');
}

export async function authorizeInWindow(batchId: string, popup: Window | null) {
  const { authUrl } = await startBatchAuthorization(batchId);
  if (!popup || popup.closed) {
    window.location.assign(authUrl);
    return;
  }
  return new Promise<'authorized' | 'error' | 'timeout'>((resolve, reject) => {
    const channel = typeof BroadcastChannel === 'function' ? new BroadcastChannel('wecertify-worker-oauth') : null;
    const timeout = setTimeout(() => finish('timeout'), 600_000);
    const closed = setInterval(() => { if (popup.closed) finish('timeout'); }, 1000);
    function cleanup() {
      clearTimeout(timeout);
      clearInterval(closed);
      window.removeEventListener('message', onMessage);
      channel?.close();
    }
    function finish(status: 'authorized' | 'error' | 'timeout') {
      cleanup();
      resolve(status);
    }
    function onMessage(event: MessageEvent) {
      if (event.origin !== window.location.origin || event.source !== popup || event.data?.type !== 'wecertify-worker-oauth') return;
      if (event.data.status === 'error') finish('error');
      if (event.data.batchId === batchId && event.data.status === 'authorized') finish('authorized');
    }
    channel?.addEventListener('message', event => {
      if (event.data?.batchId === batchId && event.data.status === 'authorized') finish('authorized');
    });
    window.addEventListener('message', onMessage);
    try { popup.location.replace(authUrl); }
    catch (error) { cleanup(); reject(error); }
  });
}
